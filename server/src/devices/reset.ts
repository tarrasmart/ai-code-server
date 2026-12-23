// `POST /v1/devices/reset` and `DELETE /v1/devices/reset` and the Cron's reset step: Start over. With no recovery
// code and every device lost, a fresh Google sign-in asks to remove every device; it takes effect after 24 h, every
// listed device is told at once (account room and a wake) and any of them can cancel. When the time passes, the Cron
// marks every listed device removed, keeps the old chain as tombstones and lets the next `POST /v1/devices` call start a new
// chain with `genesis`. Nothing here reads or stores content: only the account's `reset_at` time changes.
import { logEvent } from "../log/redact";
import { cronFailed } from "../quota/cron-failures";
import type { Context, Hono } from "hono";
import { RECENT_SIGN_IN_S } from "../account/delete";
import type { AppEnv } from "../app";
import { accountOf, deviceOf, requireAccountSession, requireDeviceToken } from "../auth/middleware";
import type { LinkEnv } from "../env";
import { must, readObject } from "../http/body";
import { ApiError } from "../http/errors";
import { json } from "../http/json";
import { limitReset } from "../limits/limits";
import { type CallBudget, cutOff, wakeOthers } from "./list";

/** Start over takes effect this long after the request. */
export const RESET_DELAY_MS = 24 * 3_600_000;
/** Accounts the Cron reads per run; the rest wait for the next hour. */
export const CRON_RESETS = 5;
/**
 * Subrequests the reset job spends in its minute (50 a free invocation, with room for the runtime's
 * own). Each account costs its listed-device read, the batch, one account-room call per device, one share-room read
 * per device plus one call per share room, and `list_changed`: about 23 for 10 devices, so two accounts a run.
 */
export const RESET_CALL_BUDGET = 45;
/** The pause before the one retry of a failed room notice, so a passing Durable Object error has cleared. */
export const ROOM_RETRY_MS = 1_000;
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
 * `POST /v1/devices/reset`. The app's account session only, signed in within the last 5 minutes (as `DELETE /v1/account`): whoever holds the Google
 * account proves it now, and the 24 h wait gives a real owner time to cancel from a listed device. A repeat while one
 * is pending answers the same time and tells the devices again; a new request counts against 1 per day.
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
    // A repeat tells the devices again, after the answer. The first request may have
    // stored the time and then lost its room call; the app's retry lands here, so the listed devices still hear of it.
    // Wakes stay bounded by each device's wake bucket.
    c.executionCtx.waitUntil(tellRoom(c.env, accountId, pending).then(() => undefined));
    c.executionCtx.waitUntil(wakeOthers(c.env, accountId, [], Date.now()));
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
  // The reset is stored: from here a passing room failure must not turn it into an error, and the wakes go first so
  // every listed device reads the pending time from the list (`GET /v1/devices`) even when the room cannot be told.
  c.executionCtx.waitUntil(wakeOthers(c.env, accountId, [], now));
  await tellRoomOrRetry(c, accountId, resetAt);
  return json({ resetAt });
}

/**
 * `DELETE /v1/devices/reset`. Any listed device cancels; a guest (such as the phone that asked) cannot, because a stolen Google account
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
    // The cancel took effect, so a room error no longer answers 500 (the retry would find
    // nothing to clear and tell no one). The wakes go first; the room is told now or once more after the answer.
    c.executionCtx.waitUntil(wakeOthers(c.env, device.accountId, [device.deviceId], now));
    await tellRoomOrRetry(c, device.accountId, null, device.deviceId);
  }
  // A repeat with nothing to clear tells no one: the room cannot tell it from a cancel that never had a reset, and a
  // `reset_pending` null there would claim a cancel that did not happen. The first call's wakes already went.
  return c.body(null, 204);
}

/** `reset_pending` to the account room; a failure is logged (`rooms_not_told`) and never thrown. True when told. */
async function tellRoom(env: LinkEnv, accountId: string, resetAt: number | null, by?: string): Promise<boolean> {
  try {
    await accountRoom(env, accountId).resetPending(resetAt, by);
    return true;
  } catch {
    logEvent("rooms_not_told", { code: "reset_pending" });
    return false;
  }
}

/**
 * Tells the room before the answer; when that fails (a passing Durable Object error, an object reset by a deploy), once
 * more after the answer, so the change that already took effect is answered as done.
 */
async function tellRoomOrRetry(c: LinkContext, accountId: string, resetAt: number | null, by?: string): Promise<void> {
  if (!(await tellRoom(c.env, accountId, resetAt, by))) {
    c.executionCtx.waitUntil(
      new Promise((done) => setTimeout(done, ROOM_RETRY_MS)).then(() => tellRoom(c.env, accountId, resetAt, by)).then(() => undefined),
    );
  }
}

export function resetRoutes(app: Hono<AppEnv<LinkEnv>>): void {
  app.post("/v1/devices/reset", requireAccountSession(), requestReset);
  app.delete("/v1/devices/reset", requireDeviceToken, cancelReset);
}

/**
 * The Cron's reset step: each account whose `reset_at` passed loses every listed device in one batch, guarded so a
 * cancel that lands meanwhile wins; its chain number moves on (the old entries stay as tombstones) and the removed
 * devices are cut off as `POST /v1/devices/revoke` does. Guests stay registered, so the asking phone can start the new chain.
 */
export async function runResets(env: LinkEnv, now = Date.now()): Promise<void> {
  const db = env.DB;
  const { results } = await db
    .prepare("SELECT account_id FROM accounts WHERE reset_at IS NOT NULL AND reset_at <= ? ORDER BY reset_at LIMIT ?")
    .bind(now, CRON_RESETS)
    .all<{ account_id: string }>();
  const budget: CallBudget = { left: RESET_CALL_BUDGET - 1, deferred: 0 };
  let started = 0;
  for (const { account_id: accountId } of results) {
    // The next account starts only with room for its reads, its batch and `list_changed`; one always runs.
    if (started > 0 && budget.left < 4) {
      break;
    }
    try {
      budget.left -= 1;
      const { results: listed } = await db
        .prepare("SELECT device_id FROM devices WHERE account_id = ? AND status = 'listed'")
        .bind(accountId)
        .all<{ device_id: string }>();
      if (started > 0 && budget.left < 2 * listed.length + 2) {
        break;
      }
      budget.left -= 1;
      started += 1;
      const due = "EXISTS (SELECT 1 FROM accounts WHERE account_id = ? AND reset_at IS NOT NULL AND reset_at <= ?)";
      const done = await db.batch([
        db
          .prepare(`DELETE FROM push_tokens WHERE device_id IN (SELECT device_id FROM devices WHERE account_id = ? AND status = 'listed') AND ${due}`)
          .bind(accountId, accountId, now),
        db
          .prepare(`UPDATE devices SET status = 'removed', paid_token_hash = NULL, last_used_at = NULL, removed_at = ? WHERE account_id = ? AND status = 'listed' AND ${due}`)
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
      budget.left -= 1;
      await cutOff(env, accountId, removed, budget);
      await accountRoom(env, accountId).listChanged(0);
    } catch {
      // The account waits for the next run; D1 is unchanged unless the whole batch committed.
      await cronFailed(db, "reset");
    }
  }
  if (budget.deferred > 0) {
    logEvent("reset_rooms_deferred", { count: budget.deferred });
  }
}
