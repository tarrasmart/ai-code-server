// RelaySession: one object per ticket, exactly two sockets (the creator and the named
// peer), binary frames of at most 65,535 bytes forwarded unchanged and in order. It stores nothing: the ticket lives in
// memory until the first socket joins and then in the sockets' hibernation attachments, beside the byte, frame and
// time counters. Every minute (and at close) it adds its use to the paying account's day in the account room and to
// the global budget, re-checks that both devices may still use it, and closes at a cap.
import { DurableObject } from "cloudflare:workers";
import { utcDay } from "../day";
import type { LinkEnv } from "../env";
import { ApiError, errorResponse } from "../http/errors";
import { newId } from "../http/ids";
import { logEvent } from "../log/redact";
import { CLOSE, RELAY_HANDSHAKE_BYTES, RELAY_HANDSHAKE_MS, RELAY_IDLE_MS, RELAY_MAX_FRAME_BYTES, RELAY_SESSION_MAX_FRAMES, RELAY_TICK_MS, RELAY_TICKET_TTL_MS } from "./limits";
import { isRecipient, type RoomName } from "./rooms";
import { addUsage } from "./usage";

export interface Party {
  accountId: string;
  deviceId: string;
}

/** What `POST /v1/relay` decided. */
export interface Ticket {
  room: RoomName;
  /** The account whose plan and daily allowance pay: the creator's, but the sharing account in a share room. */
  payer: string;
  creator: Party;
  peer: Party;
  /** Both sockets join before this, Unix ms. */
  expiresAt: number;
  /** The payer's daily allowance (half on a trial account). */
  limitSeconds: number;
  limitBytes: number;
  /**
   * The peer was a share requester not yet approved when the ticket was issued: the session carries the join handshake
   * only, closes [RELAY_HANDSHAKE_MS] after the second join unless the request is approved by then, and adds nothing
   * to the payer's day.
   */
  handshake?: boolean;
  /** What was left of it when the ticket was issued (`todayLeft`). */
  leftSeconds: number;
  leftBytes: number;
}

/** Session-wide values, copied into both sockets' attachments so they survive hibernation. */
interface Session {
  ticket: Ticket;
  /** When the second side joined: nothing is counted or billed before both sides are in (RR-8). */
  openedAt: number;
  /** True once both sides joined; a session that never gets there reports nothing. */
  paired: boolean;
  /** True while the peer is a share requester not yet approved: unbilled, closed at `deadline`. */
  handshake: boolean;
  /** Use already added to the account room and the global budget. */
  reportedAt: number;
  reportedBytes: number;
  reportedFrames: number;
  /** Bytes the payer may still relay past `reportedBytes`, and the time the allowance runs out (Unix ms). */
  budgetBytes: number;
  deadline: number;
}

interface Side {
  device: string;
  bytes: number;
  frames: number;
  lastFrameAt: number;
}

interface Attachment {
  side: Side;
  session: Session;
}

export const RELAY_MEMBER_HEADER = "X-Relay-Member";
export const RELAY_PLAN_HEADER = "X-Relay-Plan";

function closeQuietly(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

export class RelaySession extends DurableObject<LinkEnv> {
  /** The ticket before anyone joined; afterwards the attachments hold it. */
  private ticket: Ticket | undefined;
  private finished = false;

  constructor(ctx: DurableObjectState, env: LinkEnv) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** Called by `POST /v1/relay` right after the checks. */
  async init(ticket: Ticket): Promise<void> {
    this.ticket = ticket;
    await this.ctx.storage.setAlarm(ticket.expiresAt);
  }

  override async fetch(request: Request): Promise<Response> {
    const requestId = request.headers.get("X-Request-Id") ?? newId();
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
    const header = request.headers.get(RELAY_MEMBER_HEADER);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket" || header === null) {
      throw new ApiError("bad_request");
    }
    const party = JSON.parse(header) as Party;
    const plan = request.headers.get(RELAY_PLAN_HEADER);
    const now = Date.now();
    const current = this.attachments();
    const session = current[0]?.session;
    const ticket = session?.ticket ?? this.ticket;
    if (ticket === undefined || this.finished) {
      throw new ApiError("not_found");
    }
    const role = ticket.creator.deviceId === party.deviceId && ticket.creator.accountId === party.accountId
      ? "creator"
      : ticket.peer.deviceId === party.deviceId && ticket.peer.accountId === party.accountId
        ? "peer"
        : null;
    if (role === null || current.some((a) => a.side.device === party.deviceId)) {
      throw new ApiError("not_member");
    }
    if (now >= ticket.expiresAt) {
      throw new ApiError("expired");
    }
    // Route 17 is Pro; in a share either side may be a Free member, since route 16 checked that the sharing account
    // (the payer) is Pro.
    if (plan !== "pro" && ticket.room.kind !== "share") {
      throw new ApiError("plan_required");
    }
    // The clock and the allowance start at the second join: the first side alone relays nothing and pays nothing.
    const state: Session = {
      ticket,
      openedAt: now,
      paired: session !== undefined,
      handshake: ticket.handshake === true,
      reportedAt: now,
      reportedBytes: 0,
      reportedFrames: 0,
      budgetBytes: ticket.leftBytes,
      deadline: now + (ticket.handshake === true ? Math.min(ticket.leftSeconds * 1000, RELAY_HANDSHAKE_MS) : ticket.leftSeconds * 1000),
    };
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [party.deviceId]);
    const attachment: Attachment = { side: { device: party.deviceId, bytes: 0, frames: 0, lastFrameAt: now }, session: state };
    server.serializeAttachment(attachment);
    for (const ws of this.ctx.getWebSockets()) {
      const other = ws.deserializeAttachment() as Attachment | null;
      if (ws !== server && other !== null) {
        ws.serializeAttachment({ side: { ...other.side, bytes: 0, frames: 0, lastFrameAt: now }, session: state });
      }
    }
    this.ticket = undefined;
    if (session === undefined) {
      // Alone: the next alarm is the ticket's end, where a session the peer never joined closes unbilled.
      await this.ctx.storage.setAlarm(ticket.expiresAt);
    } else {
      await this.ctx.storage.setAlarm(Math.min(now + RELAY_TICK_MS, state.deadline));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.finished) {
      return;
    }
    if (typeof message === "string") {
      await this.finish("text_frame", CLOSE.unsupported);
      return;
    }
    if (message.byteLength > RELAY_MAX_FRAME_BYTES) {
      await this.finish("too_large", CLOSE.tooBig);
      return;
    }
    const mine = ws.deserializeAttachment() as Attachment;
    if (!mine.session.paired) {
      // Nobody to forward to yet; a frame before the peer joined is dropped and never counted.
      return;
    }
    const now = Date.now();
    mine.side.bytes += message.byteLength;
    mine.side.frames += 1;
    mine.side.lastFrameAt = now;
    ws.serializeAttachment(mine);
    const other = this.ctx.getWebSockets().find((s) => s !== ws && s.readyState === WebSocket.OPEN);
    const both = [mine, ...(other === undefined ? [] : [other.deserializeAttachment() as Attachment])];
    const bytes = both.reduce((sum, a) => sum + a.side.bytes, 0);
    const frames = both.reduce((sum, a) => sum + a.side.frames, 0);
    let s = mine.session;
    // The handshake time is up, or one side sent more than a handshake needs (64 KiB each way):
    // an approved request goes on as a billed relay, any other closes `handshake_cap`.
    if (s.handshake && (now >= s.deadline || mine.side.bytes > RELAY_HANDSHAKE_BYTES)) {
      if (!(await this.settleHandshake(now, mine.side.bytes > RELAY_HANDSHAKE_BYTES))) {
        return;
      }
      s = (ws.deserializeAttachment() as Attachment).session;
    }
    if (bytes - s.reportedBytes > s.budgetBytes || frames > RELAY_SESSION_MAX_FRAMES || now >= s.deadline) {
      await this.finish("relay_cap", CLOSE.limited);
      return;
    }
    if (other !== undefined) {
      other.send(message);
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    await this.finish("peer_closed", CLOSE.normal, ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.finish("socket_error", CLOSE.normal, ws);
  }

  /** Each minute: idle and time caps, the use report, the global stop and membership; also the unjoined ticket's end. */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const all = this.attachments();
    if (all.length === 0) {
      if (this.ticket !== undefined && now >= this.ticket.expiresAt) {
        this.ticket = undefined;
      }
      return;
    }
    const session = (all[0] as Attachment).session;
    if (!session.paired) {
      if (now >= session.ticket.expiresAt) {
        await this.finish("peer_missing", CLOSE.normal);
      } else {
        await this.ctx.storage.setAlarm(session.ticket.expiresAt);
      }
      return;
    }
    const last = all.reduce((max, a) => Math.max(max, a.side.lastFrameAt), session.openedAt);
    if (now - last >= RELAY_IDLE_MS) {
      await this.finish("idle", CLOSE.normal);
      return;
    }
    if (session.handshake && !(await this.settleHandshake(now))) {
      return;
    }
    const current = this.attachments()[0]?.session ?? session;
    if (now >= current.deadline) {
      await this.finish("relay_cap", CLOSE.limited);
      return;
    }
    if (all.length < 2 && now >= session.ticket.expiresAt) {
      await this.finish("peer_missing", CLOSE.normal);
      return;
    }
    const verdict = await this.report(this.attachments(), now);
    if (verdict !== null) {
      await this.finish(verdict.reason, verdict.code);
      return;
    }
    const revoked = await this.revoked(session.ticket, now);
    if (revoked !== null) {
      await this.finish(revoked, CLOSE.notMember);
      return;
    }
    const fresh = this.attachments()[0]?.session ?? session;
    const nextIdle = last + RELAY_IDLE_MS;
    await this.ctx.storage.setAlarm(Math.min(now + RELAY_TICK_MS, nextIdle, fresh.deadline));
  }

  /**
   * Adds the use since the last report to the payer's day (account room) and the global budget, then refreshes the
   * remaining allowance in both attachments. Answers a close verdict when a cap is reached.
   */
  private async report(all: Attachment[], now: number): Promise<{ reason: string; code: number } | null> {
    const session = (all[0] as Attachment).session;
    const bytes = all.reduce((sum, a) => sum + a.side.bytes, 0);
    const frames = all.reduce((sum, a) => sum + a.side.frames, 0);
    const seconds = (now - session.reportedAt) / 1000;
    const newBytes = bytes - session.reportedBytes;
    const newFrames = frames - session.reportedFrames;
    // A handshake relay counts in the Worker's own budget but never on the sharing account's day.
    const room = this.env.SIGNAL_ROOM.get(this.env.SIGNAL_ROOM.idFromName(`account:${session.ticket.payer}`));
    const day = session.handshake ? null : await room.addRelay(utcDay(now), seconds, newBytes);
    const global = await this.env.GLOBAL_BUDGET.get(this.env.GLOBAL_BUDGET.idFromName("day")).report(seconds, newFrames, now);
    const t = session.ticket;
    const updated: Session = {
      ...session,
      reportedAt: now,
      reportedBytes: bytes,
      reportedFrames: frames,
      budgetBytes: day === null ? Math.max(0, session.budgetBytes - newBytes) : Math.max(0, t.limitBytes - day.bytes),
      deadline: day === null ? session.deadline : now + Math.max(0, t.limitSeconds - day.seconds) * 1000,
    };
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (a !== null && ws.readyState === WebSocket.OPEN) {
        ws.serializeAttachment({ side: a.side, session: updated });
      }
    }
    if (day !== null && (day.seconds >= t.limitSeconds || day.bytes >= t.limitBytes)) {
      return { reason: "relay_cap", code: CLOSE.limited };
    }
    if (global.stop) {
      return { reason: "relay_busy", code: CLOSE.limited };
    }
    return null;
  }

  /**
   * A handshake relay at a tick or at its end: once the peer's request was approved the use so far is
   * closed off unbilled and the session goes on as an ordinary relay billed from now; at the end of the handshake time
   * any other session closes with `4429 handshake_cap`. Answers whether the session is still open.
   */
  private async settleHandshake(now: number, overBytes = false): Promise<boolean> {
    const all = this.attachments();
    const session = (all[0] as Attachment).session;
    const t = session.ticket;
    const row = t.room.kind !== "share"
      ? null
      : await this.env.DB.prepare("SELECT state, allowed_at FROM share_members WHERE share_id = ? AND account_id = ? AND device_id = ?")
        .bind(t.room.key, t.peer.accountId, t.peer.deviceId)
        .first<{ state: string; allowed_at: number | null }>();
    if (row?.state === "allowed") {
      // Billing starts at Approve: the use up to the approval closes off unbilled, the seconds
      // from it count on the payer's day at the report below. Handshake bytes stay unbilled (at most 64 KiB each way).
      const approvedAt = Math.min(now, Math.max(session.reportedAt, row.allowed_at ?? now));
      await this.report(all, approvedAt);
      for (const ws of this.ctx.getWebSockets()) {
        const a = ws.deserializeAttachment() as Attachment | null;
        if (a !== null && ws.readyState === WebSocket.OPEN) {
          ws.serializeAttachment({ side: a.side, session: { ...a.session, handshake: false, budgetBytes: t.leftBytes } });
        }
      }
      // A zero report reads the payer's day and sets the ordinary allowance and deadline.
      const verdict = await this.report(this.attachments(), now);
      if (verdict !== null) {
        await this.finish(verdict.reason, verdict.code);
        return false;
      }
      return true;
    }
    if (overBytes || now >= session.deadline) {
      await this.finish("handshake_cap", CLOSE.limited);
      return false;
    }
    return true;
  }

  /** A device removal or the end of the share closes the relay (Revocation). */
  private async revoked(t: Ticket, now: number): Promise<string | null> {
    for (const party of [t.creator, t.peer]) {
      if (t.room.kind === "share") {
        if ((await isRecipient(this.env.DB, t.room, party.deviceId, now)) === null) {
          return "not_member";
        }
      } else {
        const row = await this.env.DB.prepare("SELECT status FROM devices WHERE device_id = ? AND account_id = ?")
          .bind(party.deviceId, party.accountId)
          .first<{ status: string }>();
        if (row === null || row.status !== "listed") {
          return "device_removed";
        }
      }
    }
    return null;
  }

  /** Both sides' attachments; `closing` adds a socket the runtime no longer lists because it is closing. */
  private attachments(closing?: WebSocket): Attachment[] {
    const sockets = this.ctx.getWebSockets();
    if (closing !== undefined && !sockets.includes(closing)) {
      sockets.push(closing);
    }
    return sockets
      .map((s) => s.deserializeAttachment() as Attachment | null)
      .filter((a): a is Attachment => a !== null);
  }

  /** Final report, the D1 counters of the day, then both sockets close. Counts only in the one log line. */
  private async finish(reason: string, code: number, closing?: WebSocket): Promise<void> {
    if (this.finished) {
      return;
    }
    this.finished = true;
    const now = Date.now();
    const all = this.attachments(closing);
    await this.ctx.storage.deleteAlarm();
    if (all.length === 0) {
      return;
    }
    const session = (all[0] as Attachment).session;
    if (!session.paired) {
      // One side only: nothing was relayed, so nothing is billed or counted (RR-8).
      for (const ws of this.ctx.getWebSockets()) {
        closeQuietly(ws, code, reason);
      }
      logEvent("relay_closed", { reason, seconds: 0, bytes: 0, frames: 0 });
      return;
    }
    try {
      await this.report(all, now);
    } finally {
      for (const ws of this.ctx.getWebSockets()) {
        closeQuietly(ws, code, reason);
      }
    }
    const bytes = all.reduce((sum, a) => sum + a.side.bytes, 0);
    const frames = all.reduce((sum, a) => sum + a.side.frames, 0);
    const seconds = Math.ceil((now - session.openedAt) / 1000);
    await addUsage(this.env.DB, { relay_seconds: seconds, relay_bytes: bytes }, now);
    logEvent("relay_closed", { reason, seconds, bytes, frames });
  }
}

/** Ticket join deadline. */
export function ticketExpiry(now: number): number {
  return now + RELAY_TICKET_TTL_MS;
}
