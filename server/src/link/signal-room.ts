// SignalRoom: one class for account, share and pairing rooms. WebSocket Hibernation
// API with `ping`/`pong` answered without waking, so idle rooms cost nothing. Envelopes pass through byte for byte; the
// room reads only the header fields it routes by and never `enc`, `ct` or `sig`. Storage: undelivered
// envelopes `pending:<id>` for at most 10 minutes, the pairing record `room`, and in account rooms the day's relay
// totals `relay:<YYYY-MM-DD>`. No connection log, and nothing else survives in memory: every per-socket value lives
// in the socket's hibernation attachment.
import { DurableObject } from "cloudflare:workers";
import { utcDay } from "../day";
import type { Env } from "../env";
import { ApiError, type ErrorCode, ERRORS, errorResponse } from "../http/errors";
import { isId, newId } from "../http/ids";
import { rawMember } from "./json-span";
import {
  CLOSE,
  PAIR_ROOM_TTL_MS,
  PENDING_MAX_PER_DEVICE,
  PENDING_TTL_MS,
  ROOM_MAX_SOCKETS,
  SIGNAL_MAX_FRAME_BYTES,
  SIGNAL_RATE_LIMIT,
  SIGNAL_RATE_WINDOW_MS,
} from "./limits";
import { loadPeerKey } from "./peer-key";
import { isRecipient, type Member, type RoomName, shareAccess, shareMember } from "./rooms";
import { addUsage } from "./usage";
import { wakeDevice } from "./wake";

const DAY_MS = 86_400_000;

/** Envelope kinds. */
const KINDS = new Set(["offer", "answer", "candidates", "relay", "bye", "noise", "attention", "share_hello"]);

interface Attachment extends Member {
  windowStart: number;
  count: number;
}

/**
 * `pending:<id>`: an envelope for an absent device, as the sender wrote it. `pending:jr:<accountId>` is the one other
 * record under this key: the latest `join_request` for the sharing device (`kind` set, `env` the message text), kept
 * until the request lapses; `from` is the requesting device. It is never delivered by `fetch`.
 */
interface Pending {
  to: string;
  from: string;
  env: string;
  expiresAt: number;
  kind?: "join_request";
}

/** `room` of a pairing room: the creating account, the expiry and the (at most two) devices that joined. */
interface PairRecord {
  accountId: string;
  expiresAt: number;
  devices: string[];
}

/** `relay:<YYYY-MM-DD>` of an account room. */
export interface RelayDay {
  seconds: number;
  bytes: number;
}

export const MEMBER_HEADER = "X-Member";
export const CREATE_HEADER = "X-Create";
export const REQUEST_ID_HEADER = "X-Request-Id";
/** Share rooms: the sharing device's `peer_key` message, read from D1 by the Worker, for a member or requester. */
export const PEER_KEY_HEADER = "X-Peer-Key";

const encoder = new TextEncoder();

function send(ws: WebSocket, text: string): void {
  try {
    ws.send(text);
  } catch {
    // The socket closed meanwhile; its close handler runs next.
  }
}

function sendError(ws: WebSocket, code: ErrorCode): void {
  send(ws, JSON.stringify({ type: "error", code, message: ERRORS[code][1] }));
}

function closeQuietly(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

function roomOf(member: Member): RoomName {
  return { kind: member.kind, name: member.room, key: member.room.slice(member.kind.length + 1) };
}

function deliverText(id: string, from: string, rawEnv: string): string {
  return `{"type":"deliver","id":${JSON.stringify(id)},"from":${JSON.stringify(from)},"env":${rawEnv}}`;
}

export class SignalRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** The upgrade the Worker forwards with the verified member record. */
  override async fetch(request: Request): Promise<Response> {
    const requestId = request.headers.get(REQUEST_ID_HEADER) ?? newId();
    try {
      return await this.join(request);
    } catch (err) {
      if (err instanceof ApiError) {
        return errorResponse(err.code, requestId, err.retryAfterMs);
      }
      throw err;
    }
  }

  private async join(request: Request): Promise<Response> {
    const header = request.headers.get(MEMBER_HEADER);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket" || header === null) {
      throw new ApiError("bad_request");
    }
    const member = JSON.parse(header) as Member;
    const now = Date.now();
    let pair: PairRecord | undefined;
    if (member.kind === "pair") {
      pair = await this.joinPair(member, request.headers.get(CREATE_HEADER) === "1", now);
    }
    for (const old of this.ctx.getWebSockets(member.deviceId)) {
      closeQuietly(old, CLOSE.normal, "replaced");
    }
    const others = this.open().filter((s) => s.deviceId !== member.deviceId);
    if (others.length >= ROOM_MAX_SOCKETS[member.kind]) {
      throw new ApiError("not_member");
    }
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [member.deviceId]);
    const attachment: Attachment = { ...member, windowStart: now, count: 0 };
    server.serializeAttachment(attachment);
    const pending = (await this.pendingFor(member.deviceId, now)).size;
    send(
      server,
      JSON.stringify({ type: "welcome", room: member.room, you: member.deviceId, members: others.map((m) => m.deviceId), pending }),
    );
    this.broadcastPresence();
    if (pair !== undefined && pair.devices[0] !== member.deviceId) {
      await this.sendPeerKey(server, pair.devices[0] as string, pair.accountId);
    }
    if (member.kind === "share" && member.share !== undefined) {
      const peerKey = request.headers.get(PEER_KEY_HEADER);
      if (member.share.role === "owner") {
        await this.deliverJoinRequests(server, member.deviceId, now);
      } else if (peerKey !== null) {
        send(server, peerKey);
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Pairing rooms: created by the showing device, joined once by one more device of that account. */
  private async joinPair(member: Member, create: boolean, now: number): Promise<PairRecord> {
    let record = await this.ctx.storage.get<PairRecord>("room");
    if (record !== undefined && now >= record.expiresAt) {
      throw new ApiError("expired");
    }
    if (record === undefined) {
      if (!create) {
        throw new ApiError("not_found");
      }
      record = { accountId: member.accountId, expiresAt: now + PAIR_ROOM_TTL_MS, devices: [member.deviceId] };
      await this.ctx.storage.put("room", record);
      await this.scheduleAlarm(now);
      return record;
    }
    if (record.accountId !== member.accountId) {
      throw new ApiError("different_account");
    }
    if (!record.devices.includes(member.deviceId)) {
      if (record.devices.length >= ROOM_MAX_SOCKETS.pair) {
        throw new ApiError("not_member");
      }
      record.devices.push(member.deviceId);
      await this.ctx.storage.put("room", record);
      if (record.devices.length === ROOM_MAX_SOCKETS.pair) {
        await addUsage(this.env.DB, { pairings: 1 }, now);
      }
    }
    return record;
  }

  /** Typed-code path: the creating device's public keys from `devices`, to the joining device. */
  private async sendPeerKey(ws: WebSocket, creator: string, accountId: string): Promise<void> {
    const key = await loadPeerKey(this.env.DB, creator, accountId);
    if (key !== null) {
      send(ws, JSON.stringify(key));
    }
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") {
      closeQuietly(ws, CLOSE.unsupported, "text_only");
      return;
    }
    if (message.length > SIGNAL_MAX_FRAME_BYTES || encoder.encode(message).byteLength > SIGNAL_MAX_FRAME_BYTES) {
      sendError(ws, "too_large");
      closeQuietly(ws, CLOSE.tooBig, "too_large");
      return;
    }
    const me = ws.deserializeAttachment() as Attachment;
    const now = Date.now();
    if (now >= me.exp) {
      closeQuietly(ws, CLOSE.tokenExpired, "token_expired");
      return;
    }
    if (now - me.windowStart >= SIGNAL_RATE_WINDOW_MS) {
      me.windowStart = now;
      me.count = 0;
    }
    me.count += 1;
    ws.serializeAttachment(me);
    if (me.count > SIGNAL_RATE_LIMIT) {
      sendError(ws, "rate_limited");
      closeQuietly(ws, CLOSE.limited, "rate_limited");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      sendError(ws, "bad_request");
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      sendError(ws, "bad_request");
      return;
    }
    const msg = parsed as Record<string, unknown>;
    switch (msg.type) {
      case "send":
        await this.forward(ws, me, msg, message, now);
        return;
      case "fetch":
        await this.deliverPending(ws, me.deviceId, now);
        return;
      case "ack":
        await this.ack(ws, me.deviceId, msg.ids);
        return;
      case "presence":
        send(ws, JSON.stringify({ type: "presence", online: this.open().map((m) => m.deviceId) }));
        return;
      case "bye":
        closeQuietly(ws, CLOSE.normal, "bye");
        await this.left(ws);
        return;
      default:
        sendError(ws, "bad_request");
    }
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    closeQuietly(ws, code === 1005 || code === 1006 ? CLOSE.normal : code, "closed");
    await this.left(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    closeQuietly(ws, CLOSE.normal, "error");
    await this.left(ws);
  }

  /** Presence to the others; a pairing room that has served its two devices is gone once both left (one use). */
  private async left(ws: WebSocket): Promise<void> {
    this.broadcastPresence(ws);
    const me = ws.deserializeAttachment() as Attachment | null;
    if (me?.kind !== "pair" || this.open(ws).length > 0) {
      return;
    }
    const record = await this.ctx.storage.get<PairRecord>("room");
    if (record !== undefined && record.devices.length >= ROOM_MAX_SOCKETS.pair) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    }
  }

  /** `send`: deliver to a connected device, or keep for 10 minutes and optionally wake it. */
  private async forward(ws: WebSocket, me: Attachment, msg: Record<string, unknown>, text: string, now: number): Promise<void> {
    const to = msg.to;
    const env = msg.env as Record<string, unknown> | null;
    if (
      !isId(to) ||
      to === me.deviceId ||
      typeof env !== "object" ||
      env === null ||
      Array.isArray(env) ||
      env.v !== 1 ||
      typeof env.kind !== "string" ||
      !KINDS.has(env.kind) ||
      env.room !== me.room ||
      env.from !== me.deviceId ||
      env.to !== to ||
      (msg.wake !== undefined && typeof msg.wake !== "boolean")
    ) {
      sendError(ws, "bad_request");
      return;
    }
    if (me.share !== undefined) {
      if (!(await this.shareGate(ws, me, now))) {
        return;
      }
      if (me.share.role !== "owner" && to !== me.share.ownerDeviceId) {
        sendError(ws, "not_member");
        return;
      }
    }
    const raw = rawMember(text, "env");
    if (raw === undefined) {
      sendError(ws, "bad_request");
      return;
    }
    const id = newId();
    const target = this.ctx.getWebSockets(to).find((s) => s !== ws && s.readyState === WebSocket.OPEN);
    if (target !== undefined) {
      send(target, deliverText(id, me.deviceId, raw));
    } else if (!(await this.keep(ws, me, to, id, raw, msg.wake === true, now))) {
      return;
    }
    if (env.kind === "answer") {
      await addUsage(this.env.DB, { connection_attempts: 1 }, now);
    }
  }

  private async keep(ws: WebSocket, me: Attachment, to: string, id: string, raw: string, wake: boolean, now: number): Promise<boolean> {
    const room = roomOf(me);
    if (room.kind === "pair") {
      sendError(ws, "not_found");
      return false;
    }
    if ((await isRecipient(this.env.DB, room, to, now)) === null) {
      sendError(ws, "not_member");
      return false;
    }
    if ((await this.pendingFor(to, now)).size >= PENDING_MAX_PER_DEVICE) {
      sendError(ws, "rate_limited");
      return false;
    }
    const pending: Pending = { to, from: me.deviceId, env: raw, expiresAt: now + PENDING_TTL_MS };
    await this.ctx.storage.put(`pending:${id}`, pending);
    await this.scheduleAlarm(now);
    if (wake) {
      try {
        // A target without a push token is told to the waker, which says that phone can't be
        // woken; the envelope stays kept for its 10 minutes in case the device comes back by itself.
        if ((await wakeDevice(this.env, to, newId(), now)) === "no_token") {
          // `to` names the device, so a sender with several offers out knows which one can't be woken.
          send(ws, JSON.stringify({ type: "error", code: "no_token", message: ERRORS.no_token[1], to }));
        }
      } catch (err) {
        sendError(ws, err instanceof ApiError ? err.code : "internal");
      }
    }
    return true;
  }

  /** Pending envelopes for one device, live ones only, by ID. */
  private async pendingFor(deviceId: string, now: number): Promise<Map<string, Pending>> {
    const out = new Map<string, Pending>();
    for (const [key, value] of await this.ctx.storage.list<Pending>({ prefix: "pending:" })) {
      if (value.kind === undefined && value.to === deviceId && value.expiresAt > now) {
        out.set(key.slice(8), value);
      }
    }
    return out;
  }

  /** `fetch`: every pending envelope for this device; each stays until `ack` or its 10 minutes end. */
  private async deliverPending(ws: WebSocket, deviceId: string, now: number): Promise<void> {
    for (const [id, p] of await this.pendingFor(deviceId, now)) {
      send(ws, deliverText(id, p.from, p.env));
    }
  }

  private async ack(ws: WebSocket, deviceId: string, ids: unknown): Promise<void> {
    if (!Array.isArray(ids) || ids.length > PENDING_MAX_PER_DEVICE || !ids.every(isId)) {
      sendError(ws, "bad_request");
      return;
    }
    for (const id of ids as string[]) {
      const p = await this.ctx.storage.get<Pending>(`pending:${id}`);
      if (p?.to === deviceId) {
        await this.ctx.storage.delete(`pending:${id}`);
      }
    }
  }

  /** Expired envelopes and pairing rooms go; relay totals are kept for the day plus one day. */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const record = await this.ctx.storage.get<PairRecord>("room");
    if (record !== undefined && now >= record.expiresAt) {
      for (const ws of this.ctx.getWebSockets()) {
        sendError(ws, "expired");
        closeQuietly(ws, CLOSE.expired, "expired");
      }
      await this.ctx.storage.deleteAll();
      return;
    }
    for (const [key, value] of await this.ctx.storage.list<Pending>({ prefix: "pending:" })) {
      if (value.expiresAt <= now) {
        await this.ctx.storage.delete(`pending:${key.slice(8)}`);
      }
    }
    const keep = new Set([utcDay(now), utcDay(now - DAY_MS)]);
    for (const key of (await this.ctx.storage.list({ prefix: "relay:" })).keys()) {
      if (!keep.has(key.slice(6))) {
        await this.ctx.storage.delete(`relay:${key.slice(6)}`);
      }
    }
    await this.scheduleAlarm(now);
  }

  /** The alarm runs at the earliest of: an envelope's expiry, the pairing room's end, the next relay-day cleanup. */
  private async scheduleAlarm(now: number): Promise<void> {
    let next = Number.POSITIVE_INFINITY;
    for (const value of (await this.ctx.storage.list<Pending>({ prefix: "pending:" })).values()) {
      next = Math.min(next, value.expiresAt);
    }
    const record = await this.ctx.storage.get<PairRecord>("room");
    if (record !== undefined) {
      next = Math.min(next, record.expiresAt);
    }
    if ((await this.ctx.storage.list({ prefix: "relay:", limit: 1 })).size > 0) {
      next = Math.min(next, (Math.floor(now / DAY_MS) + 1) * DAY_MS + DAY_MS);
    }
    const current = await this.ctx.storage.getAlarm();
    if (next === Number.POSITIVE_INFINITY) {
      if (current !== null) {
        await this.ctx.storage.deleteAlarm();
      }
    } else if (current === null || current > next || current < now) {
      await this.ctx.storage.setAlarm(next);
    }
  }

  // Relay totals of the account, kept in the account room's object. -------------------------------------

  async relayUsage(date: string): Promise<RelayDay> {
    return (await this.ctx.storage.get<RelayDay>(`relay:${date}`)) ?? { seconds: 0, bytes: 0 };
  }

  async addRelay(date: string, seconds: number, bytes: number): Promise<RelayDay> {
    const day = await this.relayUsage(date);
    day.seconds += Math.max(0, seconds);
    day.bytes += Math.max(0, bytes);
    await this.ctx.storage.put(`relay:${date}`, day);
    await this.scheduleAlarm(Date.now());
    return day;
  }

  /**
   * A removed device leaves at once (`device_removed`): the others are told, its sockets close
   * with 4403 and its pending envelopes go. Called by the device-list routes.
   */
  async removeDevice(deviceId: string): Promise<void> {
    const text = JSON.stringify({ type: "device_removed", deviceId });
    for (const ws of this.ctx.getWebSockets()) {
      const member = ws.deserializeAttachment() as Attachment | null;
      if (member?.deviceId === deviceId) {
        closeQuietly(ws, CLOSE.notMember, "device_removed");
      } else {
        send(ws, text);
      }
    }
    for (const [key, value] of await this.ctx.storage.list<Pending>({ prefix: "pending:" })) {
      if (value.to === deviceId || value.from === deviceId) {
        await this.ctx.storage.delete(`pending:${key.slice(8)}`);
      }
    }
    await this.scheduleAlarm(Date.now());
  }

  /** The device list has a new head (`list_changed`): every member fetches `GET /v1/devices?from=`. */
  async listChanged(head: number): Promise<void> {
    const text = JSON.stringify({ type: "list_changed", head });
    for (const ws of this.ctx.getWebSockets()) {
      send(ws, text);
    }
  }

  /**
   * Start over (`reset_pending`): `resetAt` is when every device leaves the list, or null
   * once a listed device cancelled it; `by` then names that device so the others can say who did.
   */
  async resetPending(resetAt: number | null, by?: string): Promise<void> {
    const text = JSON.stringify(by === undefined ? { type: "reset_pending", resetAt } : { type: "reset_pending", resetAt, by });
    for (const ws of this.ctx.getWebSockets()) {
      send(ws, text);
    }
  }

  /**
   * The room's account was deleted, or the share it serves belonged to that account (step 2): every socket gets
   * `error account_deleted` and closes with 4410, and the room's storage (pending envelopes, relay totals) is
   * deleted.
   */
  async accountDeleted(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      sendError(ws, "account_deleted");
      closeQuietly(ws, CLOSE.expired, "account_deleted");
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /**
   * A member account of this share room was deleted: the others get `member_removed`, the account's
   * sockets close with 4410 and envelopes to or from its devices (`deviceIds`, connected or not) go.
   */
  async memberDeleted(shareId: string, accountId: string, deviceIds: string[]): Promise<void> {
    const text = JSON.stringify({ type: "member_removed", shareId, accountId });
    const gone = new Set(deviceIds);
    for (const ws of this.ctx.getWebSockets()) {
      const member = ws.deserializeAttachment() as Attachment | null;
      if (member?.accountId === accountId) {
        gone.add(member.deviceId);
        sendError(ws, "account_deleted");
        closeQuietly(ws, CLOSE.expired, "account_deleted");
      } else {
        send(ws, text);
      }
    }
    for (const [key, value] of await this.ctx.storage.list<Pending>({ prefix: "pending:" })) {
      if (gone.has(value.to) || gone.has(value.from)) {
        await this.ctx.storage.delete(`pending:${key.slice(8)}`);
      }
    }
    await this.scheduleAlarm(Date.now());
  }

  // Shares. ----------------------------------------------------------------------------------------

  /**
   * Once the share's expiry or a request's lapse time in the socket's record has passed, D1 is read again: a sender
   * whose share ended or expired closes with 4410, one that was removed or whose request lapsed with 4403, and one
   * that was extended or approved meanwhile continues with its record refreshed.
   */
  private async shareGate(ws: WebSocket, me: Attachment, now: number): Promise<boolean> {
    const share = me.share as NonNullable<Attachment["share"]>;
    if (now < share.expiresAt && (share.lapsesAt === undefined || now < share.lapsesAt)) {
      return true;
    }
    try {
      const fresh = await shareAccess(this.env.DB, roomOf(me).key, me.accountId, me.deviceId, now);
      me.share = shareMember(fresh);
      ws.serializeAttachment(me);
      return true;
    } catch (err) {
      const code = err instanceof ApiError ? err.code : "internal";
      sendError(ws, code);
      closeQuietly(ws, code === "not_member" ? CLOSE.notMember : CLOSE.expired, code);
      return false;
    }
  }

  /** The `join_request` messages kept for the sharing device, right after its `welcome`. */
  private async deliverJoinRequests(ws: WebSocket, ownerDeviceId: string, now: number): Promise<void> {
    for (const value of (await this.ctx.storage.list<Pending>({ prefix: "pending:jr:" })).values()) {
      if (value.kind === "join_request" && value.to === ownerDeviceId && value.expiresAt > now) {
        send(ws, value.env);
      }
    }
  }

  /**
   * Route 20: the latest join request of an account is kept until it lapses and sent to the sharing device at once
   * when it is connected, else right after its next `welcome`. `text` is the finished `join_request` message.
   */
  async joinRequest(request: { accountId: string; deviceId: string; ownerDeviceId: string; lapsesAt: number; text: string }): Promise<void> {
    const record: Pending = { to: request.ownerDeviceId, from: request.deviceId, env: request.text, expiresAt: request.lapsesAt, kind: "join_request" };
    await this.ctx.storage.put(`pending:jr:${request.accountId}`, record);
    await this.scheduleAlarm(Date.now());
    const owner = this.ctx.getWebSockets(request.ownerDeviceId).find((s) => s.readyState === WebSocket.OPEN);
    if (owner !== undefined) {
      send(owner, request.text);
    }
  }

  /**
   * A denied requester or a removed member (routes 21 deny and 23): `member_removed` goes to the sharing device only
   * (`notify` "owner") or to every socket ("all"); the account's own sockets close with 4403, and its kept join
   * request and envelopes to or from its device go.
   */
  async memberRemoved(removal: { shareId: string; accountId: string; deviceId: string; ownerDeviceId: string; notify: "owner" | "all" }): Promise<void> {
    const text = JSON.stringify({ type: "member_removed", shareId: removal.shareId, accountId: removal.accountId });
    const gone = new Set([removal.deviceId]);
    for (const ws of this.ctx.getWebSockets()) {
      const member = ws.deserializeAttachment() as Attachment | null;
      if (member?.accountId === removal.accountId) {
        gone.add(member.deviceId);
        closeQuietly(ws, CLOSE.notMember, "member_removed");
      } else if (removal.notify === "all" || member?.deviceId === removal.ownerDeviceId) {
        send(ws, text);
      }
    }
    await this.ctx.storage.delete(`pending:jr:${removal.accountId}`);
    for (const [key, value] of await this.ctx.storage.list<Pending>({ prefix: "pending:" })) {
      if (gone.has(value.to) || gone.has(value.from)) {
        await this.ctx.storage.delete(`pending:${key.slice(8)}`);
      }
    }
    await this.scheduleAlarm(Date.now());
  }

  /** The share ended or expired (routes 23, Cron): `share_ended` to every socket, which then close with 4410. */
  async shareEnded(shareId: string, ownerAccountId: string): Promise<void> {
    const text = JSON.stringify({ type: "share_ended", shareId, accountId: ownerAccountId });
    for (const ws of this.ctx.getWebSockets()) {
      send(ws, text);
      closeQuietly(ws, CLOSE.expired, "share_ended");
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // Sockets. -------------------------------------------------------------------------------------------------------

  private open(except?: WebSocket): Attachment[] {
    return this.ctx
      .getWebSockets()
      .filter((s) => s !== except && s.readyState === WebSocket.OPEN)
      .map((s) => s.deserializeAttachment() as Attachment);
  }

  private broadcastPresence(leaving?: WebSocket): void {
    const sockets = this.ctx.getWebSockets().filter((s) => s !== leaving && s.readyState === WebSocket.OPEN);
    const text = JSON.stringify({ type: "presence", online: sockets.map((s) => (s.deserializeAttachment() as Attachment).deviceId) });
    for (const s of sockets) {
      send(s, text);
    }
  }
}
