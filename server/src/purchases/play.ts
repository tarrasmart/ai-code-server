// The Play Developer API from the Worker: `purchases.subscriptionsv2.get` for `code_pro`,
// `purchases.products.get` for Founder and the tips, their `:acknowledge`, `purchases.subscriptions.cancel` and
// `voidedpurchases.list`. A service account with Play Console access signs in with the `androidpublisher` scope; its key
// is the Worker secret `PLAY_SERVICE_ACCOUNT`. Without it every call is `503 not_configured`.
import type { Env } from "../env";
import { ServiceAccountAuth, ServiceAccountError } from "../google/service-account";
import { ApiError } from "../http/errors";
import { logEvent } from "../log/redact";

/** The only package this Worker verifies (`packageName`). */
export const PACKAGE_NAME = "com.tarrasmart.code";
export const PLAY_SCOPE = "https://www.googleapis.com/auth/androidpublisher";
export const PLAY_BASE = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE_NAME}`;

const auth = new ServiceAccountAuth(PLAY_SCOPE);

/** `invalid`: Play does not know this token for this package (404, 410 or 400), `play_invalid`. */
export type PlayAnswer<T> = { kind: "ok"; body: T } | { kind: "invalid" };

/**
 * `503 play_unavailable` with why Play did not answer, so the Cron can tell one purchase Play keeps
 * failing on (`status` with a 4xx Play does not document for unknown tokens, or a `body` it cannot read) from Play or
 * Google being down for every purchase (`network`, `auth`, a 5xx, 403 or 429 `status`). Routes answer it as before.
 */
export class PlayUnavailable extends ApiError {
  constructor(
    readonly reason: "network" | "auth" | "status" | "body",
    readonly status: number,
  ) {
    super("play_unavailable", 60_000);
  }

  /** True when the failure is Play's or Google's as a whole, not this one purchase's. */
  get playWide(): boolean {
    return this.reason === "network" || this.reason === "auth" || (this.reason === "status" && (this.status >= 500 || this.status === 401 || this.status === 403 || this.status === 429));
  }
}

/** True when the secret is set; the route answers `503 not_configured` before asking Play otherwise. */
export function playConfigured(env: Env): boolean {
  return ServiceAccountAuth.present(env.PLAY_SERVICE_ACCOUNT);
}

async function bearer(env: Env, now: number, fresh: boolean): Promise<string> {
  try {
    return await auth.token(env.PLAY_SERVICE_ACCOUNT, now, fresh);
  } catch (e) {
    if (e instanceof ServiceAccountError && e.reason !== "token") {
      logEvent("config_missing", { code: "play_service_account" });
      throw new ApiError("not_configured");
    }
    logEvent("play_failed", { code: "google_token", status: e instanceof ServiceAccountError ? e.status : 0 });
    throw new PlayUnavailable("auth", e instanceof ServiceAccountError ? e.status : 0);
  }
}

/** One call with the cached token, again with a fresh one after a 401. Other failures are `503 play_unavailable`. */
async function call(env: Env, method: "GET" | "POST", url: string, now: number): Promise<Response> {
  for (const fresh of [false, true]) {
    const headers: Record<string, string> = { Authorization: `Bearer ${await bearer(env, now, fresh)}` };
    if (method === "POST") {
      headers["Content-Type"] = "application/json; charset=utf-8";
    }
    let res: Response;
    try {
      res = await fetch(url, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
    } catch {
      logEvent("play_failed", { code: "play_network" });
      throw new PlayUnavailable("network", 0);
    }
    if (res.status === 401 && !fresh) {
      continue;
    }
    return res;
  }
  logEvent("play_failed", { code: "play_auth", status: 401 });
  throw new PlayUnavailable("auth", 401);
}

async function getJson<T>(env: Env, url: string, now: number): Promise<PlayAnswer<T>> {
  const res = await call(env, "GET", url, now);
  if (res.status === 400 || res.status === 404 || res.status === 410) {
    return { kind: "invalid" };
  }
  if (!res.ok) {
    logEvent("play_failed", { code: "play_get", status: res.status });
    throw new PlayUnavailable("status", res.status);
  }
  const body = (await res.json().catch(() => null)) as T | null;
  if (body === null || typeof body !== "object") {
    logEvent("play_failed", { code: "play_body", status: res.status });
    throw new PlayUnavailable("body", res.status);
  }
  return { kind: "ok", body };
}

const enc = encodeURIComponent;

/** `purchases.subscriptionsv2.get`. */
export function getSubscription(env: Env, purchaseToken: string, now: number): Promise<PlayAnswer<Record<string, unknown>>> {
  return getJson(env, `${PLAY_BASE}/purchases/subscriptionsv2/tokens/${enc(purchaseToken)}`, now);
}

/** `purchases.products.get`. */
export function getProduct(env: Env, productId: string, purchaseToken: string, now: number): Promise<PlayAnswer<Record<string, unknown>>> {
  return getJson(env, `${PLAY_BASE}/purchases/products/${enc(productId)}/tokens/${enc(purchaseToken)}`, now);
}

/**
 * `purchases.subscriptions.acknowledge` or `purchases.products.acknowledge`. True when Play took it;
 * a failure is logged by code and left for the next check (the app acknowledges after 24 h).
 */
export async function acknowledge(env: Env, kind: "subscription" | "one_time", productId: string, purchaseToken: string, now: number): Promise<boolean> {
  const path = kind === "subscription" ? "subscriptions" : "products";
  try {
    const res = await call(env, "POST", `${PLAY_BASE}/purchases/${path}/${enc(productId)}/tokens/${enc(purchaseToken)}:acknowledge`, now);
    if (!res.ok) {
      logEvent("play_failed", { code: "play_ack", status: res.status });
    }
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * `purchases.subscriptions.cancel` for `code_pro`, which stops the renewal only (the paid period runs to its end,
 * nothing is refunded). Answers Play's HTTP status (2xx: Play took it), or 0 when Play could not be reached; logged by
 * code without the token or the account. A 403 is the service account without "Manage orders and subscriptions".
 */
export async function cancelSubscription(env: Env, purchaseToken: string, now: number): Promise<number> {
  try {
    const res = await call(env, "POST", `${PLAY_BASE}/purchases/subscriptions/code_pro/tokens/${enc(purchaseToken)}:cancel`, now);
    if (!res.ok) {
      logEvent("play_failed", { code: res.status === 403 ? "play_cancel_permission" : "play_cancel", status: res.status });
    }
    return res.status;
  } catch (e) {
    if (e instanceof PlayUnavailable) {
      return e.status;
    }
    throw e;
  }
}

export interface VoidedPage {
  tokens: string[];
  next: string | undefined;
}

/** One page of `voidedpurchases.list` (`type=1`: subscriptions and one-time products) since `startTime`. */
export async function listVoided(env: Env, startTime: number, now: number, pageToken?: string): Promise<VoidedPage> {
  const query = new URLSearchParams({ startTime: String(startTime), type: "1", maxResults: "1000" });
  if (pageToken !== undefined) {
    query.set("token", pageToken);
  }
  const answer = await getJson<{ voidedPurchases?: unknown; tokenPagination?: { nextPageToken?: unknown } }>(
    env,
    `${PLAY_BASE}/purchases/voidedpurchases?${query.toString()}`,
    now,
  );
  if (answer.kind === "invalid") {
    logEvent("play_failed", { code: "play_voided", status: 400 });
    // A page token kept from an earlier run that Play no longer takes is `play_invalid`, so the caller
    // drops it and starts again from the first page.
    throw new ApiError(pageToken !== undefined ? "play_invalid" : "play_unavailable", 60_000);
  }
  const list = Array.isArray(answer.body.voidedPurchases) ? answer.body.voidedPurchases : [];
  const tokens = list
    .map((v) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>).purchaseToken : undefined))
    .filter((t): t is string => typeof t === "string" && t.length > 0);
  const next = answer.body.tokenPagination?.nextPageToken;
  return { tokens, next: typeof next === "string" && next.length > 0 ? next : undefined };
}

/** Forgets the parsed key and token (tests). */
export function clearPlayCache(): void {
  auth.clear();
}
