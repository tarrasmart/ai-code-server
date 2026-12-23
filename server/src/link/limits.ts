// Limits of signalling rooms, relay sessions and wake pushes.
// These are hard ceilings in our own code; the Free plan never bills, it stops.
import { DO_GB_PER_OBJECT, DO_GB_S_PER_DAY } from "../quota/caps";

const MINUTE = 60_000;

/** Largest signalling text frame, in UTF-8 bytes. */
export const SIGNAL_MAX_FRAME_BYTES = 16 * 1024;
/** Signalling text frames per socket per minute. */
export const SIGNAL_RATE_LIMIT = 60;
export const SIGNAL_RATE_WINDOW_MS = MINUTE;
/**
 * `answer` envelopes one socket may send to one recipient in a rate window. The shipped
 * clients answer each offer once: an opener offers at most 6 times a minute (reconnect after 1, 2, 4, 8, 16 and 30 s:
 * `ReconnectDelay` in the connector, the same waits in the app) plus one upgrade offer a minute per relayed connection, and a
 * device that wakes fetches up to [PENDING_MAX_PER_DEVICE] kept offers at once and answers each. 48 covers both.
 */
export const SIGNAL_ANSWERS_PER_PEER = 48;
/**
 * Recipients one socket's per-minute answer count keeps, by full device ID; a new one past
 * it is `rate_limited`. A socket answers only the room's recipients: at most 9 other devices of an account, or the
 * sharing device, 5 members and 10 live requesters of a share, so 24 is never reached honestly.
 */
export const SIGNAL_ANSWER_KEYS = 24;
/** A room tells the global budget of its `answer` envelopes at most this often (and at its last close). */
export const SIGNAL_ATTEMPTS_FLUSH_MS = MINUTE;
/** An undelivered envelope is kept at most 10 minutes. */
export const PENDING_TTL_MS = 10 * MINUTE;
/** Envelopes kept for one absent device of a room; more answer `rate_limited` (bounds Durable Object storage). */
export const PENDING_MAX_PER_DEVICE = 32;
/**
 * Expired kept envelopes are swept on 5-minute boundaries, not one alarm per envelope, so a room's alarm
 * writes at most 2 rows per 5 minutes however many envelopes it keeps; an expired envelope is never
 * delivered (`pendingFor` reads the expiry) and is deleted at most 5 minutes after it.
 */
export const PENDING_SWEEP_MS = 5 * 60_000;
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
 * join unless the request was approved by then, and its time, bytes and frames never count on the sharing account.
 */
export const RELAY_HANDSHAKE_MS = 2 * MINUTE;
/**
 * Bytes each side of a handshake relay may send before the request is approved: 64 KiB each way, one Noise handshake
 * and its first transport frames with room to spare. Past it the session closes
 * `4429 handshake_cap` unless the request was approved by then.
 */
export const RELAY_HANDSHAKE_BYTES = 64 * 1024;
/**
 * Frames each side of a handshake relay may send before the request is approved: a Noise handshake and its
 * first transport frames are a few tens. Bytes alone did not bound it (0-byte frames count no byte, and a 0-byte frame
 * now closes the session). Also the most frames held while D1 is asked whether the request was approved.
 */
export const RELAY_HANDSHAKE_FRAMES = 256;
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
/**
 * Relay frames per paying account per UTC day, every session it pays for together (half on a
 * trial). 100,000 frames are 5,000 billed Durable Object requests, a twentieth of the free day, so one
 * account can never spend the shared allowance; an hour of batched terminal output is about 72,000.
 */
export const RELAY_DAY_FRAMES = 100_000;
export const RELAY_TRIAL_FRAMES = RELAY_DAY_FRAMES / 2;
/**
 * Relay sessions one paying account may have open at once (16; it
 * was 2): its own device pairs and its shares' approved members together, room for 3 own pairs, two shares of 5 members
 * and a third phone pair; a further ticket is `429 relay_busy`, unless a place's session never paired (it gives the
 * place up) or its device pair holds a place: then it takes the pair's oldest place and that session closes.
 * The day's frames ([RELAY_DAY_FRAMES]) are the real bound on cost.
 */
export const RELAY_MAX_OPEN_PER_PAYER = 16;
/**
 * Places one device pair may hold: all 16 of its payer (the 16 bound abuse). The shipped
 * clients open one relay per connection, so a terminal and several `tarra-code send` jobs of one pair overlap.
 */
export const RELAY_MAX_OPEN_PER_PAIR = 16;
/** When the places are full, at most this many unrenewed places are asked whether their session ever paired. */
export const RELAY_RELEASE_TRIES = 4;
/**
 * An unrenewed place younger than this is never asked to give up: its answerer may still be waking or
 * connecting (tickets live 60 s). A place nobody joined after 20 s is the dead one a new claim frees.
 */
export const RELAY_RELEASE_GRACE_MS = 20_000;
/** Handshake relays (to a share requester not yet approved) one share may have open at once, apart from the 12. */
export const RELAY_HANDSHAKE_MAX_OPEN_PER_SHARE = 4;
/**
 * How long a session's place among the open ones is held without news: the ticket's minute plus one tick and room to
 * spare. A session renews it at each report and gives it back at its end, so a session that died silently frees its
 * place within this time.
 */
export const RELAY_OPEN_HOLD_MS = 150_000;
/** A session also reports its use after this many frames, so the account's day and the global budget hear of a burst at once. */
export const RELAY_REPORT_FRAMES = 1_000;
/**
 * Frames a session forwards past what its last report told the payer's day. Further frames wait, in
 * order, until the report in flight answers, so a burst over the payer's 16 sessions passes the day's frames by at most
 * 16 x 2,000. An honest burst never waits long: a report takes milliseconds.
 */
export const RELAY_UNREPORTED_FRAMES = 2_000;
/**
 * The waits before the second and third try of a failed report; 12 s in all, under both clients'
 * 45 s heartbeat (`secure.go:30` in the connector, the same in the app), so a short error of the budget object costs no reconnect.
 */
export const RELAY_REPORT_RETRY_MS = [2_000, 10_000] as const;
/** Reports that may fail in a row before the session closes `1001 report_behind`. */
export const RELAY_REPORT_FAILURES = 3;
/** Frames and bytes that may wait for a report; past either the session closes `1001` and the client reconnects. */
export const RELAY_BACKLOG_FRAMES = 4_096;
export const RELAY_BACKLOG_BYTES = 8 * 1024 * 1024;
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
 * Live join requests one share holds at once from other accounts: a leaked invite link with many
 * accounts prompts the sharer at most this often per 2 minutes.
 */
export const SHARE_MAX_PENDING_PER_SHARE = 10;
/** The lengths a share may have; a stated expiry must match one within a minute. */
export const SHARE_LENGTHS_MS = [15 * MINUTE, 60 * MINUTE, 8 * 60 * MINUTE, 24 * 60 * MINUTE, 7 * 24 * 60 * MINUTE] as const;
export const SHARE_MAX_LENGTH_MS = 7 * 24 * 60 * MINUTE;
export const SHARE_TOLERANCE_MS = MINUTE;
