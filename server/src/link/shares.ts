// `POST /v1/shares`, `GET /v1/shares`, `POST /v1/shares/:id/join`, `POST /v1/shares/:id/approve`, `POST /v1/shares/:id/extend` and `POST /v1/shares/:id/revoke`: link shares. The record holds the share ID, the role label, the
// expiry and the member accounts; the scope, the invite secret and every key stay on the devices. The
// hourly Cron deletes shares past their expiry and join requests that lapsed.
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { AppEnv } from "../app";
import { accountOf, deviceOf, requireDeviceToken, requireAccountSession } from "../auth/middleware";
import { bearer } from "../auth/tokens";
import { fromBase64Url } from "../crypto/encoding";
import type { LinkEnv } from "../env";
import { must, readObject } from "../http/body";
import { ApiError } from "../http/errors";
import { limitShareCreates, limitShareJoins, meterAccountReads } from "../limits/limits";
import { isId } from "../http/ids";
import { json } from "../http/json";
import {
  SHARE_LENGTHS_MS,
  SHARE_MAX_LENGTH_MS,
  SHARE_MAX_MEMBERS,
  SHARE_MAX_PENDING_PER_ACCOUNT,
  SHARE_MAX_PENDING_PER_SHARE,
  SHARE_REQUEST_LAPSE_MS,
  SHARE_TOLERANCE_MS,
} from "./limits";
import { loadPeerKey } from "./peer-key";

type LinkApp = AppEnv<LinkEnv>;

const ROLES = new Set(["view", "terminal", "workspace", "developer", "owner"]);

/**
 * Rooms told per Cron run: one room call each, inside the 50 subrequests of the invocation the share expiry has to
 * itself. Every expired share is deleted in the run whatever their number; the oldest are told.
 */
export const CRON_SHARES = 40;
/**
 * Share rows one account may hold, expired ones the Cron has not deleted yet included. A
 * person shares with a few people at a time; above it `POST /v1/shares` is `429 rate_limited` until one ends or expires.
 */
export const MAX_SHARES_PER_ACCOUNT = 20;

interface ShareRow {
  owner_account_id: string;
  owner_device_id: string;
  role: string;
  state: string;
  created_at: number;
  expires_at: number;
  extended: number;
}

function roomOf(env: LinkEnv, shareId: string): DurableObjectStub<import("./signal-room").SignalRoom> {
  return env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(`share:${shareId}`));
}

async function shareOf(db: D1Database, shareId: string): Promise<ShareRow> {
  const row = await db
    .prepare("SELECT owner_account_id, owner_device_id, role, state, created_at, expires_at, extended FROM shares WHERE share_id = ?")
    .bind(shareId)
    .first<ShareRow>();
  if (row === null) {
    throw new ApiError("not_found");
  }
  return row;
}

function idParam(c: Context<LinkApp>): string {
  const id = c.req.param("id");
  if (!isId(id)) {
    throw new ApiError("not_found");
  }
  return id;
}

/** Allowed members of the share other than `accountId` (at most 5). */
async function allowedOthers(db: D1Database, shareId: string, accountId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM share_members WHERE share_id = ? AND account_id != ? AND state = 'allowed'")
    .bind(shareId, accountId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** The body's number field, as a finite integer. */
function integer(value: unknown): number {
  return must(typeof value === "number" && Number.isSafeInteger(value) && value);
}

/** `POST /v1/shares/:id/revoke` takes the sharing device's token or the owner account's session; the token's `typ` decides which guard runs. */
const deviceOrAccount: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = bearer(c.req.header("Authorization"));
  let typ: unknown;
  try {
    const payload = fromBase64Url(token.split(".")[1] ?? "");
    typ = payload === null ? undefined : (JSON.parse(new TextDecoder().decode(payload)) as { typ?: unknown }).typ;
  } catch {
    typ = undefined;
  }
  if (typ === "acct") {
    return requireAccountSession()(c, next);
  }
  return requireDeviceToken(c, next);
};

export function shareRoutes(app: Hono<LinkApp>): void {
  // `POST /v1/shares`: create a share record.
  app.post("/v1/shares", requireDeviceToken, async (c) => {
    const d = deviceOf(c);
    const now = Date.now();
    const body = await readObject(c);
    const shareId = must(isId(body.shareId) && body.shareId);
    const role = must(typeof body.role === "string" && ROLES.has(body.role) && body.role);
    const expiresAt = integer(body.expiresAt);
    must(SHARE_LENGTHS_MS.some((length) => Math.abs(expiresAt - (now + length)) <= SHARE_TOLERANCE_MS));
    if (d.status !== "listed") {
      throw new ApiError("not_member");
    }
    if (d.plan !== "pro") {
      throw new ApiError("plan_required");
    }
    // 50 new shares a UTC day per account, so create and end in a loop never adds up to the day's
    // D1 writes and room calls; the cap of 20 below bounds the rows held.
    await limitShareCreates(c.env, d.accountId);
    if ((await c.env.DB.prepare("SELECT 1 AS present FROM shares WHERE share_id = ?").bind(shareId).first()) !== null) {
      throw new ApiError("bad_request");
    }
    let inserted: D1Result;
    try {
      inserted = await c.env.DB.prepare(
        "INSERT INTO shares (share_id, owner_account_id, owner_device_id, role, state, created_at, expires_at, extended) " +
          "SELECT ?1, ?2, ?3, ?4, 'open', ?5, ?6, 0 WHERE (SELECT COUNT(*) FROM shares WHERE owner_account_id = ?2) < ?7",
      )
        .bind(shareId, d.accountId, d.deviceId, role, now, expiresAt, MAX_SHARES_PER_ACCOUNT)
        .run();
    } catch {
      throw new ApiError("bad_request");
    }
    if (inserted.meta.changes !== 1) {
      throw new ApiError("rate_limited");
    }
    return json({ shareId, room: `share:${shareId}`, maxMembers: SHARE_MAX_MEMBERS }, 201);
  });

  // `GET /v1/shares`: the shares the account owns and the ones it joined, unexpired only. Its reads spend the account's read
  // bucket.
  app.get("/v1/shares", requireDeviceToken, async (c) => {
    const d = deviceOf(c);
    const now = Date.now();
    const members = "(SELECT COUNT(*) FROM share_members m WHERE m.share_id = s.share_id AND m.state = 'allowed') AS members";
    const { owned, joined } = await meterAccountReads(c.env, d.accountId, async (db) => {
      const owned = await db.prepare(
        `SELECT s.share_id, s.role, s.expires_at, s.state, ${members} FROM shares s WHERE s.owner_account_id = ? AND s.expires_at > ? ORDER BY s.expires_at`,
      )
        .bind(d.accountId, now)
        .all<{ share_id: string; role: string; expires_at: number; state: string; members: number }>();
      const joined = await db.prepare(
        `SELECT s.share_id, s.role, s.expires_at, s.state, ${members} FROM shares s JOIN share_members j ON j.share_id = s.share_id ` +
          "WHERE j.account_id = ? AND j.state = 'allowed' AND s.expires_at > ? ORDER BY s.expires_at",
      )
        .bind(d.accountId, now)
        .all<{ share_id: string; role: string; expires_at: number; state: string; members: number }>();
      return { owned, joined };
    });
    const shape = (owner: boolean) => (r: { share_id: string; role: string; expires_at: number; state: string; members: number }) => ({
      shareId: r.share_id,
      role: r.role,
      expiresAt: r.expires_at,
      state: r.state,
      members: r.members,
      owned: owner,
    });
    return json({ shares: [...owned.results.map(shape(true)), ...joined.results.map(shape(false))] });
  });

  // `POST /v1/shares/:id/join`: ask to join; the sharing device is told through its share room (`join_request`).
  app.post("/v1/shares/:id/join", requireAccountSession(), async (c) => {
    const session = accountOf(c);
    const shareId = idParam(c);
    const now = Date.now();
    const body = await readObject(c);
    const deviceId = must(isId(body.deviceId) && body.deviceId);
    const device = await c.env.DB.prepare("SELECT status FROM devices WHERE device_id = ? AND account_id = ?")
      .bind(deviceId, session.accountId)
      .first<{ status: string }>();
    if (device === null || device.status === "removed") {
      throw new ApiError("not_member");
    }
    const share = await shareOf(c.env.DB, shareId);
    if (share.expires_at <= now) {
      throw new ApiError("expired");
    }
    if (share.owner_account_id === session.accountId) {
      throw new ApiError("own_share");
    }
    const mine = await c.env.DB.prepare("SELECT state, device_id, lapses_at FROM share_members WHERE share_id = ? AND account_id = ?")
      .bind(shareId, session.accountId)
      .first<{ state: string; device_id: string; lapses_at: number | null }>();
    if (mine?.state === "allowed" && mine.device_id === deviceId) {
      return json({ state: "allowed" }, 202);
    }
    // A denial (`POST /v1/shares/:id/approve`) keeps the account's row as a request without a lapse time until the share ends, so the
    // account cannot ask again for this share. Live requests always carry `lapses_at`.
    if (mine?.state === "requested" && mine.lapses_at === null) {
      throw new ApiError("not_member");
    }
    // Only allowed members fill a share; live requests never do, so other accounts cannot keep it full.
    if ((await allowedOthers(c.env.DB, shareId, session.accountId)) >= SHARE_MAX_MEMBERS) {
      throw new ApiError("share_full");
    }
    // One account holds at most a few live requests across shares at once; a request lapses after 2 min.
    const pending = await c.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM share_members WHERE account_id = ? AND share_id != ? AND state = 'requested' AND lapses_at > ?",
    )
      .bind(session.accountId, shareId, now)
      .first<{ n: number }>();
    if ((pending?.n ?? 0) >= SHARE_MAX_PENDING_PER_ACCOUNT) {
      throw new ApiError("rate_limited", SHARE_REQUEST_LAPSE_MS);
    }
    // One share holds a few live requests from other accounts at once.
    const asking = await c.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM share_members WHERE share_id = ? AND account_id != ? AND state = 'requested' AND lapses_at > ?",
    )
      .bind(shareId, session.accountId, now)
      .first<{ n: number }>();
    if ((asking?.n ?? 0) >= SHARE_MAX_PENDING_PER_SHARE) {
      throw new ApiError("rate_limited", SHARE_REQUEST_LAPSE_MS);
    }
    const key = await loadPeerKey(c.env.DB, deviceId, session.accountId);
    if (key === null) {
      throw new ApiError("not_member");
    }
    // 50 written requests a UTC day per account; the same request asked again rewrites its row.
    await limitShareJoins(c.env, session.accountId);
    const lapsesAt = now + SHARE_REQUEST_LAPSE_MS;
    await c.env.DB.prepare(
      "INSERT INTO share_members (share_id, account_id, device_id, state, requested_at, lapses_at, allowed_at) VALUES (?, ?, ?, 'requested', ?, ?, NULL) " +
        "ON CONFLICT (share_id, account_id) DO UPDATE SET device_id = excluded.device_id, state = 'requested', requested_at = excluded.requested_at, " +
        "lapses_at = excluded.lapses_at, allowed_at = NULL",
    )
      .bind(shareId, session.accountId, deviceId, now, lapsesAt)
      .run();
    // Name and email come from the session and travel to the sharing device only; they are never written to D1 or to Durable Object storage (the share room holds them in memory for the 2-minute window).
    const text = JSON.stringify({
      type: "join_request",
      shareId,
      accountId: session.accountId,
      deviceId,
      name: session.name ?? "",
      email: session.email ?? "",
      lapsesAt,
      identityKey: key.identityKey,
      binding: key.binding,
    });
    if (mine !== null && mine.device_id !== deviceId) {
      // The earlier device's socket holds no request any more.
      await roomOf(c.env, shareId).deviceReplaced(mine.device_id);
    }
    await roomOf(c.env, shareId).joinRequest({ accountId: session.accountId, deviceId, ownerDeviceId: share.owner_device_id, lapsesAt, text });
    return json({ state: "requested", lapsesAt }, 202);
  });

  // `POST /v1/shares/:id/approve`: the sharing device allows or denies one request.
  app.post("/v1/shares/:id/approve", requireDeviceToken, async (c) => {
    const d = deviceOf(c);
    const shareId = idParam(c);
    const now = Date.now();
    const body = await readObject(c);
    const accountId = must(isId(body.accountId) && body.accountId);
    const deviceId = must(isId(body.deviceId) && body.deviceId);
    const allow = must(typeof body.allow === "boolean" ? { value: body.allow } : null).value;
    const share = await shareOf(c.env.DB, shareId);
    if (share.owner_account_id !== d.accountId || share.owner_device_id !== d.deviceId) {
      throw new ApiError("not_member");
    }
    if (share.expires_at <= now) {
      throw new ApiError("expired");
    }
    const request = await c.env.DB.prepare(
      "SELECT lapses_at FROM share_members WHERE share_id = ? AND account_id = ? AND device_id = ? AND state = 'requested'",
    )
      .bind(shareId, accountId, deviceId)
      .first<{ lapses_at: number | null }>();
    if (request === null) {
      throw new ApiError("not_found");
    }
    if (request.lapses_at === null || request.lapses_at <= now) {
      throw new ApiError("expired");
    }
    if (allow) {
      if ((await allowedOthers(c.env.DB, shareId, accountId)) >= SHARE_MAX_MEMBERS) {
        throw new ApiError("share_full");
      }
      // The cap is part of the write itself, so two Allows that run at once never both pass a count read
      // before either wrote (at most 5 people). D1 runs one statement at a time.
      const allowed = await c.env.DB.prepare(
        "UPDATE share_members SET state = 'allowed', allowed_at = ?, lapses_at = NULL " +
          "WHERE share_id = ? AND account_id = ? AND device_id = ? " +
          "AND (SELECT COUNT(*) FROM share_members WHERE share_id = ? AND account_id != ? AND state = 'allowed') < ?",
      )
        .bind(now, shareId, accountId, deviceId, shareId, accountId, SHARE_MAX_MEMBERS)
        .run();
      if ((allowed.meta.changes ?? 0) === 0) {
        throw new ApiError("share_full");
      }
      await c.env.DB.prepare("UPDATE shares SET state = 'active' WHERE share_id = ?").bind(shareId).run();
    } else {
      // The row stays as the denial until the share ends, so the account cannot ask again.
      await c.env.DB.prepare("UPDATE share_members SET lapses_at = NULL, requested_at = ? WHERE share_id = ? AND account_id = ?")
        .bind(now, shareId, accountId)
        .run();
      await roomOf(c.env, shareId).memberRemoved({ shareId, accountId, deviceId, ownerDeviceId: share.owner_device_id, notify: "owner" });
    }
    return new Response(null, { status: 204 });
  });

  // `POST /v1/shares/:id/extend`: once, by the original length, never past 7 days from creation.
  app.post("/v1/shares/:id/extend", requireDeviceToken, async (c) => {
    const d = deviceOf(c);
    const shareId = idParam(c);
    const now = Date.now();
    const body = await readObject(c);
    const expiresAt = integer(body.expiresAt);
    const share = await shareOf(c.env.DB, shareId);
    if (share.owner_account_id !== d.accountId || share.owner_device_id !== d.deviceId) {
      throw new ApiError("not_member");
    }
    if (d.plan !== "pro") {
      throw new ApiError("plan_required");
    }
    if (share.expires_at <= now) {
      throw new ApiError("expired");
    }
    if (share.extended !== 0) {
      throw new ApiError("conflict");
    }
    const expected = share.expires_at + (share.expires_at - share.created_at);
    must(Math.abs(expiresAt - expected) <= SHARE_TOLERANCE_MS);
    must(expiresAt <= share.created_at + SHARE_MAX_LENGTH_MS + SHARE_TOLERANCE_MS);
    const done = await c.env.DB.prepare("UPDATE shares SET expires_at = ?, extended = 1 WHERE share_id = ? AND extended = 0")
      .bind(expiresAt, shareId)
      .run();
    if (done.meta.changes === 0) {
      throw new ApiError("conflict");
    }
    return json({ expiresAt });
  });

  // `POST /v1/shares/:id/revoke`: end the share, or remove one member; the room closes the affected sockets at once.
  app.post("/v1/shares/:id/revoke", deviceOrAccount, async (c) => {
    const shareId = idParam(c);
    const body = await readObject(c, { allowEmpty: true });
    const share = await shareOf(c.env.DB, shareId);
    const device = c.get("device");
    const account = c.get("account");
    const byOwner =
      device !== undefined
        ? share.owner_account_id === device.accountId && share.owner_device_id === device.deviceId
        : account !== undefined && share.owner_account_id === account.accountId;
    if (!byOwner) {
      throw new ApiError("not_member");
    }
    const room = roomOf(c.env, shareId);
    if (body.accountId === undefined) {
      await c.env.DB.batch([
        c.env.DB.prepare("DELETE FROM share_members WHERE share_id = ?").bind(shareId),
        c.env.DB.prepare("DELETE FROM shares WHERE share_id = ?").bind(shareId),
      ]);
      await room.shareEnded(shareId, share.owner_account_id);
    } else {
      const accountId = must(isId(body.accountId) && body.accountId);
      // A denial or an earlier removal is no member to remove.
      const member = await c.env.DB.prepare(
        "SELECT device_id FROM share_members WHERE share_id = ? AND account_id = ? AND NOT (state = 'requested' AND lapses_at IS NULL)",
      )
        .bind(shareId, accountId)
        .first<{ device_id: string }>();
      if (member === null) {
        throw new ApiError("not_found");
      }
      // The row becomes a denial (a request without a lapse time) until the share ends, so a removed person cannot ask
      // to join this share again; the join route refuses that shape with `not_member`.
      await c.env.DB.prepare(
        "UPDATE share_members SET state = 'requested', lapses_at = NULL, allowed_at = NULL, requested_at = ? WHERE share_id = ? AND account_id = ?",
      )
        .bind(Date.now(), shareId, accountId)
        .run();
      await room.memberRemoved({ shareId, accountId, deviceId: member.device_id, ownerDeviceId: share.owner_device_id, notify: "all" });
    }
    return new Response(null, { status: 204 });
  });
}

/**
 * Hourly Cron: delete every share past `expires_at` with its members and join requests that lapsed, in one
 * batch, then tell the rooms of the oldest [CRON_SHARES] of them (`share_ended`, 4410).: the rows
 * never pile up behind the room calls; a room not told refuses the share anyway, since D1 no longer holds it (every
 * send and relay re-reads D1 once the expiry in its record passed). Two D1 calls plus one per room told.
 */
export async function runShareExpiry(env: LinkEnv, now = Date.now()): Promise<void> {
  const { results } = await env.DB.prepare("SELECT share_id, owner_account_id FROM shares WHERE expires_at <= ? ORDER BY expires_at LIMIT ?")
    .bind(now, CRON_SHARES)
    .all<{ share_id: string; owner_account_id: string }>();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM share_members WHERE state = 'requested' AND lapses_at <= ?").bind(now),
    env.DB.prepare("DELETE FROM share_members WHERE share_id IN (SELECT share_id FROM shares WHERE expires_at <= ?)").bind(now),
    env.DB.prepare("DELETE FROM shares WHERE expires_at <= ?").bind(now),
  ]);
  for (const share of results) {
    try {
      await roomOf(env, share.share_id).shareEnded(share.share_id, share.owner_account_id);
    } catch {
      // The room is only a courtesy here; D1 already refuses the share.
    }
  }
}
