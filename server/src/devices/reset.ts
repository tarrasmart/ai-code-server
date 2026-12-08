// The Cron's reset step: Start over. With no recovery
// code and every device lost, a fresh Google sign-in asks to remove every device; it takes effect after 24 h, every
// listed device is told at once (account room and a wake) and any of them can cancel. When the time passes, the Cron
// marks every listed device removed, keeps the old chain as tombstones and lets the next route 8 call start a new
// chain with `genesis`. Nothing here reads or stores content: only the account's `reset_at` time changes.
import type { Context, Hono } from "hono";
import { RECENT_SIGN_IN_S } from "../account/delete";
import type { AppEnv } from "../app";
import { accountOf, deviceOf, requireAccountSession, requireDeviceToken } from "../auth/middleware";
import type { LinkEnv } from "../env";
import { must, readObject } from "../http/body";
import { ApiError } from "../http/errors";
import { json } from "../http/json";
import { limitReset } from "../limits/limits";
import { logEvent } from "../log/redact";
import { cutOff, wakeOthers } from "./list";

/** Start over takes effect this long after the request. */
export const RESET_DELAY_MS = 24 * 3_600_000;
/** Accounts the Cron resets per run; the rest wait for the next hour. */
export const CRON_RESETS = 20;
/** Seconds of clock difference allowed between Google and Cloudflare on `auth_time`. */
const SKEW_S = 5;

type LinkContext = Context<AppEnv<LinkEnv>>;

function accountRoom(env: LinkEnv, accountId: string) {
  return env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(`account:${accountId}`));
}

async function listedCount(db: D1Database, accountId: string): Promise<number> {
  const row = await db
    .prepare("SELECT count(*) AS n FROM devices WHERE account_id = ? AND status = 'listed'")
    .bind(accountId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function resetAtOf(db: D1Database, accountId: string): Promise<number | null> {
  const row = await db.prepare("SELECT reset_at FROM accounts WHERE account_id = ?").bind(accountId).first<{ reset_at: number | null }>();
  if (row === null) {
    throw new ApiError("account_deleted");
  }
  return row.reset_at;
}

/**
 * Route 10. The app's account session only, signed in within the last 5 minutes (as route 3): whoever holds the Google
 * account proves it now, and the 24 h wait gives a real owner time to cancel from a listed device. A repeat while one
 * is pending answers the same time without telling the devices again; a new request counts against 1 per day.
 */
async function requestReset(c: LinkContext): Promise<Response> {
  const session = accountOf(c);
  const body = await readObject(c, { allowEmpty: true });
  must(Object.keys(body).length === 0);
  const nowS = Math.floor(Date.now() / 1000);
  if (session.at < nowS - RECENT_SIGN_IN_S || session.at > nowS + SKEW_S) {
    throw new ApiError("reauth_required");
  }
  const db = c.env.DB;
  const accountId = session.accountId;
  const pending = await resetAtOf(db, accountId);
  if (pending !== null) {
    return json({ resetAt: pending });
  }
  // Nothing to start over from: the next device turns Link on with `genesis` already.
  if ((await listedCount(db, accountId)) === 0) {
    throw new ApiError("not_found");
  }
  await limitReset(c.env, accountId);
  const now = Date.now();
  const resetAt = now + RESET_DELAY_MS;
  const set = await db
    .prepare("UPDATE accounts SET reset_at = ? WHERE account_id = ? AND reset_at IS NULL")
    .bind(resetAt, accountId)
    .run();
  if (set.meta.changes !== 1) {
    // A concurrent request won; answer its time.
    return json({ resetAt: (await resetAtOf(db, accountId)) ?? resetAt });
  }
  await accountRoom(c.env, accountId).resetPending(resetAt);
  c.executionCtx.waitUntil(wakeOthers(c.env, accountId, [], now));
  return json({ resetAt });
}

/**
 * Route 11. Any listed device cancels; a guest (such as the phone that asked) cannot, because a stolen Google account
 * alone must not decide. The others hear `reset_pending` with a null time and the canceller's ID. Idempotent: 204.
 */
async function cancelReset(c: LinkContext): Promise<Response> {
  const device = deviceOf(c);
  if (device.status !== "listed") {
    throw new ApiError("not_member");
  }
  const now = Date.now();
  const cleared = await c.env.DB.prepare("UPDATE accounts SET reset_at = NULL WHERE account_id = ? AND reset_at IS NOT NULL")
    .bind(device.accountId)
    .run();
  if (cleared.meta.changes === 1) {
    await accountRoom(c.env, device.accountId).resetPending(null, device.deviceId);
    c.executionCtx.waitUntil(wakeOthers(c.env, device.accountId, [device.deviceId], now));
  }
  return c.body(null, 204);
}

export function resetRoutes(app: Hono<AppEnv<LinkEnv>>): void {
  app.post("/v1/devices/reset", requireAccountSession(), requestReset);
  app.delete("/v1/devices/reset", requireDeviceToken, cancelReset);
}

/**
 * The Cron's reset step: each account whose `reset_at` passed loses every listed device in one batch, guarded so a
 * cancel that lands meanwhile wins; its chain number moves on (the old entries stay as tombstones) and the removed
 * devices are cut off as route 9 does. Guests stay registered, so the asking phone can start the new chain.
 */
export async function runResets(env: LinkEnv, now = Date.now()): Promise<void> {
  const db = env.DB;
  const { results } = await db
    .prepare("SELECT account_id FROM accounts WHERE reset_at IS NOT NULL AND reset_at <= ? ORDER BY reset_at LIMIT ?")
    .bind(now, CRON_RESETS)
    .all<{ account_id: string }>();
  for (const { account_id: accountId } of results) {
    try {
      const { results: listed } = await db
        .prepare("SELECT device_id FROM devices WHERE account_id = ? AND status = 'listed'")
        .bind(accountId)
        .all<{ device_id: string }>();
      const due = "EXISTS (SELECT 1 FROM accounts WHERE account_id = ? AND reset_at IS NOT NULL AND reset_at <= ?)";
      const done = await db.batch([
        db
          .prepare(`DELETE FROM push_tokens WHERE device_id IN (SELECT device_id FROM devices WHERE account_id = ? AND status = 'listed') AND ${due}`)
          .bind(accountId, accountId, now),
        db
          .prepare(`UPDATE devices SET status = 'removed', removed_at = ? WHERE account_id = ? AND status = 'listed' AND ${due}`)
          .bind(now, accountId, accountId, now),
        db
          .prepare(
            "UPDATE accounts SET reset_at = NULL, list_chain = list_chain + 1, list_head = 0 " +
              "WHERE account_id = ? AND reset_at IS NOT NULL AND reset_at <= ?",
          )
          .bind(accountId, now),
      ]);
      if (done[2]?.meta.changes !== 1) {
        continue;
      }
      const removed = listed.map((r) => r.device_id);
      await cutOff(env, accountId, removed);
      await accountRoom(env, accountId).listChanged(0);
    } catch {
      // The account waits for the next run; D1 is unchanged unless the whole batch committed.
      logEvent("cron_failed", { code: "reset" });
    }
  }
}
