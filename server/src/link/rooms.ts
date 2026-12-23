// Room names and membership. The Worker decides who may join from the verified device
// token and D1; the room objects trust only the member record the Worker hands them.
import type { DeviceAuth } from "../auth/middleware";
import { ApiError } from "../http/errors";
import { isId } from "../http/ids";

export type RoomKind = "account" | "share" | "pair";

export interface RoomName {
  kind: RoomKind;
  /** `account:<accountId>`, `share:<shareId>` or `pair:<roomHash>`; also the room object's name. */
  name: string;
  /** Account ID, share ID or room hash. */
  key: string;
}

/** The verified attachment of a room socket: kept in the socket's memory, never in storage. */
export interface Member {
  room: string;
  kind: RoomKind;
  accountId: string;
  deviceId: string;
  listed: boolean;
  /** Device-token expiry, Unix ms; after it the room closes the socket with 4401. */
  exp: number;
  /** Share rooms only: what the Worker found in D1; the room re-checks D1 once an expiry below passes. */
  share?: ShareMember;
}

/** The part of a share room's member record that the room routes and expires by. */
export interface ShareMember {
  role: ShareRole;
  ownerDeviceId: string;
  /** The sharing account, which pays for the room (its day of kept envelopes); absent on sockets from before. */
  ownerAccountId?: string;
  /** The share's expiry, Unix ms: after it a send closes the socket with 4410 unless D1 shows an extension. */
  expiresAt: number;
  /** A requester's request lapses here, Unix ms. */
  lapsesAt?: number;
}

const ROOM_HASH = /^[0-9a-f]{32}$/;

/** Reads the `room` query of `GET /v1/signal` (and the `room` field of `POST /v1/wake` and `POST /v1/relay`) for the caller's account. */
export function parseRoom(value: unknown, accountId: string, allowPair: boolean): RoomName {
  if (value === "account") {
    return { kind: "account", name: `account:${accountId}`, key: accountId };
  }
  if (typeof value === "string" && value.startsWith("share:") && isId(value.slice(6))) {
    return { kind: "share", name: value, key: value.slice(6) };
  }
  if (allowPair && typeof value === "string" && value.startsWith("pair:") && ROOM_HASH.test(value.slice(5))) {
    return { kind: "pair", name: value, key: value.slice(5) };
  }
  throw new ApiError("bad_request");
}

interface ShareRow {
  owner_account_id: string;
  owner_device_id: string;
  expires_at: number;
}

/** The sharing device, a member device after approval, or a device whose join request has not lapsed. */
export type ShareRole = "owner" | "member" | "requester";

export interface ShareAccess {
  role: ShareRole;
  ownerAccountId: string;
  ownerDeviceId: string;
  expiresAt: number;
  lapsesAt?: number;
}

/** The device's access to a live share; `404 not_found`, `410 expired` or `403 not_member` otherwise. */
export async function shareAccess(db: D1Database, shareId: string, accountId: string, deviceId: string, now: number): Promise<ShareAccess> {
  const share = await db
    .prepare("SELECT owner_account_id, owner_device_id, expires_at FROM shares WHERE share_id = ?")
    .bind(shareId)
    .first<ShareRow>();
  if (share === null) {
    throw new ApiError("not_found");
  }
  if (share.expires_at <= now) {
    throw new ApiError("expired");
  }
  const base = { ownerAccountId: share.owner_account_id, ownerDeviceId: share.owner_device_id, expiresAt: share.expires_at };
  if (share.owner_account_id === accountId && share.owner_device_id === deviceId) {
    return { role: "owner", ...base };
  }
  const member = await db
    .prepare("SELECT state, lapses_at FROM share_members WHERE share_id = ? AND account_id = ? AND device_id = ?")
    .bind(shareId, accountId, deviceId)
    .first<{ state: "requested" | "allowed"; lapses_at: number | null }>();
  if (member?.state === "allowed") {
    return { role: "member", ...base };
  }
  if (member?.state === "requested" && member.lapses_at !== null && member.lapses_at > now) {
    return { role: "requester", ...base, lapsesAt: member.lapses_at };
  }
  throw new ApiError("not_member");
}

export async function shareRole(db: D1Database, shareId: string, accountId: string, deviceId: string, now: number): Promise<ShareRole> {
  return (await shareAccess(db, shareId, accountId, deviceId, now)).role;
}

/** The member record part of a share access. */
export function shareMember(access: ShareAccess): ShareMember {
  const out: ShareMember = { role: access.role, ownerDeviceId: access.ownerDeviceId, ownerAccountId: access.ownerAccountId, expiresAt: access.expiresAt };
  if (access.lapsesAt !== undefined) {
    out.lapsesAt = access.lapsesAt;
  }
  return out;
}

/**
 * Pro for account and pairing rooms, Free members and requesters admitted to share rooms; account
 * rooms take listed devices only, pairing rooms also the new, not yet listed device.
 */
export async function admit(db: D1Database, device: DeviceAuth, room: RoomName, now: number): Promise<ShareAccess | undefined> {
  if (room.kind === "share") {
    return shareAccess(db, room.key, device.accountId, device.deviceId, now);
  }
  if (device.plan !== "pro") {
    throw new ApiError("plan_required");
  }
  if (room.kind === "account" && device.status !== "listed") {
    throw new ApiError("not_member");
  }
  return undefined;
}

/** Whether `deviceId` may receive in `room`: a listed device of the account, or the share's sharing device, a member device or a device with a live join request (so the sharer can answer it). */
export async function isRecipient(db: D1Database, room: RoomName, deviceId: string, now: number): Promise<{ accountId: string } | null> {
  if (room.kind === "account") {
    const row = await db
      .prepare("SELECT 1 AS present FROM devices WHERE device_id = ? AND account_id = ? AND status = 'listed'")
      .bind(deviceId, room.key)
      .first();
    return row === null ? null : { accountId: room.key };
  }
  if (room.kind === "share") {
    const row = await db
      .prepare(
        "SELECT s.owner_account_id AS account_id FROM shares s WHERE s.share_id = ?1 AND s.owner_device_id = ?2 AND s.expires_at > ?3 " +
          "UNION ALL SELECT m.account_id FROM share_members m JOIN shares s ON s.share_id = m.share_id " +
          "WHERE m.share_id = ?1 AND m.device_id = ?2 AND s.expires_at > ?3 " +
          "AND (m.state = 'allowed' OR (m.state = 'requested' AND m.lapses_at > ?3)) LIMIT 1",
      )
      .bind(room.key, deviceId, now)
      .first<{ account_id: string }>();
    if (row === null) {
      return null;
    }
    const device = await db
      .prepare("SELECT 1 AS present FROM devices WHERE device_id = ? AND account_id = ? AND status != 'removed'")
      .bind(deviceId, row.account_id)
      .first();
    return device === null ? null : { accountId: row.account_id };
  }
  return null;
}

export function roomName(kind: RoomKind, key: string): string {
  return `${kind}:${key}`;
}
