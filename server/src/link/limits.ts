// Limits of signalling rooms, relay sessions and wake pushes. These are hard ceilings in our own code; the Free
// plan never bills, it stops.
import { DO_GB_PER_OBJECT, DO_GB_S_PER_DAY } from "../quota/caps";

const MINUTE = 60_000;

/** Largest signalling text frame, in UTF-8 bytes. */
export const SIGNAL_MAX_FRAME_BYTES = 16 * 1024;
/** Signalling text frames per socket per minute. */
export const SIGNAL_RATE_LIMIT = 60;
export const SIGNAL_RATE_WINDOW_MS = MINUTE;
/** An undelivered envelope is kept at most 10 minutes. */
export const PENDING_TTL_MS = 10 * MINUTE;
/** Envelopes kept for one absent device of a room; more answer `rate_limited` (API call, bounds DO storage). */
export const PENDING_MAX_PER_DEVICE = 32;
/** Sockets per room: the account's devices (10), a share's sharing device and 5 members, a pairing's two. */
export const ROOM_MAX_SOCKETS = { account: 10, share: 6, pair: 2 } as const;
/** A pairing room lives 5 minutes and works once. */
export const PAIR_ROOM_TTL_MS = 5 * MINUTE;

/** Largest relay frame: one Noise transport message. */
export const RELAY_MAX_FRAME_BYTES = 65_535;
/** A relay closes after 2 minutes without a frame. */
export const RELAY_IDLE_MS = 2 * MINUTE;
/** Both devices open the relay socket within 60 s of the ticket. */
export const RELAY_TICKET_TTL_MS = MINUTE;
/**
 * A relay to a share requester not yet approved carries the join handshake only: it closes 2 minutes after the second
 * join unless the request was approved by then, and its time and bytes never count on the sharing account.
 */
export const RELAY_HANDSHAKE_MS = 2 * MINUTE;
/**
 * Bytes each side of a handshake relay may send before the request is approved: 64 KiB each way, one Noise handshake
 * and its first transport frames with room to spare. Past it the session closes
 * `4429 handshake_cap` unless the request was approved by then.
 */
export const RELAY_HANDSHAKE_BYTES = 64 * 1024;
/** A relay reports its use and re-checks caps and membership this often (removal bites within 60 s). */
export const RELAY_TICK_MS = MINUTE;

/** Per account per UTC day; a trial account gets half. */
export const RELAY_DAY_SECONDS = 60 * 60;
export const RELAY_DAY_BYTES = 1_000_000_000;
export const RELAY_TRIAL_SECONDS = RELAY_DAY_SECONDS / 2;
export const RELAY_TRIAL_BYTES = RELAY_DAY_BYTES / 2;

/**
 * Per relay session: frames in both directions together. Every 20 WebSocket messages bill as one Durable
 * Object request, so one session can spend at most 5,000 of the 100,000 daily requests; an hour of
 * terminal output batched to 10 frames a second each way is 72,000 frames.
 */
export const RELAY_SESSION_MAX_FRAMES = 100_000;
/** WebSocket messages per billed Durable Object request. */
export const WS_MESSAGES_PER_REQUEST = 20;

/** Free daily allowances the global budget is measured against. */
export const DO_SECONDS_PER_DAY = Math.floor(DO_GB_S_PER_DAY / DO_GB_PER_OBJECT);
export const DO_REQUESTS_PER_DAY = 100_000;
/** New relay sessions stop at 80 % of the day's free limit. */
export const RELAY_BUSY_PERCENT = 80;
/** Open relay sessions close at 90 %: a hard stop well before the Free limit, leaving signalling its share. */
export const RELAY_STOP_PERCENT = 90;

/** Close codes, plus the standard ones the rooms use. */
export const CLOSE = {
  normal: 1000,
  goingAway: 1001,
  unsupported: 1003,
  tooBig: 1009,
  tokenExpired: 4401,
  notMember: 4403,
  expired: 4410,
  limited: 4429,
} as const;

/** Shares: at most 5 people besides the sharer, a join request lapses after 2 minutes. */
export const SHARE_MAX_MEMBERS = 5;
export const SHARE_REQUEST_LAPSE_MS = 2 * MINUTE;
/**
 * Live join requests one account may hold across all shares at once. Only allowed members count
 * toward a share's 5, so requests can never keep a share full; this bounds how many shares one account can prompt.
 */
export const SHARE_MAX_PENDING_PER_ACCOUNT = 3;
/**
 * Live join requests one share holds at once from other accounts (RR-12): a leaked invite link with many
 * accounts prompts the sharer at most this often per 2 minutes.
 */
export const SHARE_MAX_PENDING_PER_SHARE = 10;
/** The lengths a share may have; a stated expiry must match one within a minute. */
export const SHARE_LENGTHS_MS = [15 * MINUTE, 60 * MINUTE, 8 * 60 * MINUTE, 24 * 60 * MINUTE, 7 * 24 * 60 * MINUTE] as const;
export const SHARE_MAX_LENGTH_MS = 7 * 24 * 60 * MINUTE;
export const SHARE_TOLERANCE_MS = MINUTE;
