// RelaySession: one object per ticket, exactly two sockets (the creator and the named
// peer), binary frames of at most 65,535 bytes forwarded unchanged and in order. It stores nothing: the ticket lives in
// memory until the first socket joins and then in the sockets' hibernation attachments, beside the byte, frame and
// time counters. Every minute, every 2,000 frames and at close it adds its use to the paying account's day in the
// account room and to the global budget, re-checks that both devices may still use it, and closes at a cap.
// The message path awaits nothing. A frame is forwarded the moment it
// arrives; reports, the handshake's D1 check and the close run one at a time on a queue beside it, each report adds
// exactly the frames, bytes and seconds since the last one that succeeded, and a failed report is retried at the next.
import { DurableObject } from "cloudflare:workers";
import { utcDay } from "../day";
import type { LinkEnv } from "../env";
import { countRequests } from "./rows";
import { ApiError, errorResponse } from "../http/errors";
import { newId } from "../http/ids";
import { logEvent } from "../log/redact";
import {
  CLOSE,
  RELAY_BACKLOG_BYTES,
  RELAY_BACKLOG_FRAMES,
  RELAY_HANDSHAKE_BYTES,
  RELAY_HANDSHAKE_FRAMES,
  RELAY_HANDSHAKE_MS,
  RELAY_IDLE_MS,
  RELAY_MAX_FRAME_BYTES,
  RELAY_OPEN_HOLD_MS,
  RELAY_REPORT_FRAMES,
  RELAY_SESSION_MAX_FRAMES,
  RELAY_TICK_MS,
  RELAY_TICKET_TTL_MS,
  RELAY_REPORT_FAILURES,
  RELAY_REPORT_RETRY_MS,
  RELAY_UNREPORTED_FRAMES,
} from "./limits";
import { isRecipient, type RoomName } from "./rooms";

export interface Party {
  accountId: string;
  deviceId: string;
}

/** What `POST /v1/relay` decided. */
export interface Ticket {
  /** The ticket ID: the session's place among the open ones. */
  id: string;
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
   * to the payer's day, frames included. Its place is one of the share room's.
   */
  handshake?: boolean;
  /** What was left of it when the ticket was issued (`todayLeft`). */
  leftSeconds: number;
  leftBytes: number;
  /** The payer's daily relay frames, and what was left of them when the ticket was issued. */
  limitFrames: number;
  leftFrames: number;
  /** The device pair ([relayPair]): a new ticket of the same pair takes this one's place. */
  pair?: string;
}

/** Session-wide values, copied into both sockets' attachments so they survive hibernation. */
interface Session {
  ticket: Ticket;
  /** When the second side joined: nothing is counted or billed before both sides are in. */
  openedAt: number;
  /** True once both sides joined; a session that never gets there reports nothing. */
  paired: boolean;
  /** True while the peer is a share requester not yet approved: unbilled, closed at `deadline`. */
  handshake: boolean;
  /** Use already added to the payer's day (for a handshake: closed off unbilled). */
  reportedAt: number;
  reportedBytes: number;
  reportedFrames: number;
  /** Use already added to the global budget (each frame and second once, even when one of the two failed). */
  globalAt?: number;
  globalFrames?: number;
  /** Bytes already added to the global budget, which copies them to `usage_daily` hourly. */
  globalBytes?: number;
  /** Bytes the payer may still relay past `reportedBytes`, and the time the allowance runs out (Unix ms). */
  budgetBytes: number;
  deadline: number;
  /** Frames the payer may still relay past `reportedFrames`. */
  budgetFrames: number;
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

/** The device pair of a relay in its room; the order of the two devices does not matter. */
export function relayPair(room: RoomName, a: string, b: string): string {
  return `${room.name}|${[a, b].sort().join("|")}`;
}

/** The room whose `relay:open` holds a session's place: the share room for a handshake, else the payer's. */
export function placeRoom(t: Pick<Ticket, "room" | "payer" | "handshake">): string {
  return t.handshake === true && t.room.kind === "share" ? t.room.name : `account:${t.payer}`;
}

function closeQuietly(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

function sendQuietly(ws: WebSocket, message: ArrayBuffer): void {
  try {
    ws.send(message);
  } catch {
    // The socket closed meanwhile; its close handler ends the session.
  }
}

export class RelaySession extends DurableObject<LinkEnv> {
  /** Rows this session wrote (its alarms), handed to the global budget with its next report. */
  private unreportedRows = 0;
  /** The ticket before anyone joined; afterwards the attachments hold it. */
  private ticket: Ticket | undefined;
  private finished = false;
  /** Work that calls D1 or another object, one task at a time in the order queued; never awaited by a frame. */
  private queue: Promise<void> = Promise.resolve();
  /** A report is queued or running: at most one at a time. */
  private reporting = false;
  /** Reports that failed in a row, and the timer of the retry after one tick. */
  private failedReports = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Frames held in arrival order while D1 says whether a handshake's requester was approved. */
  private held: { ws: WebSocket; message: ArrayBuffer }[] | null = null;
  /** Set at the close: both sides' last counts and the session, which a report still running keeps current. */
  private closing: { sides: Side[]; session: Session } | null = null;
  /**
   * Frames that arrived while the session was [RELAY_UNREPORTED_FRAMES] past its last report, in arrival order; they
   * leave when the report in flight answers.
   */
  private backlog: { ws: WebSocket; message: ArrayBuffer }[] = [];
  private backlogBytes = 0;
  private draining = false;

  /**
   * The timer of the spaced report retries (the tests put in a clock of their own, so a retry's spacing is
   * checked without waiting on the wall clock of a loaded machine).
   */
  schedule: (task: () => void, ms: number) => ReturnType<typeof setTimeout> = (task, ms) => setTimeout(task, ms);

  constructor(ctx: DurableObjectState, env: LinkEnv) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** Called by `POST /v1/relay` right after the checks. */
  async init(ticket: Ticket): Promise<void> {
    countRequests(this.ctx, this.env); // Its messages ride on its reports
    this.ticket = ticket;
    await this.ctx.storage.setAlarm(ticket.expiresAt);
    this.unreportedRows += 1;
  }

  /**
   * A new ticket of the same device pair took this session's place: the session ends at once with
   * `1001 replaced`, which the shipped clients treat as a dropped connection (app: not `4429`, so `carrier_closed`,
   * `LinkError.DROPPED`, reconnect; connector: `CodeCarrierClosed`). A ticket nobody joined yet can no longer be joined.
   */
  /** The call from outside, counted as a request; the object's own calls use [replacedNow]. */
  async replaced(): Promise<void> {
    countRequests(this.ctx, this.env); // Its messages ride on its reports
    return this.replacedNow();
  }

  private async replacedNow(): Promise<void> {
    if (this.finished) {
      return;
    }
    this.ticket = undefined;
    if (this.attachments().length === 0) {
      this.finished = true;
      return;
    }
    this.finish("replaced", CLOSE.goingAway);
  }

  /**
   * The payer's places are full and this session's place has not been renewed yet: a session that
   * never paired gives its place up (its lone side, if any, closes `1001 replaced` and reconnects); a paired one keeps
   * it. Answers whether the place was given up.
   */
  async release(): Promise<boolean> {
    countRequests(this.ctx, this.env); // Its messages ride on its reports
    if (this.finished) {
      return true;
    }
    if (this.attachments().some((a) => a.session.paired)) {
      return false;
    }
    await this.replacedNow();
    return true;
  }

  override async fetch(request: Request): Promise<Response> {
    countRequests(this.ctx, this.env); // Its messages ride on its reports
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
    // `GET /v1/relay/:ticket` is Pro; in a share either side may be a Free member, since `POST /v1/relay` checked that the sharing account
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
      globalAt: now,
      globalFrames: 0,
      globalBytes: 0,
      budgetBytes: ticket.leftBytes,
      budgetFrames: ticket.leftFrames,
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
      // Alone: the next alarm is the ticket's end, where a session the peer never joined closes unbilled. `init` set it
      // already; written again only if it moved (each `setAlarm` is a storage row written).
      if ((await this.ctx.storage.getAlarm()) !== ticket.expiresAt) {
        await this.ctx.storage.setAlarm(ticket.expiresAt);
        this.unreportedRows += 1;
      }
    } else {
      // Paired: the first tick comes at the ticket's end (under a minute away), already set by `init`; written again only
      // when the session's deadline comes sooner (each `setAlarm` is a storage row written).
      const next = Math.min(now + RELAY_TICK_MS, state.deadline);
      const current = await this.ctx.storage.getAlarm();
      if (current === null || next < current) {
        await this.ctx.storage.setAlarm(next);
        this.unreportedRows += 1;
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Synchronous on purpose: nothing here waits on D1 or another object, so the runtime can never deliver
   * the next frame of either socket while an earlier one waits, and frames leave in the order they arrived.
   */
  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (this.finished) {
      return;
    }
    if (typeof message === "string") {
      this.finish("text_frame", CLOSE.unsupported);
      return;
    }
    if (message.byteLength > RELAY_MAX_FRAME_BYTES) {
      this.finish("too_large", CLOSE.tooBig);
      return;
    }
    if (this.held !== null) {
      // D1 is being asked whether the handshake's requester was approved: later frames wait behind the first, in order.
      if (this.held.length >= RELAY_HANDSHAKE_FRAMES) {
        this.finish("handshake_cap", CLOSE.limited);
        return;
      }
      this.held.push({ ws, message });
      return;
    }
    if (this.backlog.length > 0 && !this.draining) {
      this.wait(ws, message);
      return;
    }
    this.relay(ws, message);
  }

  /** Both sides' frames past the last report. */
  private unreported(ws: WebSocket, mine: Attachment): number {
    const other = this.ctx.getWebSockets().find((x) => x !== ws && x.readyState === WebSocket.OPEN);
    const otherSide = (other?.deserializeAttachment() as Attachment | null | undefined)?.side;
    return mine.side.frames + (otherSide?.frames ?? 0) - mine.session.reportedFrames;
  }

  /** Keeps a frame for after the report in flight; past the backlog's size the session closes and the client reconnects. */
  private wait(ws: WebSocket, message: ArrayBuffer): void {
    this.backlog.push({ ws, message });
    this.backlogBytes += message.byteLength;
    if (this.backlog.length > RELAY_BACKLOG_FRAMES || this.backlogBytes > RELAY_BACKLOG_BYTES) {
      this.finish("report_behind", CLOSE.goingAway);
    }
  }

  /** After a report: the waiting frames leave in order, as far as the new report allows. */
  private drain(): void {
    if (this.draining || this.finished) {
      return;
    }
    this.draining = true;
    try {
      while (this.backlog.length > 0 && !this.finished) {
        const next = this.backlog[0] as { ws: WebSocket; message: ArrayBuffer };
        const mine = next.ws.deserializeAttachment() as Attachment | null;
        if (mine !== null && !mine.session.handshake && this.unreported(next.ws, mine) >= RELAY_UNREPORTED_FRAMES) {
          this.requestReport();
          return;
        }
        this.backlog.shift();
        this.backlogBytes -= next.message.byteLength;
        this.relay(next.ws, next.message);
      }
    } finally {
      this.draining = false;
    }
  }

  /** One report at a time, never awaited by a frame; the waiting frames go on when it answers. */
  private requestReport(): void {
    if (this.reporting || this.finished || this.retryTimer !== undefined) {
      return;
    }
    this.reporting = true;
    this.background(async () => {
      try {
        if (!this.finished) {
          const verdict = await this.reportSafely(Date.now());
          if (verdict !== null) {
            this.finish(verdict.reason, verdict.code);
          }
        }
      } finally {
        this.reporting = false;
        if (this.failedReports > 0) {
          // A failed report is tried again spaced, with or without frames waiting, never
          // back to back; meanwhile no frame asks a report and the waiting frames keep waiting.
          this.retryLater();
        } else {
          this.drain();
        }
      }
    });
  }

  /**
   * The next try of a failed report after [RELAY_REPORT_RETRY_MS] (2 s after the first failure, 10 s after the second;
   * the third closes `1001 report_behind` in [reportSafely]), so three failures span 12 s, not milliseconds, and frames
   * never wait past the clients' 45 s heartbeat. A good report then lets the waiting frames go on.
   */
  private retryLater(): void {
    if (this.retryTimer !== undefined || this.finished) {
      return;
    }
    const spacing = RELAY_REPORT_RETRY_MS[Math.min(this.failedReports, RELAY_REPORT_RETRY_MS.length) - 1] as number;
    this.retryTimer = this.schedule(() => {
      this.retryTimer = undefined;
      this.requestReport();
    }, spacing);
  }

  /** Counts one frame, checks the caps against what the last report learned, and forwards it at once. */
  private relay(ws: WebSocket, message: ArrayBuffer): void {
    const mine = ws.deserializeAttachment() as Attachment | null;
    if (mine === null || !mine.session.paired) {
      // Nobody to forward to yet; a frame before the peer joined is dropped and never counted.
      return;
    }
    const now = Date.now();
    const s = mine.session;
    if (s.handshake) {
      // A Noise message is never empty: a 0-byte frame would count frames without bytes, so it closes the side.
      if (message.byteLength === 0) {
        this.finish("handshake_cap", CLOSE.limited);
        return;
      }
      // Past the handshake time, 64 KiB or 256 frames of one side: an approved
      // request goes on as a billed relay, any other closes `handshake_cap`. D1 answers on the queue;
      // this frame and every later one wait for it, in order.
      if (now >= s.deadline || mine.side.bytes + message.byteLength > RELAY_HANDSHAKE_BYTES || mine.side.frames + 1 > RELAY_HANDSHAKE_FRAMES) {
        this.held = [{ ws, message }];
        this.background(() => this.settleHeld());
        return;
      }
    }
    if (!s.handshake && this.unreported(ws, mine) >= RELAY_UNREPORTED_FRAMES) {
      // This session told the payer's day too little; the frame waits for the report in flight.
      this.wait(ws, message);
      this.requestReport();
      return;
    }
    mine.side.bytes += message.byteLength;
    mine.side.frames += 1;
    mine.side.lastFrameAt = now;
    ws.serializeAttachment(mine);
    const other = this.ctx.getWebSockets().find((x) => x !== ws && x.readyState === WebSocket.OPEN);
    const otherSide = (other?.deserializeAttachment() as Attachment | null | undefined)?.side;
    const bytes = mine.side.bytes + (otherSide?.bytes ?? 0);
    const frames = mine.side.frames + (otherSide?.frames ?? 0);
    const overDay = !s.handshake && (bytes - s.reportedBytes > s.budgetBytes || frames - s.reportedFrames > s.budgetFrames || now >= s.deadline);
    if (overDay || frames > RELAY_SESSION_MAX_FRAMES) {
      this.finish("relay_cap", CLOSE.limited);
      return;
    }
    if (other !== undefined) {
      sendQuietly(other, message);
    }
    // A burst is told to the payer's day and the global budget every thousand frames, not only
    // at the minute tick. One report at a time, never awaited here.
    if (frames - s.reportedFrames >= RELAY_REPORT_FRAMES) {
      this.requestReport();
    }
  }

  override webSocketClose(ws: WebSocket): void {
    this.finish("peer_closed", CLOSE.normal, ws);
  }

  override webSocketError(ws: WebSocket): void {
    this.finish("socket_error", CLOSE.normal, ws);
  }

  /** Each minute: idle and time caps, the use report, the global stop and membership; also the unjoined ticket's end. */
  override async alarm(): Promise<void> {
    countRequests(this.ctx, this.env); // Its messages ride on its reports
    // The fired alarm is a row written.
    this.unreportedRows += 1;
    await this.enqueue(async () => {
      try {
        await this.tick();
      } catch {
        // A failed D1 read or object call: the next tick tries again; the counters still hold what was not reported.
        logEvent("relay_tick_failed");
        if (!this.finished && this.attachments().length > 0) {
          await this.ctx.storage.setAlarm(Date.now() + RELAY_TICK_MS);
          this.unreportedRows += 1;
        }
      }
    });
  }

  private async tick(): Promise<void> {
    if (this.finished) {
      return;
    }
    const now = Date.now();
    const all = this.attachments();
    if (all.length === 0) {
      if (this.ticket !== undefined && now >= this.ticket.expiresAt) {
        const unused = this.ticket;
        this.ticket = undefined;
        await this.freePlace(unused);
      }
      return;
    }
    const session = (all[0] as Attachment).session;
    if (!session.paired) {
      if (now >= session.ticket.expiresAt) {
        this.finish("peer_missing", CLOSE.normal);
      } else {
        await this.ctx.storage.setAlarm(session.ticket.expiresAt);
        this.unreportedRows += 1;
      }
      return;
    }
    const last = all.reduce((max, a) => Math.max(max, a.side.lastFrameAt), session.openedAt);
    if (now - last >= RELAY_IDLE_MS) {
      this.finish("idle", CLOSE.normal);
      return;
    }
    if (session.handshake && !(await this.settleHandshake(now))) {
      return;
    }
    const current = this.session() ?? session;
    if (now >= current.deadline) {
      this.finish("relay_cap", CLOSE.limited);
      return;
    }
    if (all.length < 2 && now >= session.ticket.expiresAt) {
      this.finish("peer_missing", CLOSE.normal);
      return;
    }
    // While a spaced retry waits the tick reports nothing (the retry does), and a failed tick report
    // is retried with the same spacing, so every try after a failure keeps the 2 s and 10 s waits.
    if (this.retryTimer === undefined) {
      const verdict = await this.reportSafely(now);
      if (verdict !== null) {
        this.finish(verdict.reason, verdict.code);
        return;
      }
      if (this.failedReports > 0) {
        this.retryLater();
      }
    }
    const revoked = await this.revoked(session.ticket, now);
    if (revoked !== null) {
      this.finish(revoked, CLOSE.notMember);
      return;
    }
    const fresh = this.session() ?? session;
    const nextIdle = last + RELAY_IDLE_MS;
    await this.ctx.storage.setAlarm(Math.min(now + RELAY_TICK_MS, nextIdle, fresh.deadline));
    this.unreportedRows += 1;
  }

  /**
   * Adds the use since the last report to the payer's day (account room) and, apart, to the global budget, then
   * refreshes the remaining allowance. Each part moves its own marks only once its call succeeded, so a failed part is
   * retried by the next report and nothing is counted twice. A handshake relay adds nothing to the payer's
   * day, frames included, and keeps its place in the share room. `final` gives the place
   * back. Answers a close verdict when a cap is reached.
   */
  private async report(now: number, final = false): Promise<{ reason: string; code: number } | null> {
    const session = this.session();
    if (session === undefined) {
      return null;
    }
    const sides = this.closing?.sides ?? this.attachments().map((a) => a.side);
    const bytes = sides.reduce((sum, x) => sum + x.bytes, 0);
    const frames = sides.reduce((sum, x) => sum + x.frames, 0);
    const t = session.ticket;
    const until = final ? 0 : now + RELAY_OPEN_HOLD_MS;
    let capped = false;
    let held = true;
    if (session.handshake) {
      if (t.id !== undefined) {
        held = await this.room(placeRoom(t)).holdRelay(t.id, until);
      }
      this.updateSession((x) => ({ ...x, reportedAt: Math.max(x.reportedAt, now), reportedBytes: bytes, reportedFrames: frames }));
    } else {
      const day = await this.room(`account:${t.payer}`).addRelay(
        utcDay(now),
        Math.max(0, now - session.reportedAt) / 1000,
        bytes - session.reportedBytes,
        frames - session.reportedFrames,
        t.id === undefined ? undefined : { ticket: t.id, until },
      );
      this.updateSession((x) => ({
        ...x,
        reportedAt: Math.max(x.reportedAt, now),
        reportedBytes: bytes,
        reportedFrames: frames,
        budgetBytes: Math.max(0, t.limitBytes - day.bytes),
        deadline: now + Math.max(0, t.limitSeconds - day.seconds) * 1000,
        budgetFrames: Math.max(0, t.limitFrames - day.frames),
      }));
      capped = day.seconds >= t.limitSeconds || day.bytes >= t.limitBytes || day.frames >= t.limitFrames;
      held = day.held;
    }
    const globalAt = session.globalAt ?? session.reportedAt;
    const globalFrames = session.globalFrames ?? session.reportedFrames;
    const globalBytes = session.globalBytes ?? session.reportedBytes;
    const rows = this.unreportedRows;
    this.unreportedRows = 0;
    const global = await this.env.GLOBAL_BUDGET.get(this.env.GLOBAL_BUDGET.idFromName("day")).report(
      Math.max(0, now - globalAt) / 1000,
      frames - globalFrames,
      now,
      bytes - globalBytes,
      rows,
    );
    this.updateSession((x) => ({ ...x, globalAt: Math.max(x.globalAt ?? 0, now), globalFrames: frames, globalBytes: bytes }));
    if (capped) {
      return { reason: "relay_cap", code: CLOSE.limited };
    }
    if (!held && !final) {
      // A new ticket of the same pair took this session's place, or the place lapsed.
      return { reason: "replaced", code: CLOSE.goingAway };
    }
    if (global.stop) {
      return { reason: "relay_busy", code: CLOSE.limited };
    }
    return null;
  }

  /** [report], with a failure logged instead of thrown: the marks did not move, so the next report adds it. */
  private async reportSafely(now: number, final = false): Promise<{ reason: string; code: number } | null> {
    try {
      const verdict = await this.report(now, final);
      this.failedReports = 0;
      return verdict;
    } catch {
      logEvent("relay_report_failed");
      this.failedReports += 1;
      // Three failed reports in a row close the session; both shipped clients reconnect on `1001`.
      return this.failedReports >= RELAY_REPORT_FAILURES && !final ? { reason: "report_behind", code: CLOSE.goingAway } : null;
    }
  }

  /** The handshake frames held while D1 answers: forwarded in order once approved, else the session closes. */
  private async settleHeld(): Promise<void> {
    let open = false;
    try {
      open = !this.finished && (await this.settleHandshake(Date.now(), true));
    } catch {
      logEvent("relay_tick_failed");
      this.finish("handshake_cap", CLOSE.limited);
    }
    const held = this.held ?? [];
    this.held = null;
    if (!open) {
      return;
    }
    for (const h of held) {
      if (this.finished) {
        return;
      }
      this.relay(h.ws, h.message);
    }
  }

  /**
   * A handshake relay at a tick, at a side's cap or at its end: once the peer's request was approved
   * the use so far is closed off unbilled and the session goes on as an ordinary relay billed from now, its place moved
   * from the share room to the payer's; at the end of the handshake time or past a side's cap any other session closes
   * with `4429 handshake_cap`. Answers whether the session is still open.
   */
  private async settleHandshake(now: number, overCap = false): Promise<boolean> {
    const session = this.session();
    if (session === undefined || this.finished) {
      return false;
    }
    if (!session.handshake) {
      return true;
    }
    const t = session.ticket;
    const row = t.room.kind !== "share"
      ? null
      : await this.env.DB.prepare("SELECT state, allowed_at FROM share_members WHERE share_id = ? AND account_id = ? AND device_id = ?")
        .bind(t.room.key, t.peer.accountId, t.peer.deviceId)
        .first<{ state: string; allowed_at: number | null }>();
    if (row?.state === "allowed") {
      // Billing starts at Approve: the use up to the approval closes off unbilled, the seconds
      // from it count on the payer's day at the report below. Handshake bytes and frames stay unbilled.
      const approvedAt = Math.min(now, Math.max(session.reportedAt, row.allowed_at ?? now));
      await this.reportSafely(approvedAt);
      // The ordinary deadline at once, so a failed report below never leaves the handshake's.
      this.updateSession((x) => ({ ...x, handshake: false, budgetBytes: t.leftBytes, deadline: now + t.leftSeconds * 1000 }));
      await this.movePlace(t, now);
      // A zero report reads the payer's day and sets the ordinary allowance and deadline.
      const verdict = await this.reportSafely(now);
      if (verdict !== null) {
        this.finish(verdict.reason, verdict.code);
        return false;
      }
      return true;
    }
    if (overCap || now >= session.deadline) {
      this.finish("handshake_cap", CLOSE.limited);
      return false;
    }
    return true;
  }

  /** An approved handshake leaves the share room's places for one of the payer's. */
  private async movePlace(t: Ticket, now: number): Promise<void> {
    if (t.id === undefined) {
      return;
    }
    try {
      await this.room(placeRoom(t)).holdRelay(t.id, 0);
      await this.room(placeRoom({ ...t, handshake: false })).holdRelay(t.id, now + RELAY_OPEN_HOLD_MS, { add: true, ...(t.pair === undefined ? {} : { pair: t.pair }) });
    } catch {
      // Each place lapses by itself within RELAY_OPEN_HOLD_MS.
      logEvent("relay_place_failed");
    }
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

  /** A session that ended or never paired gives its place back at once. */
  private async freePlace(t: Ticket): Promise<void> {
    if (t.id === undefined) {
      return;
    }
    try {
      await this.room(placeRoom(t)).holdRelay(t.id, 0);
    } catch {
      // The place lapses by itself within RELAY_OPEN_HOLD_MS.
    }
  }

  private room(name: string) {
    return this.env.SIGNAL_ROOM.get(this.env.SIGNAL_ROOM.idFromName(name));
  }

  /** Runs `task` after every task queued before it; a failure is logged and never stops the queue. */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task).catch(() => {
      logEvent("relay_task_failed");
    });
    this.queue = next;
    return next;
  }

  /** [enqueue] from a path that must not wait: the runtime keeps the object until the task ends. */
  private background(task: () => Promise<void>): void {
    this.ctx.waitUntil(this.enqueue(task));
  }

  /** The session as the sockets hold it, or as the close captured it (kept current by reports still running). */
  private session(): Session | undefined {
    return this.closing?.session ?? this.attachments()[0]?.session;
  }

  /** Applies `change` to the session in every open socket's attachment and in the close's capture. */
  private updateSession(change: (s: Session) => Session): void {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (a !== null && ws.readyState === WebSocket.OPEN) {
        ws.serializeAttachment({ side: a.side, session: change(a.session) });
      }
    }
    if (this.closing !== null) {
      this.closing.session = change(this.closing.session);
    }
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

  /**
   * Ends the session: no frame is forwarded from here on. The final report, the D1 counters of the day and the close of
   * both sockets follow on the queue, after any report still running. Counts only in the one log line.
   */
  private finish(reason: string, code: number, closing?: WebSocket): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.held = null;
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    const all = this.attachments(closing);
    const first = all[0];
    if (first !== undefined) {
      this.closing = { sides: all.map((a) => ({ ...a.side })), session: { ...first.session } };
    }
    this.background(() => this.finalize(reason, code));
  }

  private async finalize(reason: string, code: number): Promise<void> {
    const closeAll = (): void => {
      for (const ws of this.ctx.getWebSockets()) {
        closeQuietly(ws, code, reason);
      }
    };
    await this.ctx.storage.deleteAlarm();
    this.unreportedRows += 1;
    const captured = this.closing;
    if (captured === null) {
      closeAll();
      return;
    }
    if (!captured.session.paired) {
      // One side only: nothing was relayed, so nothing is billed or counted.
      closeAll();
      await this.freePlace(captured.session.ticket);
      logEvent("relay_closed", { reason, seconds: 0, bytes: 0, frames: 0 });
      return;
    }
    const now = Date.now();
    try {
      await this.reportSafely(now, true);
    } finally {
      closeAll();
    }
    const bytes = captured.sides.reduce((sum, a) => sum + a.bytes, 0);
    const frames = captured.sides.reduce((sum, a) => sum + a.frames, 0);
    const seconds = Math.ceil((now - captured.session.openedAt) / 1000);
    // No D1 row at the close; the global budget got the seconds and bytes in the reports and the
    // hourly Cron copies them to `usage_daily`.
    logEvent("relay_closed", { reason, seconds, bytes, frames });
  }
}

/** Ticket join deadline. */
export function ticketExpiry(now: number): number {
  return now + RELAY_TICKET_TTL_MS;
}
