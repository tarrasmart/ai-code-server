// FCM HTTP v1 from the Worker: a service-account JWT signed with WebCrypto (`jose`, RS256),
// exchanged at Google's token endpoint for a `firebase.messaging` access token cached about 55 minutes, then a
// data-only, high-priority message that carries nothing but `t: "wake"` and a fresh wake ID.
import { importPKCS8, SignJWT } from "jose";
import { toBase64Url, utf8 } from "../crypto/encoding";
import { ApiError } from "../http/errors";
import { logEvent } from "../log/redact";

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
export const fcmSendUrl = (projectId: string): string => `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;

/** Access tokens live 1 h; the Worker reuses one for about 55 min. */
const TOKEN_REUSE_MS = 55 * 60_000;
const PROJECT_ID = /^[a-z][a-z0-9-]{4,29}$/;

export interface FcmConfig {
  /** `FCM_SERVICE_ACCOUNT`: the service account's JSON key. */
  serviceAccount?: string;
  /** The environment's Firebase project. */
  projectId?: string;
}

interface Account {
  secret: string;
  clientEmail: string;
  keyId: string | undefined;
  key: CryptoKey;
}

let account: Account | undefined;
let accessToken: { secret: string; token: string; reuseUntil: number } | undefined;

function missing(code: string): never {
  logEvent("config_missing", { code });
  throw new ApiError("internal");
}

async function loadAccount(secret: string | undefined): Promise<Account> {
  if (secret === undefined || secret.trim().length === 0) {
    missing("fcm_service_account");
  }
  if (account?.secret === secret) {
    return account;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    missing("fcm_service_account");
  }
  const { client_email: clientEmail, private_key: privateKey, private_key_id: keyId } = (parsed ?? {}) as Record<string, unknown>;
  if (typeof clientEmail !== "string" || !clientEmail.includes("@") || typeof privateKey !== "string") {
    missing("fcm_service_account");
  }
  let key: CryptoKey;
  try {
    key = await importPKCS8(privateKey, "RS256");
  } catch {
    missing("fcm_service_account");
  }
  account = { secret, clientEmail, keyId: typeof keyId === "string" ? keyId : undefined, key };
  return account;
}

/** The OAuth 2.0 JWT bearer grant (RFC 7523) Google takes for a service account. */
async function fetchAccessToken(sa: Account, now: number): Promise<string> {
  const iat = Math.floor(now / 1000);
  const header: { alg: "RS256"; typ: "JWT"; kid?: string } = { alg: "RS256", typ: "JWT" };
  if (sa.keyId !== undefined) {
    header.kid = sa.keyId;
  }
  const assertion = await new SignJWT({ scope: FCM_SCOPE })
    .setProtectedHeader(header)
    .setIssuer(sa.clientEmail)
    .setAudience(GOOGLE_TOKEN_URL)
    .setIssuedAt(iat)
    .setExpirationTime(iat + 3600)
    .sign(sa.key);
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
  });
  if (!res.ok) {
    logEvent("wake_failed", { code: "google_token", status: res.status });
    throw new ApiError("internal");
  }
  const body = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
  if (typeof body?.access_token !== "string" || body.access_token.length === 0) {
    logEvent("wake_failed", { code: "google_token", status: res.status });
    throw new ApiError("internal");
  }
  const lifetimeMs = typeof body.expires_in === "number" ? body.expires_in * 1000 : 3_600_000;
  accessToken = { secret: sa.secret, token: body.access_token, reuseUntil: now + Math.min(TOKEN_REUSE_MS, lifetimeMs - 60_000) };
  return body.access_token;
}

async function token(sa: Account, now: number, fresh: boolean): Promise<string> {
  if (!fresh && accessToken !== undefined && accessToken.secret === sa.secret && now < accessToken.reuseUntil) {
    return accessToken.token;
  }
  return fetchAccessToken(sa, now);
}

/** Collapse key per wake target: a digest of the device ID, so Google never sees the ID itself. */
export async function collapseKey(deviceId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8(`tarra-code/collapse/v1\u0000${deviceId}`));
  return `w-${toBase64Url(new Uint8Array(digest).subarray(0, 6))}`;
}

/** The whole FCM message: nothing beyond these fields ever leaves the Worker. */
export function wakeMessage(fcmToken: string, wakeId: string, collapse: string): Record<string, unknown> {
  return {
    message: {
      token: fcmToken,
      data: { t: "wake", r: wakeId },
      android: { priority: "HIGH", ttl: "60s", collapse_key: collapse },
    },
  };
}

export type SendResult = "sent" | "unregistered";

/**
 * Sends one wake. `unregistered` when FCM no longer knows the token (404 `UNREGISTERED`, or 400 `INVALID_ARGUMENT` on
 * the token); the caller deletes the row
 * Any other failure is `500 internal` with one code-only log line.
 */
export async function sendWake(config: FcmConfig, fcmToken: string, wakeId: string, deviceId: string, now = Date.now()): Promise<SendResult> {
  const projectId = config.projectId;
  if (projectId === undefined || !PROJECT_ID.test(projectId)) {
    missing("firebase_project");
  }
  const sa = await loadAccount(config.serviceAccount);
  const body = JSON.stringify(wakeMessage(fcmToken, wakeId, await collapseKey(deviceId)));
  for (const fresh of [false, true]) {
    const res = await fetch(fcmSendUrl(projectId), {
      method: "POST",
      headers: { Authorization: `Bearer ${await token(sa, now, fresh)}`, "Content-Type": "application/json; charset=utf-8" },
      body,
    });
    if (res.ok) {
      return "sent";
    }
    if (res.status === 401 && !fresh) {
      continue;
    }
    if (res.status === 404) {
      return "unregistered";
    }
    if (res.status === 400 && (await badToken(res))) {
      return "unregistered";
    }
    logEvent("wake_failed", { code: "fcm_send", status: res.status });
    throw new ApiError("internal");
  }
  logEvent("wake_failed", { code: "fcm_auth", status: 401 });
  throw new ApiError("internal");
}

/**
 * FCM v1 answers 400 `INVALID_ARGUMENT` for a token it no longer accepts (FCM v1 error codes: "the
 * registration token is not a valid FCM registration token"), with a field violation on `message.token`. That token
 * is as dead as a 404 one, so the row goes and senders hear `no_token` instead of `internal` on every later wake. A
 * 400 about any other field stays `internal`: it is this Worker's message that is wrong, not the device's token.
 */
async function badToken(res: Response): Promise<boolean> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return false;
  }
  const error = (body as { error?: { status?: unknown; message?: unknown; details?: unknown } } | null)?.error;
  if (error === undefined || error.status !== "INVALID_ARGUMENT") {
    return false;
  }
  const details = Array.isArray(error.details) ? error.details : [];
  for (const d of details) {
    const violations = (d as { fieldViolations?: unknown } | null)?.fieldViolations;
    if (Array.isArray(violations) && violations.some((v) => (v as { field?: unknown } | null)?.field === "message.token")) {
      return true;
    }
  }
  return typeof error.message === "string" && /registration token/i.test(error.message);
}

/** Forgets the parsed key and the access token (tests; a new secret is picked up without it). */
export function clearFcmCache(): void {
  account = undefined;
  accessToken = undefined;
}
