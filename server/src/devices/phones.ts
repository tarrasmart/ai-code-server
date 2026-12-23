// The phones that hold an account's Pro, and `GET /v1/account/phones`
// and `DELETE /v1/account/phones/:deviceId`, the account's phones with the app and the removal of a guest phone, so the owner can free a place in
// Account > Devices also without Link. A listed phone leaves through a signed `remove` entry (`POST /v1/devices/revoke`) instead.
import type { Hono } from "hono";
import type { AppEnv } from "../app";
import { accountOf, requireAccountSession } from "../auth/middleware";
import type { LinkEnv } from "../env";
import { must } from "../http/body";
import { ApiError } from "../http/errors";
import { isId } from "../http/ids";
import { json } from "../http/json";
import { meterAccountReads } from "../limits/limits";
import { logEvent } from "../log/redact";
import { cutOff } from "./list";
import { LIVE_STATES, RENEWAL_GRACE_MS, RENEWING_STATES } from "./plan";
import { MAX_TOMBSTONES, REMOVED_PRUNE_MS, TOMBSTONE } from "./tombstone";

/** Phones that may hold an account's Pro at once. */
export const PHONE_LIMIT = 3;
/** A phone, listed or guest, whose device token was not used for this long stops counting towards the 3. */
export const GUEST_IDLE_MS = 30 * 24 * 3_600_000;
/** `last_used_at` moves at most once in this time per device, to bound D1 writes. */
export const LAST_USED_STEP_MS = 24 * 3_600_000;

/** The condition of a counted phone: an app phone or tablet, listed or guest, whose token was used within [GUEST_IDLE_MS] (`?` = cutoff). A phone that registered and never used a token has `last_used_at` NULL and holds no place. */
const COUNTED =
  "client = 'app' AND kind IN ('phone', 'tablet') AND status IN ('listed', 'guest') AND last_used_at IS NOT NULL AND last_used_at >= ?";

/**
 * The phone's own purchase ("A purchase made on the phone's own Google account is not counted against
 * the 3"): the device's `paid_token_hash` names a purchase of its own account that grants now, by the rule of
 * `grants` and `liveRows` (`?1` = now). Only `POST /v1/purchases/verify` sets it, from a real Play token, so it never names a seed row.
 */
const PAID =
  "EXISTS (SELECT 1 FROM purchases p WHERE p.token_hash = devices.paid_token_hash AND p.account_id = devices.account_id " +
  `AND p.plan IN ('pro', 'founder') AND p.play_state IN (${LIVE_STATES.map((s) => `'${s}'`).join(", ")}) ` +
  `AND (p.period_end IS NULL OR p.period_end > ?1 OR (p.play_state IN (${RENEWING_STATES.map((s) => `'${s}'`).join(", ")}) ` +
  `AND p.period_end > ?1 - ${RENEWAL_GRACE_MS})))`;

/**
 * The device IDs that hold the account's Pro now: the [PHONE_LIMIT] oldest counted phones by `added_at`, then
 * `device_id`. Computers, connectors, removed phones and idle guests never count, and neither does a
 * phone whose own Google account pays ([paidPhones]): it holds Pro outside the 3.
 */
export async function phoneHolders(db: D1Database, accountId: string, now: number): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT device_id FROM devices WHERE account_id = ?2 AND ${COUNTED.replace("?", "?3")} AND NOT ${PAID} ` +
        "ORDER BY added_at, device_id LIMIT ?4",
    )
    .bind(now, accountId, now - GUEST_IDLE_MS, PHONE_LIMIT)
    .all<{ device_id: string }>();
  return results.map((r) => r.device_id);
}

/** The account's app phones and tablets, not removed, that verified a purchase of the account that grants now. */
export async function paidPhones(db: D1Database, accountId: string, now: number): Promise<string[]> {
  const { results } = await db
    .prepare(
      "SELECT device_id FROM devices WHERE account_id = ?2 AND client = 'app' AND kind IN ('phone', 'tablet') " +
        `AND status IN ('listed', 'guest') AND ${PAID} ORDER BY device_id`,
    )
    .bind(now, accountId)
    .all<{ device_id: string }>();
  return results.map((r) => r.device_id);
}

/** The device [recordPaidPhone] may record: an app phone or tablet of the account, not removed (`?1` device, `?2` account). */
const RECORDABLE =
  "SELECT 1 FROM devices t WHERE t.device_id = ?1 AND t.account_id = ?2 AND t.client = 'app' " +
  "AND t.kind IN ('phone', 'tablet') AND t.status IN ('listed', 'guest')";

/**
 * `POST /v1/purchases/verify`: [deviceId], an app phone or tablet of [accountId] that is not
 * removed and that the caller proved with its device token, verified [hash], a purchase of that account that grants
 * now, through Play on its own Google account. One exempt phone per purchase row, the last that verified: one D1 batch
 * clears the hash from every other device of the account, then sets it here; both only when this device may hold it,
 * so a device of another account, a computer or a removed phone changes nothing.
 */
export async function recordPaidPhone(db: D1Database, accountId: string, deviceId: string, hash: string): Promise<void> {
  await db.batch([
    db
      .prepare(`UPDATE devices SET paid_token_hash = NULL WHERE account_id = ?2 AND paid_token_hash = ?3 AND device_id != ?1 AND EXISTS (${RECORDABLE})`)
      .bind(deviceId, accountId, hash),
    db.prepare(`UPDATE devices SET paid_token_hash = ?3 WHERE device_id = ?1 AND account_id = ?2 AND EXISTS (${RECORDABLE})`).bind(deviceId, accountId, hash),
  ]);
}

/**
 * Whether the device holds one of the account's places, taking it now if it is free: `POST /v1/device/token` signs
 * the device token's plan claim with it for a Pro account, so a 4th phone gets `free` and with it no Link, TURN, relay,
 * pairing room or share. A phone whose own Google account pays the account's live purchase always holds; computers, connectors and any
 * device that is not an app phone or tablet always hold. A phone not counted yet (never used its token, or idle for [GUEST_IDLE_MS])
 * takes its place in the same step it is granted, so two new phones at the limit can never both get a `pro` claim.
 * One conditional UPDATE puts the phone at the end of the queue (`last_used_at` and `added_at` = now, as its first
 * token use would, [touchDevice]) only while fewer than [PHONE_LIMIT] other phones hold a place; D1 runs the statements
 * of one database one at a time, so of two racing phones the second sees the first counted and gets `free`.
 */
export async function claimPhonePlace(db: D1Database, accountId: string, deviceId: string, now: number): Promise<boolean> {
  const self = await db
    .prepare("SELECT kind, client, last_used_at FROM devices WHERE device_id = ? AND account_id = ?")
    .bind(deviceId, accountId)
    .first<{ kind: string; client: string; last_used_at: number | null }>();
  if (self === null || self.client !== "app" || (self.kind !== "phone" && self.kind !== "tablet")) {
    return true;
  }
  if ((await paidPhones(db, accountId, now)).includes(deviceId)) {
    return true;
  }
  if ((await phoneHolders(db, accountId, now)).includes(deviceId)) {
    return true;
  }
  const counted = self.last_used_at !== null && self.last_used_at >= now - GUEST_IDLE_MS;
  if (counted) {
    return false;
  }
  // The inner `devices` shadows the outer one, so COUNTED and PAID read the other phones of the account.
  const reserved = await db
    .prepare(
      "UPDATE devices SET last_used_at = ?1, added_at = ?1 WHERE device_id = ?4 AND account_id = ?2 " +
        "AND client = 'app' AND kind IN ('phone', 'tablet') AND status IN ('listed', 'guest') " +
        "AND (last_used_at IS NULL OR last_used_at < ?3) " +
        `AND (SELECT COUNT(*) FROM devices WHERE account_id = ?2 AND ${COUNTED.replace("?", "?3")} AND NOT ${PAID}) < ?5`,
    )
    .bind(now, accountId, now - GUEST_IDLE_MS, deviceId, PHONE_LIMIT)
    .run();
  return (reserved.meta.changes ?? 0) === 1;
}

/**
 * Called where a device token is verified (`requireDeviceToken`): records the last use at most once a day. A phone's
 * first use, and its return after [GUEST_IDLE_MS] idle, put it at the end of the queue (`added_at` = now), so neither
 * takes the place of a phone that got it meanwhile (a phone registered long ago and first used now joined at
 * its registration time before).
 */
export async function touchDevice(db: D1Database, deviceId: string, lastUsedAt: number | null, now: number): Promise<void> {
  if (lastUsedAt !== null && lastUsedAt > now - LAST_USED_STEP_MS) {
    return;
  }
  await db
    .prepare(
      "UPDATE devices SET last_used_at = ?1, " +
        "added_at = CASE WHEN status IN ('guest', 'listed') AND (last_used_at IS NULL OR last_used_at < ?2) THEN ?1 ELSE added_at END WHERE device_id = ?3",
    )
    .bind(now, now - GUEST_IDLE_MS, deviceId)
    .run();
}

interface PhoneRow {
  device_id: string;
  kind: "phone" | "tablet";
  status: "guest" | "listed";
  added_at: number;
  last_used_at: number | null;
}

export function phoneRoutes(app: Hono<AppEnv<LinkEnv>>): void {
  // `GET /v1/account/phones`: the account's phones and tablets with the app, listed and guest, oldest first, with whether each holds
  // one of the 3 places. A guest has no name on the server (names live sealed in the device list).
  app.get("/v1/account/phones", requireAccountSession(), async (c) => {
    const { accountId } = accountOf(c);
    const now = Date.now();
    // Its reads spend the account's read bucket.
    const { results, holders } = await meterAccountReads(c.env, accountId, async (db) => {
      const { results } = await db.prepare(
        "SELECT device_id, kind, status, added_at, last_used_at FROM devices WHERE account_id = ? AND client = 'app' " +
          "AND kind IN ('phone', 'tablet') AND status IN ('guest', 'listed') ORDER BY added_at, device_id",
      )
        .bind(accountId)
        .all<PhoneRow>();
      return { results, holders: [...(await phoneHolders(db, accountId, now)), ...(await paidPhones(db, accountId, now))] };
    });
    return json({
      limit: PHONE_LIMIT,
      phones: results.map((r) => ({
        deviceId: r.device_id,
        kind: r.kind,
        status: r.status,
        addedAt: r.added_at,
        lastUsedAt: r.last_used_at ?? r.added_at,
        holdsPlace: holders.includes(r.device_id),
      })),
    });
  });

  // `DELETE /v1/account/phones/:deviceId`: remove a guest phone of the account; its place is free at once and its token, sockets and pushes are
  // refused from now on. A listed phone answers `409 conflict`: it leaves through the signed list (`POST /v1/devices/revoke`).
  app.delete("/v1/account/phones/:deviceId", requireAccountSession(), async (c) => {
    const { accountId } = accountOf(c);
    const deviceId = must(isId(c.req.param("deviceId")) && c.req.param("deviceId"));
    const db = c.env.DB;
    const row = await db
      .prepare("SELECT status, client, kind FROM devices WHERE device_id = ? AND account_id = ?")
      .bind(deviceId, accountId)
      .first<{ status: string; client: string; kind: string }>();
    if (row === null || row.client !== "app" || row.kind === "computer") {
      throw new ApiError("not_found");
    }
    if (row.status === "removed") {
      // A repeat is done already. The rooms are told again after the
      // answer, in case the first call's room call is what failed.
      c.executionCtx.waitUntil(cutOffLogged(c.env, accountId, deviceId));
      return c.body(null, 204);
    }
    if (row.status !== "guest") {
      throw new ApiError("conflict");
    }
    const [update] = await db.batch([
      db.prepare("UPDATE devices SET status = 'removed', paid_token_hash = NULL, last_used_at = NULL, removed_at = ? WHERE device_id = ? AND status = 'guest'").bind(Date.now(), deviceId),
      db
        .prepare("DELETE FROM push_tokens WHERE device_id = ?1 AND EXISTS (SELECT 1 FROM devices WHERE device_id = ?1 AND status = 'removed')")
        .bind(deviceId),
    ]);
    if (update?.meta.changes !== 1) {
      // A concurrent call (a double tap) removed it first: done. Anything else (it joined the signed list meanwhile) is
      // still `409 conflict`.
      const now = await db.prepare("SELECT status FROM devices WHERE device_id = ?").bind(deviceId).first<{ status: string }>();
      if (now?.status === "removed") {
        return c.body(null, 204);
      }
      throw new ApiError("conflict");
    }
    // The removal is committed: a room error never turns it into a 500 (a retry would then answer 404 for a phone that
    // is gone). D1 already refuses the phone's token; the rooms are asked once more after the answer.
    if (!(await cutOffLogged(c.env, accountId, deviceId))) {
      c.executionCtx.waitUntil(cutOffLogged(c.env, accountId, deviceId));
    }
    return c.body(null, 204);
  });
}

/**
 * [cutOff] for one removed phone; a room failure is logged (`rooms_not_told`) and never thrown, as `DELETE /v1/account` does. Until a
 * room hears of it, D1 already says removed, so the phone's token is refused and its sockets end at the token's expiry.
 */
async function cutOffLogged(env: LinkEnv, accountId: string, deviceId: string): Promise<boolean> {
  try {
    await cutOff(env, accountId, [deviceId]);
    return true;
  } catch {
    logEvent("rooms_not_told", { code: "phone_removed" });
    return false;
  }
}

/** Guest rows idle this long are deleted by the Cron; listed rows never. */
export const GUEST_PRUNE_MS = 90 * 24 * 3_600_000;

/**
 * Cron job: deletes guest devices that registered and were never used, or not used, for [GUEST_PRUNE_MS], so abandoned
 * installs free their rows under the account's row cap. A guest that owns a share or is a member of one stays.
 */
export async function pruneIdleGuests(env: { DB: D1Database }, now = Date.now()): Promise<void> {
  await env.DB.prepare(
    "DELETE FROM devices WHERE status = 'guest' AND COALESCE(last_used_at, added_at) < ?1 " +
      "AND NOT EXISTS (SELECT 1 FROM shares s WHERE s.owner_device_id = devices.device_id) " +
      "AND NOT EXISTS (SELECT 1 FROM share_members m WHERE m.device_id = devices.device_id)",
  )
    .bind(now - GUEST_PRUNE_MS)
    .run();
}

export { MAX_TOMBSTONES, REMOVED_PRUNE_MS, TOMBSTONE } from "./tombstone";

/**
 * Cron job: of the removed devices older than [REMOVED_PRUNE_MS], keeps the newest [MAX_TOMBSTONES] of each account and
 * deletes the rest that own or joined no share (as [pruneIdleGuests]). Tombstones are fixed-size rows without the
 * plan-check columns, which the removal cleared.
 */
export async function pruneRemovedDevices(env: { DB: D1Database }, now = Date.now()): Promise<void> {
  await env.DB.prepare(
    "DELETE FROM devices WHERE device_id IN (SELECT device_id FROM (SELECT device_id, ROW_NUMBER() OVER (" +
      "PARTITION BY account_id ORDER BY COALESCE(removed_at, added_at) DESC, device_id DESC) AS place " +
      `FROM devices WHERE ${TOMBSTONE}) WHERE place > ?2) ` +
      "AND NOT EXISTS (SELECT 1 FROM shares s WHERE s.owner_device_id = devices.device_id) " +
      "AND NOT EXISTS (SELECT 1 FROM share_members m WHERE m.device_id = devices.device_id)",
  )
    .bind(now - REMOVED_PRUNE_MS, MAX_TOMBSTONES)
    .run();
  // The plan-check columns end at the removal (privacy policy), also for rows removed before the removal
  // itself cleared them; each such row is written once.
  await env.DB.prepare(
    "UPDATE devices SET paid_token_hash = NULL, last_used_at = NULL WHERE status = 'removed' AND (paid_token_hash IS NOT NULL OR last_used_at IS NOT NULL)",
  ).run();
}

/** Push tokens not refreshed for this long are deleted by the Cron (privacy policy: 270 days without a refresh). */
export const PUSH_TOKEN_MAX_AGE_MS = 270 * 24 * 3_600_000;

/** Cron job: deletes `push_tokens` rows whose `updated_at` is older than [PUSH_TOKEN_MAX_AGE_MS]. */
export async function prunePushTokens(env: { DB: D1Database }, now = Date.now()): Promise<void> {
  await env.DB.prepare("DELETE FROM push_tokens WHERE updated_at < ?").bind(now - PUSH_TOKEN_MAX_AGE_MS).run();
}
