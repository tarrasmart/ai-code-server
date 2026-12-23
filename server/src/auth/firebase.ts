// Firebase ID token and App Check token checks.
import type { Env } from "../env";
import { ApiError } from "../http/errors";
import { logEvent } from "../log/redact";
import { APP_CHECK_JWKS_URL, FIREBASE_JWKS_URL, verifyWithJwks } from "./jwks";

/** Seconds of clock difference allowed between Google and Cloudflare on `iat` and `auth_time`. */
const SKEW_S = 5;

export interface FirebaseIdentity {
  /** Firebase `sub`: the account key. */
  uid: string;
  /** Firebase `auth_time`, seconds. */
  authTime: number;
  /** The token's `iat`, seconds: `POST /v1/account/session` refuses a token issued before the account's deletion. */
  issuedAt: number;
  email?: string;
  name?: string;
  /**
   * The Google account's own ID (`firebase.identities["google.com"][0]`). Unlike `uid` it survives an
   * account deletion: the Cron deletes the Firebase Auth user, and the same Google account signing in again gets a new
   * Firebase UID. Only its hash leaves `POST /v1/account/session` (the session's `gid`).
   */
  googleId?: string;
}

function projectConfig(env: Env): { projectId: string; projectNumber: string } {
  const projectId = env.FIREBASE_PROJECT_ID ?? "";
  const projectNumber = env.FIREBASE_PROJECT_NUMBER ?? "";
  if (!/^[a-z][a-z0-9-]{4,29}$/.test(projectId) || !/^\d{6,20}$/.test(projectNumber)) {
    logEvent("config_missing", { code: "firebase_project" });
    throw new ApiError("internal");
  }
  return { projectId, projectNumber };
}

function shortString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

/** The only sign-in provider AI Code offers; any other provider Firebase may hold is refused. */
const GOOGLE_PROVIDER = "google.com";

/** A Firebase app ID: `<version>:<project number>:<platform>:<hex>`. */
const APP_ID = /^1:(\d{6,20}):(android|ios|web):[0-9a-f]{6,40}$/;

/** The one app whose App Check tokens the environment accepts; it must belong to the environment's project. */
function appIdConfig(env: Env, projectNumber: string): string {
  const appId = env.FIREBASE_APP_ID ?? "";
  if (APP_ID.exec(appId)?.[1] !== projectNumber) {
    logEvent("config_missing", { code: "firebase_app" });
    throw new ApiError("internal");
  }
  return appId;
}

/**
 * The checks: `iss`, `aud`, `exp`, `iat`, `auth_time`, non-empty `sub`; RS256 under Google's keys. The
 * token must come from a Google sign-in (`firebase.sign_in_provider`), so an Email/Password or Anonymous provider
 * switched on by mistake in the Firebase project mints no account here.
 */
export async function verifyFirebaseIdToken(env: Env, token: string): Promise<FirebaseIdentity> {
  const { projectId } = projectConfig(env);
  const result = await verifyWithJwks(token, FIREBASE_JWKS_URL, {
    issuer: `https://securetoken.google.com/${projectId}`,
    audience: projectId,
    requiredClaims: ["exp", "iat", "auth_time", "sub"],
  });
  const payload = result?.payload;
  const now = Math.floor(Date.now() / 1000);
  const uid = shortString(payload?.sub, 128);
  const iat = payload?.iat;
  const authTime = payload?.auth_time;
  if (
    payload === undefined ||
    uid === undefined ||
    typeof iat !== "number" ||
    !Number.isSafeInteger(iat) ||
    iat > now + SKEW_S ||
    typeof authTime !== "number" ||
    !Number.isSafeInteger(authTime) ||
    authTime > now + SKEW_S ||
    signInProvider(payload.firebase) !== GOOGLE_PROVIDER
  ) {
    throw new ApiError("unauthenticated");
  }
  const googleId = googleIdentity(payload.firebase);
  return {
    uid,
    authTime,
    issuedAt: iat,
    email: shortString(payload.email, 320),
    name: shortString(payload.name, 256),
    ...(googleId !== undefined ? { googleId } : {}),
  };
}

/** The first `google.com` identity Firebase lists for the user, when it has one. */
function googleIdentity(firebase: unknown): string | undefined {
  if (typeof firebase !== "object" || firebase === null) {
    return undefined;
  }
  const identities = (firebase as Record<string, unknown>).identities;
  if (typeof identities !== "object" || identities === null) {
    return undefined;
  }
  const google = (identities as Record<string, unknown>)[GOOGLE_PROVIDER];
  return Array.isArray(google) ? shortString(google[0], 128) : undefined;
}

function signInProvider(firebase: unknown): string | undefined {
  if (typeof firebase !== "object" || firebase === null) {
    return undefined;
  }
  const provider = (firebase as Record<string, unknown>).sign_in_provider;
  return typeof provider === "string" ? provider : undefined;
}

/**
 * App Check: RS256 under the App Check keys, `iss` per project number, `aud` contains `projects/<number>`, and `sub`
 * is the environment's own Android app (`FIREBASE_APP_ID`), so another app of the same project never passes.
 */
export async function verifyAppCheckToken(env: Env, token: string | undefined): Promise<void> {
  const { projectNumber } = projectConfig(env);
  const appId = appIdConfig(env, projectNumber);
  if (token === undefined || token.length === 0 || token.length > 4096) {
    throw new ApiError("app_check_failed");
  }
  const result = await verifyWithJwks(token, APP_CHECK_JWKS_URL, {
    issuer: `https://firebaseappcheck.googleapis.com/${projectNumber}`,
    audience: `projects/${projectNumber}`,
    typ: "JWT",
    requiredClaims: ["exp", "sub"],
  });
  if (result === null || result.payload.sub !== appId) {
    throw new ApiError("app_check_failed");
  }
}
