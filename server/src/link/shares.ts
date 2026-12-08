// Link shares. The record holds the share ID, the role label, the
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

/** Shares ended per Cron run: one room call each, inside the 50 subrequests of a free invocation. */
const CRON_SHARES = 40;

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

/** Route 23 takes the sharing device's token or the owner account's session; the token's `typ` decides which guard runs. */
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
  // Route 18: create a share record.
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
    if ((await c.env.DB.prepare("SELECT 1 AS present FROM shares WHERE share_id = ?").bind(shareId).first()) !== null) {
      throw new ApiError("bad_request");
    }
    try {
      await c.env.DB.prepare(
        "INSERT INTO shares (share_id, owner_account_id, owner_device_id, role, state, created_at, expires_at, extended) VALUES (?, ?, ?, ?, 'open', ?, ?, 0)",
      )
        .bind(shareId, d.accountId, d.deviceId, role, now, expiresAt)
        .run();
    } catch {
      throw new ApiError("bad_request");
    }
    return json({ shareId, room: `share:${shareId}`, maxMembers: SHARE_MAX_MEMBERS }, 201);
  });

  // Route 19: the shares the account owns and the ones it joined, unexpired only.
  app.get("/v1/shares", requireDeviceToken, async (c) => {
    const d = deviceOf(c);
    const now = Date.now();
    const members = "(SELECT COUNT(*) FROM share_members m WHERE m.share_id = s.share_id AND m.state = 'allowed') AS members";
    const owned = await c.env.DB.prepare(
      `SELECT s.share_id, s.role, s.expires_at, s.state, ${members} FROM shares s WHERE s.owner_account_id = ? AND s.expires_at > ? ORDER BY s.expires_at`,
    )
      .bind(d.accountId, now)
      .all<{ share_id: string; role: string; expires_at: number; state: string; members: number }>();
    const joined = await c.env.DB.prepare(
      `SELECT s.share_id, s.role, s.expires_at, s.state, ${members} FROM shares s JOIN share_members j ON j.share_id = s.share_id ` +
        "WHERE j.account_id = ? AND j.state = 'allowed' AND s.expires_at > ? ORDER BY s.expires_at",
    )
      .bind(d.accountId, now)
      .all<{ share_id: string; role: string; expires_at: number; state: string; members: number }>();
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

  // Route 20: ask to join; the sharing device is told through its share room (`join_request`).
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
    // A denial (route 21) keeps the account's row as a request without a lapse time until the share ends, so the
    // account cannot ask again for this share (RR-12). Live requests always carry `lapses_at`.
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
    // One share holds a few live requests from other accounts at once (RR-12).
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
    const lapsesAt = now + SHARE_REQUEST_LAPSE_MS;
    await c.env.DB.prepare(
      "INSERT INTO share_members (share_id, account_id, device_id, state, requested_at, lapses_at, allowed_at) VALUES (?, ?, ?, 'requested', ?, ?, NULL) " +
        "ON CONFLICT (share_id, account_id) DO UPDATE SET device_id = excluded.device_id, state = 'requested', requested_at = excluded.requested_at, " +
        "lapses_at = excluded.lapses_at, allowed_at = NULL",
    )
      .bind(shareId, session.accountId, deviceId, now, lapsesAt)
      .run();
    // Name and email come from the session and travel to the sharing device only; they are never written to D1.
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
    await roomOf(c.env, shareId).joinRequest({ accountId: session.accountId, deviceId, ownerDeviceId: share.owner_device_id, lapsesAt, text });
    return json({ state: "requested", lapsesAt }, 202);
  });

  // Route 21: the sharing device allows or denies one request.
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
      await c.env.DB.batch([
        c.env.DB.prepare(
          "UPDATE share_members SET state = 'allowed', allowed_at = ?, lapses_at = NULL WHERE share_id = ? AND account_id = ? AND device_id = ?",
        ).bind(now, shareId, accountId, deviceId),
        c.env.DB.prepare("UPDATE shares SET state = 'active' WHERE share_id = ?").bind(shareId),
      ]);
    } else {
      // The row stays as the denial until the share ends, so the account cannot ask again (RR-12).
      await c.env.DB.prepare("UPDATE share_members SET lapses_at = NULL, requested_at = ? WHERE share_id = ? AND account_id = ?")
        .bind(now, shareId, accountId)
        .run();
      await roomOf(c.env, shareId).memberRemoved({ shareId, accountId, deviceId, ownerDeviceId: share.owner_device_id, notify: "owner" });
    }
    return new Response(null, { status: 204 });
  });

  // Route 22: once, by the original length, never past 7 days from creation.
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

  // Route 23: end the share, or remove one member; the room closes the affected sockets at once.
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
      const member = await c.env.DB.prepare("SELECT device_id FROM share_members WHERE share_id = ? AND account_id = ?")
        .bind(shareId, accountId)
        .first<{ device_id: string }>();
      if (member === null) {
        throw new ApiError("not_found");
      }
      await c.env.DB.prepare("DELETE FROM share_members WHERE share_id = ? AND account_id = ?").bind(shareId, accountId).run();
      await room.memberRemoved({ shareId, accountId, deviceId: member.device_id, ownerDeviceId: share.owner_device_id, notify: "all" });
    }
    return new Response(null, { status: 204 });
  });
}

/**
 * Hourly Cron: delete shares past `expires_at` with their members and tell their rooms (`share_ended`, 4410),
 * and delete join requests that lapsed. A run ends at most 40 shares; the rest follow in the next hour.
 */
export async function runShareExpiry(env: LinkEnv, now = Date.now()): Promise<void> {
  const { results } = await env.DB.prepare("SELECT share_id, owner_account_id FROM shares WHERE expires_at <= ? LIMIT ?")
    .bind(now, CRON_SHARES)
    .all<{ share_id: string; owner_account_id: string }>();
  const statements = [env.DB.prepare("DELETE FROM share_members WHERE state = 'requested' AND lapses_at <= ?").bind(now)];
  for (const share of results) {
    statements.push(
      env.DB.prepare("DELETE FROM share_members WHERE share_id = ?").bind(share.share_id),
      env.DB.prepare("DELETE FROM shares WHERE share_id = ?").bind(share.share_id),
    );
  }
  await env.DB.batch(statements);
  for (const share of results) {
    try {
      await roomOf(env, share.share_id).shareEnded(share.share_id, share.owner_account_id);
    } catch {
      // The room is only a courtesy here; D1 already refuses the share.
    }
  }
}
