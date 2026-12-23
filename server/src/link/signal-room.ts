// SignalRoom: one class for account, share and pairing rooms. WebSocket Hibernation
// API with `ping`/`pong` answered without waking, so idle rooms cost nothing. Envelopes pass through byte for byte; the
// room reads only the header fields it routes by and never `enc`, `ct` or `sig`. Storage: undelivered
// envelopes `pending:<id>` for at most 10 minutes, the pairing record `room`, and in account rooms the day's relay
// totals `relay:<YYYY-MM-DD>`. No connection log, and nothing else survives in memory: every per-socket value lives
// in the socket's hibernation attachment.
import { DurableObject } from "cloudflare:workers";
import { utcDay } from "../day";
import type { Env, LinkEnv } from "../env";
import { ApiError, type ErrorCode, ERRORS, errorResponse } from "../http/errors";
import { isId, newId } from "../http/ids";
import { limitKeptEnvelopes } from "../limits/limits";
import { logEvent } from "../log/redact";
import { rawMember } from "./json-span";
import {
  CLOSE,
  PAIR_ROOM_TTL_MS,
  PENDING_MAX_PER_DEVICE,
  PENDING_SWEEP_MS,
  PENDING_TTL_MS,
  RELAY_MAX_OPEN_PER_PAIR,
  RELAY_RELEASE_GRACE_MS,
  RELAY_RELEASE_TRIES,
  ROOM_MAX_SOCKETS,
  SIGNAL_MAX_FRAME_BYTES,
  SIGNAL_ANSWER_KEYS,
  SIGNAL_ANSWERS_PER_PEER,
  SIGNAL_ATTEMPTS_FLUSH_MS,
  SIGNAL_RATE_LIMIT,
  SIGNAL_RATE_WINDOW_MS,
  WS_MESSAGES_PER_REQUEST,
} from "./limits";
import { loadPeerKey } from "./peer-key";
import { isRecipient, type Member, type RoomName, shareAccess, shareMember } from "./rooms";
import { rowsGuard, RowsTally } from "./rows";
import { addUsage } from "./usage";
import { wakeDevice } from "./wake";

const DAY_MS = 86_400_000;

/** Envelope kinds. */
const KINDS = new Set(["offer", "answer", "candidates", "relay", "bye", "noise", "attention", "share_hello"]);

/**
 * The key of a recipient in [Attachment.answers]: its full device ID. A client chooses its own
 * device ID, so a shorter key would let a crafted ID share another recipient's count and spend it. 24 keys of a 26-character ID
 * stay about 0.8 KB, far under the attachment's size limit.
 */
function answerKey(to: string): string {
  return to;
}

interface Attachment extends Member {
  windowStart: number;
  count: number;
  /** When the socket joined: a full share room makes room for its sharing device by the oldest requester. */
  joinedAt?: number;
  /** `answer` envelopes this socket sent that the global budget has not been told of yet. */
  answered?: number;
  /**
   * This window's `answer` envelopes per recipient (at most [SIGNAL_ANSWERS_PER_PEER] a minute), keyed by
   * [answerKey], at most [SIGNAL_ANSWER_KEYS] keys, so the attachment stays far under its size limit.
   */
  answers?: Record<string, number>;
}

/**
 * `pending:<id>`: an envelope for an absent device, as the sender wrote it. The latest `join_request` per account
 * (it carries the joiner's Google name and email) is never written to storage: it lives in the object's memory
 * (`joinRequests`) until the request lapses (`POST /v1/shares/:id/join`), and a request lost on eviction lapses, so the
 * joiner asks again. `from` is the requesting device.
 */
interface Pending {
  to: string;
  from: string;
  env: string;
  expiresAt: number;
  /** `attention` for a kept attention pointer, which a newer one of the same sender replaces. */
  kind?: "attention";
}

/** `room` of a pairing room: the creating account, the expiry and the (at most two) devices that joined. */
interface PairRecord {
  accountId: string;
  expiresAt: number;
  devices: string[];
}

/** `relay:<YYYY-MM-DD>` of an account room, as the export and `POST /v1/relay` show it. */
export interface RelayDay {
  seconds: number;
  bytes: number;
}

/** The stored day: also the relay frames of every session the account paid for. */
export interface RelayDayFrames extends RelayDay {
  frames: number;
}

/**
 * `relay:open`: in an account room the relay sessions the account pays for that are open,
 * in a share room its handshake relays; ticket ID to the time the entry lapses unless the session reports again (it
 * reports each minute and gives the place back at its end) and the session's device pair. Old entries are a bare time.
 */
const RELAY_OPEN_KEY = "relay:open";
interface OpenRelay {
  until: number;
  pair?: string;
  /** When the place was taken: a pair's oldest place is the one a new ticket replaces. */
  at?: number;
  /** Renewed by a report, so its session paired; a place without it may be one nobody joined. */
  paired?: boolean;
}
type OpenRelays = Record<string, OpenRelay>;

/** What [SignalRoom.claimRelay] answers: the day so far and whether the new session got a place. */
export interface RelayClaim {
  day: RelayDayFrames;
  outcome: "granted" | "cap" | "busy";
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
  /** Rows this room writes, summed in the isolate and handed to the global budget. */
  private readonly rows = new RowsTally(this.ctx, this.env as unknown as LinkEnv);
  /** Kept envelopes per target device whose day count is being asked, memory only. */
  private keeping = new Map<string, number>();
  /** Memory only, never storage: the joiner's name and email stay out of Durable Object storage. */
  private readonly joinRequests = new Map<string, Pending>();

  /**
   * When the room last told the global budget of its `answer` envelopes. Memory only: a woken object
   * starts from now, so it waits a minute before its first call.
   */
  private attemptsSentAt = Date.now();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /**
   * One `answer` envelope of `ws`: counted in the socket's attachment, no storage and no call; at most
   * once a minute the room hands the sum of its sockets to the global budget in one call. Answers that call, if any.
   */
  private noteAnswer(ws: WebSocket, now: number): Promise<void> | undefined {
    const me = ws.deserializeAttachment() as Attachment;
    me.answered = (me.answered ?? 0) + 1;
    ws.serializeAttachment(me);
    if (now - this.attemptsSentAt < SIGNAL_ATTEMPTS_FLUSH_MS) {
      return undefined;
    }
    return this.sendAttempts(now);
  }

  /** Takes every socket's `answered` count (and `extra`) and adds the sum to the global budget in one call. */
  private async sendAttempts(now: number, extra = 0): Promise<void> {
    this.attemptsSentAt = now;
    let total = extra;
    for (const s of this.ctx.getWebSockets()) {
      const a = s.deserializeAttachment() as Attachment | null;
      if (a !== null && (a.answered ?? 0) > 0) {
        total += a.answered ?? 0;
        s.serializeAttachment({ ...a, answered: 0 });
      }
    }
    if (total === 0) {
      return;
    }
    try {
      const budget = (this.env as unknown as LinkEnv).GLOBAL_BUDGET;
      await budget.get(budget.idFromName("day")).addAttempts(total, now);
    } catch {
      // A statistic: a failed call loses these counts, never a limit.
      logEvent("attempts_report_failed");
    }
  }

  /**
   * A closing socket's untold answers: moved to another open socket of the room, or, when it was the last,
   * handed to the global budget at once.
   */
  private async keepAnswers(ws: WebSocket): Promise<void> {
    const me = ws.deserializeAttachment() as Attachment | null;
    const count = me?.answered ?? 0;
    if (me === null || count === 0) {
      return;
    }
    ws.serializeAttachment({ ...me, answered: 0 });
    const heir = this.ctx.getWebSockets().find((s) => s !== ws && s.readyState === WebSocket.OPEN && s.deserializeAttachment() !== null);
    if (heir !== undefined) {
      const a = heir.deserializeAttachment() as Attachment;
      heir.serializeAttachment({ ...a, answered: (a.answered ?? 0) + count });
      return;
    }
    await this.sendAttempts(Date.now(), count);
  }

  /** The upgrade the Worker forwards with the verified member record. */
  override async fetch(request: Request): Promise<Response> {
    this.rows.request();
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
    // Silent sockets whose token expired, or whose join request lapsed, leave before the cap counts.
    await this.closeStale(now, member.deviceId);
    let others = this.open().filter((s) => s.deviceId !== member.deviceId);
    if (others.length >= ROOM_MAX_SOCKETS[member.kind] && (member.share?.role === "owner" || member.share?.role === "member")) {
      // The sharing device and an approved member are never refused by requesters: the requester that joined first
      // makes room.
      const requester = this.ctx
        .getWebSockets()
        .filter((ws) => ws.readyState === WebSocket.OPEN && (ws.deserializeAttachment() as Attachment).share?.role === "requester")
        .sort((a, b) => ((a.deserializeAttachment() as Attachment).joinedAt ?? 0) - ((b.deserializeAttachment() as Attachment).joinedAt ?? 0))[0];
      if (requester !== undefined) {
        sendError(requester, "not_member");
        closeQuietly(requester, CLOSE.notMember, "room_full");
        others = this.open(requester).filter((s) => s.deviceId !== member.deviceId);
      }
    }
    if (others.length >= ROOM_MAX_SOCKETS[member.kind]) {
      throw new ApiError("not_member");
    }
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [member.deviceId]);
    const attachment: Attachment = { ...member, windowStart: now, count: 0, joinedAt: now };
    server.serializeAttachment(attachment);
    const pending = (await this.pendingFor(member.deviceId, now)).size;
    send(
      server,
      JSON.stringify({ type: "welcome", room: member.room, you: member.deviceId, members: others.map((m) => m.deviceId), pending }),
    );
    this.broadcastPresence();
    if (member.share?.lapsesAt !== undefined) {
      await this.scheduleAlarm(now);
    }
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
      this.rows.add(1);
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
      this.rows.add(1);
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
    // A request into the object; an incoming WebSocket message bills 1/20.
    this.rows.request(1 / WS_MESSAGES_PER_REQUEST);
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
      me.answers = {};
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
    await this.keepAnswers(ws);
    await this.left(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    closeQuietly(ws, CLOSE.normal, "error");
    await this.keepAnswers(ws);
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
      this.rows.add(1);
      this.rows.add((await this.ctx.storage.list()).size);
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
    if (env.kind === "answer") {
      // At most 48 `answer` envelopes a minute to one recipient (the 32 offers a waking
      // device fetches at once plus upgrades), then `rate_limited`, as for a full pending queue. Counted only once the
      // envelope is accepted, for at most [SIGNAL_ANSWER_KEYS] recipients a socket and minute.
      const answers = (ws.deserializeAttachment() as Attachment).answers ?? {};
      const seen = answers[answerKey(to)];
      if ((seen ?? 0) >= SIGNAL_ANSWERS_PER_PEER || (seen === undefined && Object.keys(answers).length >= SIGNAL_ANSWER_KEYS)) {
        sendError(ws, "rate_limited");
        return;
      }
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
    } else if (!(await this.keep(ws, me, to, id, raw, msg.wake === true, now, env.kind))) {
      return;
    }
    if (env.kind === "answer") {
      const fresh = ws.deserializeAttachment() as Attachment;
      const answers = fresh.answers ?? {};
      const key = answerKey(to);
      ws.serializeAttachment({ ...fresh, answers: { ...answers, [key]: (answers[key] ?? 0) + 1 } });
      // Counted in the socket's attachment; the global budget hears the room's sum at most
      // once a minute, and D1 once an hour from the Cron.
      const told = this.noteAnswer(ws, now);
      if (told !== undefined) {
        this.ctx.waitUntil(told);
      }
    }
  }

  private async keep(
    ws: WebSocket,
    me: Attachment,
    to: string,
    id: string,
    raw: string,
    wake: boolean,
    now: number,
    kind: string,
  ): Promise<boolean> {
    const room = roomOf(me);
    if (room.kind === "pair") {
      sendError(ws, "not_found");
      return false;
    }
    if ((await isRecipient(this.env.DB, room, to, now)) === null) {
      sendError(ws, "not_member");
      return false;
    }
    // One live `attention` per sender and device. The session it names is inside the ciphertext, which
    // the room cannot read; the shipped receiver ignores it anyway and fetches every waiting event of the sender
    // (`LinkSessions.onPointer` calls `fetchFrom(p.from, null)`), so a newer pointer replaces the live one in place.
    const replaceable = (live: Map<string, Pending>): string | undefined =>
      kind === "attention" ? [...live].find(([, p]) => p.from === me.deviceId && p.kind === "attention")?.[0] : undefined;
    const live = await this.pendingFor(to, now);
    if (replaceable(live) === undefined && live.size + (this.keeping.get(to) ?? 0) >= PENDING_MAX_PER_DEVICE) {
      sendError(ws, "rate_limited");
      return false;
    }
    // Past 80 % of the service's rows written today no envelope is kept and no wake asked, until 00:00
    // UTC. Live forwarding above writes nothing and goes on.
    if (!(await rowsGuard(this.env as unknown as LinkEnv, now)).keep) {
      // `server_busy`, apart from the per-minute limits' and the full queue's `rate_limited`.
      sendError(ws, "server_busy");
      return false;
    }
    // The paying account's day of kept envelopes, counted only for an envelope the queue
    // takes: its own account room's day, or for a share room the share's and the sharer's shares' days, never the
    // sharer's own account room's (rows written).
    const shareId = room.kind === "share" ? room.key : undefined;
    const payer = room.kind === "account" ? room.key : me.share?.ownerAccountId;
    if (payer !== undefined) {
      // The places of envelopes whose count is on its way are held, so sends meanwhile never count past the queue.
      this.keeping.set(to, (this.keeping.get(to) ?? 0) + 1);
      try {
        await limitKeptEnvelopes(this.env, payer, shareId);
      } catch (err) {
        // A kept-envelope day bucket answers `server_busy`, as the service-wide guard does.
        sendError(ws, err instanceof ApiError ? (err.code === "rate_limited" ? "server_busy" : err.code) : "internal");
        return false;
      } finally {
        const left = (this.keeping.get(to) ?? 1) - 1;
        if (left > 0) {
          this.keeping.set(to, left);
        } else {
          this.keeping.delete(to);
        }
      }
      // The count waited on another object: a device that connected meanwhile gets the envelope at once.
      const arrived = this.ctx.getWebSockets(to).find((s) => s !== ws && s.readyState === WebSocket.OPEN);
      if (arrived !== undefined) {
        send(arrived, deliverText(id, me.deviceId, raw));
        return true;
      }
    }
    // Read again after the count: the pointer to replace may have been fetched, and a queue may have filled meanwhile.
    const fresh = await this.pendingFor(to, now);
    const replaced = replaceable(fresh);
    if (replaced === undefined && fresh.size >= PENDING_MAX_PER_DEVICE) {
      sendError(ws, "rate_limited");
      return false;
    }
    const pending: Pending = { to, from: me.deviceId, env: raw, expiresAt: now + PENDING_TTL_MS, ...(kind === "attention" ? { kind } : {}) };
    await this.ctx.storage.put(`pending:${replaced ?? id}`, pending);
    this.rows.add(1);
    await this.scheduleAlarm(now);
    if (wake) {
      try {
        // A target without a push token is told to the waker, which says that phone can't be
        // woken; the envelope stays kept for its 10 minutes in case the device comes back by itself.
        if ((await wakeDevice(this.env, to, newId(), now, shareId)) === "no_token") {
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
      if (value.to === deviceId && value.expiresAt > now) {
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
        this.rows.add(1);
      }
    }
  }

  /** Expired envelopes and pairing rooms go; relay totals are kept for the day plus one day. */
  override async alarm(): Promise<void> {
    this.rows.request();
    // The fired alarm is a row written.
    this.rows.add(1);
    const now = Date.now();
    const record = await this.ctx.storage.get<PairRecord>("room");
    if (record !== undefined && now >= record.expiresAt) {
      for (const ws of this.ctx.getWebSockets()) {
        sendError(ws, "expired");
        closeQuietly(ws, CLOSE.expired, "expired");
      }
      this.rows.add((await this.ctx.storage.list()).size);
      await this.ctx.storage.deleteAll();
      return;
    }
    for (const [key, value] of await this.ctx.storage.list<Pending>({ prefix: "pending:" })) {
      if (value.expiresAt <= now) {
        await this.ctx.storage.delete(`pending:${key.slice(8)}`);
        this.rows.add(1);
      }
    }
    await this.closeStale(now);
    const keep = new Set([utcDay(now), utcDay(now - DAY_MS)]);
    for (const key of (await this.ctx.storage.list({ prefix: "relay:" })).keys()) {
      if (key === RELAY_OPEN_KEY) {
        await this.openRelays(now);
      } else if (!keep.has(key.slice(6))) {
        await this.ctx.storage.delete(`relay:${key.slice(6)}`);
        this.rows.add(1);
      }
    }
    await this.scheduleAlarm(now);
  }

  /** The alarm runs at the earliest of: an envelope's expiry, the pairing room's end, the next relay-day cleanup. */
  private async scheduleAlarm(now: number): Promise<void> {
    let next = Number.POSITIVE_INFINITY;
    for (const value of (await this.ctx.storage.list<Pending>({ prefix: "pending:" })).values()) {
      next = Math.min(next, Math.ceil(value.expiresAt / PENDING_SWEEP_MS) * PENDING_SWEEP_MS);
    }
    const record = await this.ctx.storage.get<PairRecord>("room");
    if (record !== undefined) {
      next = Math.min(next, record.expiresAt);
    }
    // A requester's socket closes when its request lapses, also when it never sends again.
    for (const ws of this.ctx.getWebSockets()) {
      const lapsesAt = (ws.deserializeAttachment() as Attachment | null)?.share?.lapsesAt;
      if (ws.readyState === WebSocket.OPEN && lapsesAt !== undefined) {
        next = Math.min(next, Math.max(lapsesAt, now + 1));
      }
    }
    if ((await this.ctx.storage.list({ prefix: "relay:", limit: 1 })).size > 0) {
      next = Math.min(next, (Math.floor(now / DAY_MS) + 1) * DAY_MS + DAY_MS);
    }
    const current = await this.ctx.storage.getAlarm();
    if (next === Number.POSITIVE_INFINITY) {
      if (current !== null) {
        await this.ctx.storage.deleteAlarm();
        this.rows.add(1);
      }
    } else if (current === null || current > next || current < now) {
      await this.ctx.storage.setAlarm(next);
      this.rows.add(1);
    }
  }

  // Relay totals of the account, kept in the account room's object. -------------------------------------

  /** The day's seconds and bytes (the export and `POST /v1/relay` show these two only). */
  async relayUsage(date: string): Promise<RelayDay> {
    this.rows.request();
    const day = await this.relayDay(date);
    return { seconds: day.seconds, bytes: day.bytes };
  }

  private async relayDay(date: string): Promise<RelayDayFrames> {
    const day = await this.ctx.storage.get<Partial<RelayDayFrames>>(`relay:${date}`);
    return { seconds: day?.seconds ?? 0, bytes: day?.bytes ?? 0, frames: day?.frames ?? 0 };
  }

  /** The open sessions whose entry has not lapsed; lapsed ones are dropped from storage. */
  private async openRelays(now: number): Promise<OpenRelays> {
    const stored = (await this.ctx.storage.get<Record<string, OpenRelay | number>>("relay:open")) ?? {};
    const live: OpenRelays = {};
    for (const [ticket, value] of Object.entries(stored)) {
      const entry = typeof value === "number" ? { until: value } : value;
      if (entry.until > now) {
        live[ticket] = entry;
      }
    }
    if (Object.keys(live).length !== Object.keys(stored).length) {
      await this.saveOpen(live);
    }
    return live;
  }

  private async saveOpen(live: OpenRelays): Promise<void> {
    if (Object.keys(live).length === 0) {
      await this.ctx.storage.delete("relay:open");
      this.rows.add(1);
    } else {
      await this.ctx.storage.put("relay:open", live);
      this.rows.add(1);
    }
  }

  /**
   * Adds a session's use since its last report to the account's day, and with `open` keeps its place until `until`,
   * or gives it back when `until` is 0 (its end). A place another session of the same device pair took meanwhile is
   * not taken back: `held` is false then, and the session closes.
   */
  async addRelay(
    date: string,
    seconds: number,
    bytes: number,
    frames = 0,
    open?: { ticket: string; until: number },
  ): Promise<RelayDayFrames & { held: boolean }> {
    this.rows.request();
    const day = await this.relayDay(date);
    day.seconds += Math.max(0, seconds);
    day.bytes += Math.max(0, bytes);
    day.frames += Math.max(0, frames);
    await this.ctx.storage.put(`relay:${date}`, day);
    this.rows.add(1);
    const held = open === undefined ? true : await this.holdRelayNow(open.ticket, open.until);
    await this.scheduleAlarm(Date.now());
    return { ...day, held };
  }

  /**
   * `POST /v1/relay`: the day so far, and a place for a new session unless the account's day is used up
   * (`cap`: seconds, bytes or frames at `limit`) or `maxOpen` sessions it pays for are open (`busy`). One call, so two
   * tickets at once never both take the last place.
   */
  async claimRelay(date: string, ticket: string, until: number, limit: RelayDayFrames, maxOpen: number, pair?: string): Promise<RelayClaim> {
    this.rows.request();
    const day = await this.relayDay(date);
    if (day.seconds >= limit.seconds || day.bytes >= limit.bytes || day.frames >= limit.frames) {
      return { day, outcome: "cap" };
    }
    return { day, outcome: await this.claimPlaceNow(ticket, until, maxOpen, pair) };
  }

  /**
   * A place among at most `maxOpen` open relays of this room: the payer's sessions in an account room, the
   * share's handshake relays in a share room. When the places are full, a place whose session never
   * paired is taken first: such a session gives it up ([RelaySession.release]), a paired one is marked and kept, at
   * most [RELAY_RELEASE_TRIES] asked per ticket, never one younger than [RELAY_RELEASE_GRACE_MS]. Else a
   * ticket of a pair that holds a place takes the pair's oldest, and that session is closed at once (`1001 replaced`:
   * both shipped clients treat it as a dropped connection), so the places bound the sessions alive; one pair
   * may hold all [RELAY_MAX_OPEN_PER_PAIR] (the shipped clients open one relay per connection: a terminal and several
   * `tarra-code send` jobs). Otherwise `busy`. The `release` calls to other objects come first; the places
   * are then read again and decided and saved with only storage awaits in between, so the input gate keeps that part
   * atomic and a claim, report or close that ran during the calls is never overwritten.
   */
  /** The call from outside, counted as a request; the object's own calls use [claimPlaceNow]. */
  async claimPlace(ticket: string, until: number, maxOpen: number, pair?: string): Promise<"granted" | "busy"> {
    this.rows.request();
    return this.claimPlaceNow(ticket, until, maxOpen, pair);
  }

  private async claimPlaceNow(ticket: string, until: number, maxOpen: number, pair?: string): Promise<"granted" | "busy"> {
    const sessions = (this.env as unknown as LinkEnv).RELAY_SESSION;
    const full = (live: OpenRelays): boolean =>
      Object.keys(live).length >= maxOpen || (pair !== undefined && Object.values(live).filter((e) => e.pair === pair).length >= RELAY_MAX_OPEN_PER_PAIR);
    const asked = new Set<string>();
    let live: OpenRelays = {};
    let now = 0;
    let freed: string | undefined;
    let marks: string[] = [];
    // At most two rounds; the second only when the place this claim freed was already taken off by another
    // claim that freed the same dead session, so a second dead place is still found before `busy`. Both rounds together
    // ask at most [RELAY_RELEASE_TRIES] sessions, so a ticket's Durable Object requests stay as counts them.
    for (let round = 0; round < 2; round++) {
      const snap = Date.now();
      const before = await this.openRelays(snap);
      freed = undefined;
      marks = [];
      if (full(before)) {
        const unrenewed = Object.keys(before)
          .filter((id) => !asked.has(id) && before[id]?.paired !== true && snap - (before[id]?.at ?? 0) >= RELAY_RELEASE_GRACE_MS)
          .sort((x, y) => (before[x]?.at ?? 0) - (before[y]?.at ?? 0))
          .slice(0, RELAY_RELEASE_TRIES - asked.size);
        for (const id of unrenewed) {
          asked.add(id);
          let given = false;
          try {
            given = await sessions.get(sessions.idFromName(id)).release();
          } catch {
            logEvent("relay_release_failed");
          }
          if (given) {
            freed = id;
            break;
          }
          marks.push(id);
        }
      }
      // From here only storage awaits until the save.
      now = Date.now();
      live = await this.openRelays(now);
      for (const id of marks) {
        if (live[id] !== undefined) {
          live[id] = { ...(live[id] as OpenRelay), paired: true };
        }
      }
      const freedGone = freed !== undefined && live[freed] === undefined;
      if (freed !== undefined) {
        delete live[freed];
      }
      if (!(freedGone && full(live)) || round === 1) {
        break;
      }
      if (marks.length > 0) {
        await this.saveOpen(live);
      }
    }
    const replaced: string[] = [];
    if (full(live) && pair !== undefined) {
      const mine = Object.keys(live)
        .filter((id) => live[id]?.pair === pair)
        .sort((x, y) => (live[x]?.at ?? 0) - (live[y]?.at ?? 0));
      if (mine.length > 0) {
        replaced.push(mine[0] as string);
        delete live[mine[0] as string];
      }
    }
    if (full(live)) {
      if (marks.length > 0 || freed !== undefined) {
        await this.saveOpen(live);
      }
      return "busy";
    }
    live[ticket] = pair === undefined ? { until, at: now } : { until, pair, at: now };
    await this.saveOpen(live);
    await this.scheduleAlarm(now);
    for (const id of replaced) {
      try {
        await sessions.get(sessions.idFromName(id)).replaced();
      } catch {
        // The replaced session also closes at its next report, which finds its place gone.
        logEvent("relay_replace_failed");
      }
    }
    return "granted";
  }

  /**
   * Keeps a session's place until `until`, or gives it back when `until` is 0. Only a place the session still holds is
   * renewed (one replaced by the same pair or lapsed stays gone); `add` takes one without a count, for a handshake
   * relay whose request was approved and that moves to its payer's places. Answers whether the session
   * still holds a place (true for a give-back), so a session whose place was taken closes.
   */
  /** The call from outside, counted as a request; the object's own calls use [holdRelayNow]. */
  async holdRelay(ticket: string, until: number, opts: { add?: boolean; pair?: string } = {}): Promise<boolean> {
    this.rows.request();
    return this.holdRelayNow(ticket, until, opts);
  }

  private async holdRelayNow(ticket: string, until: number, opts: { add?: boolean; pair?: string } = {}): Promise<boolean> {
    const now = Date.now();
    const live = await this.openRelays(now);
    if (until <= now) {
      if (!(ticket in live)) {
        return true;
      }
      delete live[ticket];
    } else if (ticket in live) {
      live[ticket] = { ...live[ticket], until, paired: true };
    } else if (opts.add === true) {
      live[ticket] = opts.pair === undefined ? { until, at: now, paired: true } : { until, pair: opts.pair, at: now, paired: true };
    } else {
      return false;
    }
    await this.saveOpen(live);
    await this.scheduleAlarm(now);
    return true;
  }

  /** A session ended, or its ticket was never used: its place is free at once. */
  async relayClosed(ticket: string): Promise<void> {
    this.rows.request();
    await this.holdRelayNow(ticket, 0);
  }

  /**
   * A removed device leaves at once (`device_removed`): the others are told, its sockets close
   * with 4403 and its pending envelopes go. Called by the device-list routes.
   */
  async removeDevice(deviceId: string): Promise<void> {
    this.rows.request();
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
        this.rows.add(1);
      }
    }
    await this.scheduleAlarm(Date.now());
  }

  /** The device list has a new head (`list_changed`): every member fetches `GET /v1/devices?from=`. */
  async listChanged(head: number): Promise<void> {
    this.rows.request();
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
    this.rows.request();
    const text = JSON.stringify(by === undefined ? { type: "reset_pending", resetAt } : { type: "reset_pending", resetAt, by });
    for (const ws of this.ctx.getWebSockets()) {
      send(ws, text);
    }
  }

  /**
   * The room's account was deleted, or the share it serves belonged to that account (`DELETE /v1/account` step 2): every
   * socket gets `error account_deleted` and closes with 4410, and the room's storage (pending envelopes, relay totals) is
   * deleted.
   */
  async accountDeleted(): Promise<void> {
    this.rows.request();
    for (const ws of this.ctx.getWebSockets()) {
      sendError(ws, "account_deleted");
      closeQuietly(ws, CLOSE.expired, "account_deleted");
    }
    this.joinRequests.clear();
    await this.ctx.storage.deleteAlarm();
    this.rows.add(1);
    this.rows.add((await this.ctx.storage.list()).size);
    await this.ctx.storage.deleteAll();
  }

  /**
   * A member account of this share room was deleted: the others get `member_removed`, the account's
   * sockets close with 4410 and envelopes to or from its devices (`deviceIds`, connected or not) go.
   */
  async memberDeleted(shareId: string, accountId: string, deviceIds: string[]): Promise<void> {
    this.rows.request();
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
        this.rows.add(1);
      }
    }
    this.joinRequests.delete(accountId);
    await this.scheduleAlarm(Date.now());
  }

  // Shares. ----------------------------------------------------------------------------------------

  /**
   * In a share room, closes every socket whose device token expired (4401) and every requester
   * socket whose request lapsed by its record and by D1 (4403); a requester approved meanwhile stays with its record
   * refreshed, as [shareGate] does. `except` (the joining device) is left alone.
   */
  private async closeStale(now: number, except?: string): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      const me = ws.deserializeAttachment() as Attachment | null;
      if (me === null || me.deviceId === except || ws.readyState !== WebSocket.OPEN) {
        continue;
      }
      if (now >= me.exp && me.kind === "share") {
        // Share rooms only: an idle account-room socket (a computer waiting for its phone) stays until it
        // sends, as before, so a join never shows it absent; it is refused 4401 at its next frame.
        closeQuietly(ws, CLOSE.tokenExpired, "token_expired");
      } else if (me.share?.role === "requester" && me.share.lapsesAt !== undefined && now >= me.share.lapsesAt) {
        await this.shareGate(ws, me, now);
      }
    }
  }

  /**
   * `POST /v1/shares/:id/join`: the account asked again from another device, so the earlier device's sockets close
   * (4403) and the envelopes to or from it go; the sharing device is not told, the new request follows at once.
   */
  async deviceReplaced(deviceId: string): Promise<void> {
    this.rows.request();
    for (const ws of this.ctx.getWebSockets(deviceId)) {
      sendError(ws, "not_member");
      closeQuietly(ws, CLOSE.notMember, "replaced");
    }
    for (const [key, value] of await this.ctx.storage.list<Pending>({ prefix: "pending:" })) {
      if (value.to === deviceId || value.from === deviceId) {
        await this.ctx.storage.delete(`pending:${key.slice(8)}`);
        this.rows.add(1);
      }
    }
    await this.scheduleAlarm(Date.now());
  }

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
    for (const [accountId, value] of this.joinRequests) {
      if (value.expiresAt <= now) {
        this.joinRequests.delete(accountId);
      } else if (value.to === ownerDeviceId) {
        send(ws, value.env);
      }
    }
  }

  /**
   * `POST /v1/shares/:id/join`: the latest join request of an account is kept in memory only until it lapses and sent to the sharing device at once
   * when it is connected, else right after its next `welcome`. `text` is the finished `join_request` message.
   */
  async joinRequest(request: { accountId: string; deviceId: string; ownerDeviceId: string; lapsesAt: number; text: string }): Promise<void> {
    this.rows.request();
    this.joinRequests.set(request.accountId, { to: request.ownerDeviceId, from: request.deviceId, env: request.text, expiresAt: request.lapsesAt });
    const owner = this.ctx.getWebSockets(request.ownerDeviceId).find((s) => s.readyState === WebSocket.OPEN);
    if (owner !== undefined) {
      send(owner, request.text);
    }
  }

  /**
   * A denied requester or a removed member (`POST /v1/shares/:id/approve` deny and 23): `member_removed` goes to the sharing device only
   * (`notify` "owner") or to every socket ("all"); the account's own sockets close with 4403, and its kept join
   * request and envelopes to or from its device go.
   */
  async memberRemoved(removal: { shareId: string; accountId: string; deviceId: string; ownerDeviceId: string; notify: "owner" | "all" }): Promise<void> {
    this.rows.request();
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
    this.joinRequests.delete(removal.accountId);
    for (const [key, value] of await this.ctx.storage.list<Pending>({ prefix: "pending:" })) {
      if (gone.has(value.to) || gone.has(value.from)) {
        await this.ctx.storage.delete(`pending:${key.slice(8)}`);
        this.rows.add(1);
      }
    }
    await this.scheduleAlarm(Date.now());
  }

  /** The share ended or expired (`POST /v1/shares/:id/revoke`, Cron): `share_ended` to every socket, which then close with 4410. */
  async shareEnded(shareId: string, ownerAccountId: string): Promise<void> {
    this.rows.request();
    const text = JSON.stringify({ type: "share_ended", shareId, accountId: ownerAccountId });
    for (const ws of this.ctx.getWebSockets()) {
      send(ws, text);
      closeQuietly(ws, CLOSE.expired, "share_ended");
    }
    this.joinRequests.clear();
    await this.ctx.storage.deleteAlarm();
    this.rows.add(1);
    this.rows.add((await this.ctx.storage.list()).size);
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
