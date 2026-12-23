import { json } from "./json";

/** Error codes with their HTTP status and fixed message. Messages never echo input. */
export const ERRORS = {
  bad_request: [400, "The request is not valid."],
  unauthenticated: [401, "Sign in again."],
  reauth_required: [401, "Recent sign-in needed."],
  app_check_failed: [403, "Couldn't verify this app."],
  plan_required: [403, "This needs Pro."],
  not_member: [403, "Not allowed here."],
  device_removed: [403, "This device was removed."],
  different_account: [403, "Created by another account."],
  not_found: [404, "Not found."],
  // A room `send` with `wake` to a device that holds no push token; the envelope is still kept.
  no_token: [404, "That device can't be woken."],
  list_conflict: [409, "The device list changed."],
  conflict: [409, "This device ID is already taken."],
  share_full: [409, "The share is full."],
  own_share: [409, "This is your own share."],
  device_limit: [409, "Device limit reached."],
  expired: [410, "Expired."],
  account_deleted: [410, "The account was deleted."],
  too_large: [413, "The request is too large."],
  bad_signature: [422, "A signature does not verify."],
  play_invalid: [422, "Play does not know this purchase."],
  test_purchase: [422, "A test purchase does not grant Founder."],
  founder_closed: [422, "The Founder offer had closed."],
  device_rows: [429, "Too many devices on this account. Remove one."],
  rate_limited: [429, "Too many requests. Try again later."],
  relay_cap: [429, "Relay allowance used up for today."],
  relay_busy: [429, "Relay is busy. Try again later."],
  capacity: [503, "The service is busy. Try again later."],
  /** Room only: a kept envelope refused by the service-wide guard or the payer's kept-envelope day. */
  server_busy: [503, "The service is busy. The device gets this when both are online."],
  play_unavailable: [503, "Play did not answer."],
  not_configured: [503, "Purchase verification is not configured yet."],
  internal: [500, "Something went wrong."],
} as const satisfies Record<string, readonly [number, string]>;

export type ErrorCode = keyof typeof ERRORS;

/** Thrown by a route; the app turns it into the body. */
export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly retryAfterMs?: number,
  ) {
    super(code);
    this.name = "ApiError";
  }
}

/**
 * The error answer; `message` replaces the code's fixed one only for a fixed text of the server's own (never
 * input). `Retry-After` (seconds) goes with every 429 and 503 that has a retry time.
 */
export function errorResponse(code: ErrorCode, requestId: string, retryAfterMs?: number, message?: string): Response {
  const [status, fixed] = ERRORS[code];
  const error: Record<string, unknown> = { code, message: message ?? fixed };
  const headers: Record<string, string> = {};
  if (retryAfterMs !== undefined) {
    error.retryAfterMs = retryAfterMs;
    if (status === 429 || status === 503) {
      headers["Retry-After"] = String(Math.ceil(retryAfterMs / 1000));
    }
  }
  error.requestId = requestId;
  return json({ error }, status, headers);
}
