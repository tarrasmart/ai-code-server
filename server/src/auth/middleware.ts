// Route guards: account session or device token, then the per-account default limit.
import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "../app";
import type { Env } from "../env";
import { ApiError } from "../http/errors";
import { touchDevice } from "../devices/phones";
import { limitByAccount } from "../limits/limits";
import { type AccountSession, bearer, type Plan, type SessionClient, verifyAccountSession, verifyDeviceToken } from "./tokens";

export interface DeviceAuth {
  accountId: string;
  deviceId: string;
  /** Plan claim of the token. */
  plan: Plan;
  /** Current state from D1, so a removal takes effect before the token expires. */
  status: "guest" | "listed";
  /** Token expiry, Unix ms: signalling sockets close with 4401 after it. */
  expiresAt: number;
}

/**
 * Account-session routes. The account row must still exist (`410 account_deleted`). The app's session is always
 * accepted; a connector or web session only where the route names its client in `allow` (the connector's
 * for `POST /v1/devices/register`, the web page's for `GET /v1/account/export` and `DELETE /v1/account`).
 */
export function requireAccountSession(options: { allow: readonly SessionClient[] } = { allow: [] }): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const session = await verifyAccountSession(c.env, bearer(c.req.header("Authorization")));
    if (session.cli !== undefined && !options.allow.includes(session.cli)) {
      throw new ApiError("unauthenticated");
    }
    // The account's limit before any D1 read, so a call past it reads no row.
    await limitByAccount(c.env, session.accountId);
    const row = await c.env.DB.prepare("SELECT 1 AS present FROM accounts WHERE account_id = ?")
      .bind(session.accountId)
      .first<{ present: number }>();
    if (row === null) {
      throw new ApiError("account_deleted");
    }
    c.set("account", session);
    await next();
  };
}

/**
 * Device-token routes. A removed device is refused at once (`403 device_removed`), whatever its token says. The token's
 * use is recorded at most once a day (`last_used_at`), so an idle guest phone stops holding a Pro place.
 */
export const requireDeviceToken: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = await verifyDeviceToken(c.env, bearer(c.req.header("Authorization")));
  const row = await c.env.DB.prepare("SELECT status, added_at, last_used_at FROM devices WHERE device_id = ? AND account_id = ?")
    .bind(token.deviceId, token.accountId)
    .first<{ status: "guest" | "listed" | "removed"; added_at: number; last_used_at: number | null }>();
  if (row === null) {
    throw new ApiError("account_deleted");
  }
  if (row.status === "removed") {
    throw new ApiError("device_removed");
  }
  // The account's limit counts only calls of a live device, so a removed device's token never spends
  // the minute of the account's other devices; such a call reads one row (its own) and stops here.
  await limitByAccount(c.env, token.accountId);
  await touchDevice(c.env.DB, token.deviceId, row.last_used_at, Date.now());
  c.set("device", { accountId: token.accountId, deviceId: token.deviceId, plan: token.plan, status: row.status, expiresAt: token.expiresAt ?? 0 });
  await next();
};

export function accountOf<B extends Env>(c: Context<AppEnv<B>>): AccountSession {
  const session = c.get("account");
  if (session === undefined) {
    throw new ApiError("unauthenticated");
  }
  return session;
}

export function deviceOf<B extends Env>(c: Context<AppEnv<B>>): DeviceAuth {
  const device = c.get("device");
  if (device === undefined) {
    throw new ApiError("unauthenticated");
  }
  return device;
}
