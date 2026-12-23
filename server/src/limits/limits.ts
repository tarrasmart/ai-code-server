// Rate limits of every API route, with defaults tuned from measured traffic. Errors never echo input.
import { requireKeyring } from "../crypto/keyring";
import { concat, toBase64Url, utf8 } from "../crypto/encoding";
import type { Env } from "../env";
import { ApiError } from "../http/errors";
import { addUsage } from "../link/usage";
import { countRows } from "./d1-rows";
import { RATE_FLUSH_MS, RATE_FLUSH_SLOW_MS } from "./rate-limiter";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** `POST /v1/purchases/verify`'s hourly ceiling on Play Developer API calls, both pools together. */
export const PLAY_CALL_CEILING = 2000;

export const SCOPES = {
  /**
   * `POST /v1/account/session` from the app: 300 per hour per IP. Indonesian carriers put many phones behind one
   * address (carrier NAT) and an app session lasts 1 h, so each active phone signs in about once an hour; 300 fits
   * 300 active phones on one address and still bounds unauthenticated work.
   */
  session: { limit: 300, windowMs: HOUR, persist: false },
  /** The same route from the desktop connector: 60 per hour per IP (home broadband is carrier NAT too). */
  sessionConnector: { limit: 60, windowMs: HOUR, persist: false },
  /** The same route from the web deletion page, which sends no App Check token: 60 per hour per IP. */
  sessionWeb: { limit: 60, windowMs: HOUR, persist: false },
  /**
   * `POST /v1/account/session` per Google account, counted after the ID token (and App Check) verified, every client together: 20 per
   * hour. Up to 10 listed devices refresh about hourly, plus the connector, the web page and retries.
   */
  sessionAccount: { limit: 20, windowMs: HOUR, persist: true },
  /** `POST /v1/device/challenge`: 60 per hour per IP and device ID together, memory only as every IP scope. */
  challenge: { limit: 60, windowMs: HOUR, persist: false },
  /** `POST /v1/device/token` before any check: 60 per hour per IP and device ID together. */
  deviceTokenIp: { limit: 60, windowMs: HOUR, persist: false },
  /**
   * `POST /v1/device/token` after the identity key's signature verified: 60 per hour per device ID, counted with
   * [deviceTokenAccount] in one object of the account ([limitVerifiedDevice]).
   */
  deviceToken: { limit: 60, windowMs: HOUR, persist: true },
  /**
   * Device tokens of all an account's devices, 6,500 per UTC day. Design point: ten
   * always-on devices renewing hourly 240, a runtime start per wake that finds the process gone (at most the 5,760
   * wakes the hourly buckets pass at the design point since the wake hour is 120) and the CLI (`tarra-code`, a
   * token per run, about 200): 6,200, so 6,500 is 1x of it. Its rows written stay one per 60 s however many tokens it
   * counts; it bounds the account's rows written however many device rows it holds.
   */
  deviceTokenAccount: { limit: 6_500, windowMs: DAY, persist: true },
  /**
   * Wake pushes: 240 per hour per target device, from the account's own room and `POST /v1/wake` (it was
   * 120, and 30 before that). The shipped connector wakes every phone and tablet for each `stop`, each
   * `notification` hook (the permission prompt and the "waiting for input" notice about a minute after an unanswered
   * `stop`) and each approval, coalesced only within 10 s per session, and the app host does the same per Needs you and
   * Done: 1.5 to 2 wakes a turn, so 6 sessions ending a turn every 3 minutes ask 180 to 240 an hour. FCM itself is free.
   */
  wake: { limit: 240, windowMs: HOUR, persist: true },
  /**
   * Wakes asked in one share room to one device, 30 per hour, in place of the device's own [wake]
   * hour, so a share's members or a requester never spend the hour the device's own computer and phones use. Five members
   * reconnecting every 25 minutes ask about 12 an hour.
   */
  wakeShareHour: { limit: 30, windowMs: HOUR, persist: true },
  /**
   * Wake pushes to all devices of one account from its own account room and `POST /v1/wake`,
   * 12,000 per UTC day, counted with [wake] in one object. Design point: the connector wakes every phone and tablet
   * once per session in 10 s (`run.go` `wake`, from every `stop` and `notification` hook and approval): 6 sessions
   * ending a turn every 3 minutes for 16 hours raise 1.5 to 2 wakes a turn, to 3 phones and tablets 8,640 to 11,520,
   * which the device buckets ([wake], 240 an hour) pass in full; 12,000 is 1x of the upper count, so the day does not
   * refuse before the hours. Its rows written stay one per 60 s however many wakes it counts.
   */
  wakeAccount: { limit: 12_000, windowMs: DAY, persist: true },
  /**
   * Wakes asked in one share room (its members' and requesters' `POST /v1/wake` and `send` with `wake`),
   * per UTC day, never the target account's [wakeAccount]: five members reconnecting every 25 minutes all day wake an
   * absent sharing device at most 5 x 58 = 290 times, 600 keeps a 2x margin.
   */
  wakeShare: { limit: 600, windowMs: DAY, persist: true },
  /** Wakes asked in all share rooms to one account's devices, per UTC day: two such shares, 2x. */
  wakeShares: { limit: 1_200, windowMs: DAY, persist: true },
  /** Pairing rooms: 10 per hour per account. */
  pairing: { limit: 10, windowMs: HOUR, persist: true },
  /** Pairing rooms of one account, 30 per UTC day, counted with [pairing] in one object. */
  pairingDay: { limit: 30, windowMs: DAY, persist: true },
  /**
   * `POST /v1/purchases/state` per IP (IPv4 or IPv6 /64): 60 per hour. A phone asks it once per purchase Play stopped
   * listing, then about a held one at most once an hour; carrier NAT puts many phones on one address.
   */
  purchaseStateIp: { limit: 60, windowMs: HOUR, persist: false },
  /**
   * The same per stored purchase-token hash: 96 per UTC-day window, spent only for a hash the Worker holds a row for.
   * A phone asks about a held purchase at most once an hour for the hold's day (25 asks), so four phones
   * on one Google account fit; at 24 a day one busy phone ran out and its hold ended on 429s, not on the refund.
   */
  purchaseState: { limit: 96, windowMs: DAY, persist: true },
  /** `POST /v1/purchases/verify`: 20 per hour per install, or per purchase-token hash without one. */
  verify: { limit: 20, windowMs: HOUR, persist: true },
  /**
   * `POST /v1/purchases/verify` per IP, after App Check: 120 per hour. The install hash is the caller's choice, so it
   * never keys the limit alone; a purchase check is rare (buy, restore, the periodic re-check) next to sign-in.
   */
  verifyIp: { limit: 120, windowMs: HOUR, persist: false },
  /**
   * The same route per IPv6 /48, around the /64 bucket: 600 per hour. One home line or phone
   * holds a /64 but often a /56 (256 /64s) and some a /48, so rotating /64s of one line meets this bucket. A carrier
   * /48 holds many phones; purchase checks are rare, so 600 an hour leaves room for them.
   */
  verifyIp48: { limit: 600, windowMs: HOUR, persist: false },
  /**
   * Calls `POST /v1/purchases/verify` makes to the Play Developer API for callers without an account, the whole Worker together: a quarter
   * of the 2,000-an-hour ceiling. Play's default quota is 200,000 a day
   * (about 8,300 an hour); the ceiling keeps most of it for the daily re-check Cron and real purchases, and rotating
   * callers without an account can spend only this share, never the signed-in pool.
   */
  playCallsAnonymous: { limit: PLAY_CALL_CEILING / 4, windowMs: HOUR, persist: true },
  /**
   * `POST /v1/purchases/verify` without a valid App Check token, per IP (IPv4 or IPv6 /64): 10 per hour. Some real phones
   * cannot get a token (old Play services, custom ROMs); Play's own answer about the purchase token still decides the
   * plan, so the check goes on, on a tenth of `verifyIp`.
   */
  verifyUnattestedIp: { limit: 10, windowMs: HOUR, persist: false },
  /**
   * The same per purchase-token hash: 12 per UTC-day window. The app checks an unconfirmed purchase at start, on return
   * and after 1 min, 5 min, 30 min, 2 h and then every 6 h; 12 a day covers that for one buyer.
   */
  verifyUnattestedToken: { limit: 12, windowMs: DAY, persist: true },
  /**
   * Play calls of `POST /v1/purchases/verify` without a valid App Check token, the whole Worker together: 100 per hour, a twentieth of the
   * ceiling and taken before the anonymous or signed-in pool, so unattested callers never spend more of either.
   */
  playCallsUnattested: { limit: PLAY_CALL_CEILING / 20, windowMs: HOUR, persist: true },
  /** The rest of the ceiling, for calls carrying a signed-in account session, the whole Worker together. */
  playCallsSigned: { limit: PLAY_CALL_CEILING - PLAY_CALL_CEILING / 4, windowMs: HOUR, persist: true },
  /**
   * `POST /v1/purchases/verify` Play calls of one signed-in account: 20 per hour, the `verify` budget of one install, so
   * one account never spends the signed-in pool for the others.
   */
  playCallsAccount: { limit: 20, windowMs: HOUR, persist: true },
  /**
   * Play calls of one install (the App Check instance hash, or the purchase-token hash without it):
   * 10 an hour and 30 a UTC day, so a phone that re-verifies at every return (at most once a minute) leaves the
   * account's other phones half its hour and its day; an honest phone asks about 5 a day (the daily check, a purchase,
   * a Restore, renewal changes).
   */
  playCallsDevice: { limit: 10, windowMs: HOUR, persist: true },
  playCallsDeviceDay: { limit: 30, windowMs: DAY, persist: true },
  /** `POST /v1/devices/reset` ("Start over"): once per UTC day per account (`POST /v1/devices/reset`). */
  reset: { limit: 1, windowMs: DAY, persist: true },
  /**
   * New devices registered by one account (`POST /v1/devices/register`), 50 per UTC day: above the 30 counted rows
   * and 10 guest computers an account may fill at once, and far above reinstalls and "Make new keys". It bounds what
   * refused registrations may read as well as the rows they add.
   */
  register: { limit: 50, windowMs: DAY, persist: true },
  /**
   * D1 rows one account may read in a UTC day through the routes whose reads grow with what
   * it holds: `GET /v1/devices` spends the entries a read can return before it reads (a read from 0 costs the chain's length, at
   * most 1,010; a read at the head costs nothing), `GET /v1/shares`, `GET /v1/entitlement` and `GET /v1/account/phones` the rows they really read, after a check that
   * the bucket is not spent. 40,000 is about 40 reads of a full chain a day; an account's devices catch up by a few
   * entries after each change, and a list of shares or phones reads a few tens of rows.
   */
  accountReads: { limit: 40_000, windowMs: DAY, persist: true },
  /**
   * `GET /v1/account/export`, 3 per UTC day per account, app and web page together: each reads up
   * to about 2,900 rows (account/export.ts), and a person exports on a tap.
   */
  export: { limit: 3, windowMs: DAY, persist: true },
  /**
   * Device-list appends of one account (`POST /v1/devices`), any chain, 200 per UTC day: a day of pairing ten
   * devices, renames and key renewals is a few tens. A `remove` (`POST /v1/devices/revoke`) is not counted: it always goes through
   * One per listed device.
   */
  listAppends: { limit: 200, windowMs: DAY, persist: true },
  /** Shares one account creates (`POST /v1/shares`), 50 per UTC day; it holds at most 20 at once. */
  shareCreates: { limit: 50, windowMs: DAY, persist: true },
  /** `POST /v1/shares/:id/join` writes of one account (a live request asked again rewrites its row). */
  shareJoins: { limit: 50, windowMs: DAY, persist: true },
  /**
   * `POST /v1/relay` tickets one account asks in its own account room, or itself as a share member,
   * 450 per UTC day, checked before any other Durable Object call of the route. A shipped
   * connection that keeps failing asks at most 25 tickets in its 10-minute reconnect window (1, 2, 4, 8, 16, then every
   * 30 s, in the app and in the connector's `ReconnectDelay`); an honest heavy day (three pairs dropping every 5 minutes for 12
   * hours) asks 432. 450 (1,000 before), so one account's worst day of Durable Object rows written stays at or under 15 %
   * of the Free plan's 100,000 over all scopes. A share-room ticket the sharing device asks never spends it
   * ([SHARE_TICKETS]).
   */
  relayTickets: { limit: 450, windowMs: DAY, persist: true },
  /**
   * Writes of one device's push token (`PUT /v1/devices/push`), 50 per UTC day. A call with the token already stored
   * and refreshed within the day writes nothing and spends nothing; the app sends its token at start and when FCM
   * renews it.
   */
  pushWrites: { limit: 50, windowMs: DAY, persist: true },
  /** Push-token writes of one account, all its devices together, 100 per UTC day (300 D1 rows). */
  pushWritesAccount: { limit: 100, windowMs: DAY, persist: true },
  /**
   * Play calls of one signed-in account, 200 per UTC day, counted with [playCallsAccount] and
   * the install's buckets in one object: 4 phones at about 5 a day, one of them looping to its 30, has a margin over 4x.
   */
  playCallsAccountDay: { limit: 200, windowMs: DAY, persist: true },
  /**
   * Signalling envelopes kept in the account's own room for a device that is not connected
   * 6,000 per UTC day. Design point: a phone host sends each other phone and tablet not
   * viewing the session an `attention` envelope with `wake` per Needs you or Done (`LinkSessions.attention`, at most one
   * per device and session in 10 s): 6 sessions ending a turn every 3 minutes for 16 hours to 3 absent devices keep
   * 5,760, so 6,000 is 1x of it (the design point is already extreme); a kept `attention` replaces the live one of the
   * same sender and device in place, so a device that stays away holds one. Counted only for an envelope actually kept (after the full-queue check); past it a
   * `send` to an absent device answers `error` `rate_limited`, as a full pending queue does; a device that is
   * connected still gets every envelope at once.
   */
  keptEnvelopes: { limit: 6_000, windowMs: DAY, persist: true },
  /**
   * Envelopes kept in one share room, per UTC day, never the sharer's [keptEnvelopes]: five members
   * reconnecting every 25 minutes all day to an absent sharing device keep at most 290 offers, 600 keeps a 2x margin.
   */
  keptShare: { limit: 600, windowMs: DAY, persist: true },
  /** Envelopes kept in all share rooms of one sharer, per UTC day: two such shares, 2x. */
  keptShares: { limit: 1_200, windowMs: DAY, persist: true },
  /** `POST /v1/milestones`: 20 per UTC day per IP, memory only (the route stores no IP). */
  milestones: { limit: 20, windowMs: DAY, persist: false },
} as const;

export type Scope = keyof typeof SCOPES;

/**
 * Scopes whose `429` answers are counted per UTC day in `usage_daily` (`limited_<scope>`), numbers only, once per
 * subject and window (the window's first refusal ; a reloaded limiter object may count it again): the Worker has
 * no monitoring service and its logs are off in production, so the weekly check reads these to tune `POST /v1/purchases/verify`'s limits
 */
const COUNTED: ReadonlySet<Scope> = new Set<Scope>([
  "verify",
  "verifyIp",
  "verifyIp48",
  "verifyUnattestedIp",
  "verifyUnattestedToken",
  "playCallsAnonymous",
  "playCallsSigned",
  "playCallsAccount",
  "playCallsUnattested",
  // The day buckets of honest use; a refusal is counted once per subject and window, so the quota watch
  // sees any honest account reaching them.
  "deviceTokenAccount",
  "wakeAccount",
  "wakeShare",
  "wakeShares",
  "keptEnvelopes",
  "keptShare",
  "keptShares",
  "playCallsDevice",
  "playCallsDeviceDay",
  "playCallsAccountDay",
  // The device hours of wakes, own and per share, so an hour spent at the design point shows.
  "wake",
  "wakeShareHour",
]);

/** "Every other authenticated route": 120 per minute per account, through the Workers rate-limiting binding. */
export const ACCOUNT_LIMIT_PER_MINUTE = 120;

/** The one subject of each Worker-wide Play call pool (`playCallsAnonymous`, `playCallsSigned`). */
export const PLAY_CALLS_SUBJECT = "all";

/**
 * The part of an address that names one caller: an IPv4 address whole, an IPv6 address by its /64, since one line or
 * phone holds a whole /64 and picks a new address in it at will. An IPv4-mapped IPv6 address is
 * its IPv4 address. Anything else (the local runs' "local") stays as it is.
 */
export function ipPrefix(ip: string): string {
  const value = ip.trim().toLowerCase().split("%")[0] as string;
  if (!value.includes(":")) {
    return value;
  }
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
  const groups = expandIpv6(dotted === null ? value : `${dotted[1]}0:0`);
  if (groups === null) {
    return value;
  }
  if (dotted !== null && groups.slice(0, 6).join(",") === "0,0,0,0,0,65535") {
    return dotted[2] as string;
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

/**
 * The /48 an IPv6 address belongs to (`2001:db8:1::/48`), or null for IPv4, an IPv4-mapped address and anything that
 * is not an address.
 */
export function ipv6Prefix48(ip: string): string | null {
  const one = ipPrefix(ip);
  if (!one.endsWith("::/64")) {
    return null;
  }
  return `${one.split(":").slice(0, 3).join(":")}::/48`;
}

/** The eight 16-bit groups of an IPv6 address in text, or null when it is not one. */
function expandIpv6(text: string): number[] | null {
  const halves = text.split("::");
  if (halves.length > 2) {
    return null;
  }
  const part = (s: string | undefined): string[] => (s === undefined || s.length === 0 ? [] : s.split(":"));
  const head = part(halves[0]);
  const tail = part(halves[1]);
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) {
    return null;
  }
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (!all.every((g) => /^[0-9a-f]{1,4}$/.test(g))) {
    return null;
  }
  return all.map((g) => Number.parseInt(g, 16));
}

/** The IP as a keyed hash of its [ipPrefix], so not even an object name carries the address. */
export async function ipSubject(env: Env, ip: string): Promise<string> {
  return prefixSubject(env, ipPrefix(ip));
}

/** A keyed hash of an address prefix in text, as [ipSubject] makes it. */
export async function prefixSubject(env: Env, prefix: string): Promise<string> {
  const [key] = requireKeyring(env.CHALLENGE_KEY, "CHALLENGE_KEY");
  if (key === undefined) {
    throw new ApiError("internal");
  }
  const k = await crypto.subtle.importKey("raw", key.bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const tag = await crypto.subtle.sign("HMAC", k, concat(utf8("tarra-code/rate-ip/v1"), new Uint8Array([0]), utf8(prefix)));
  return toBase64Url(new Uint8Array(tag).subarray(0, 16));
}

async function enforce(env: Env, scope: Scope, subject: string, cost = 1): Promise<void> {
  const rule = SCOPES[scope];
  const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`${scope}:${subject}`));
  const result = await stub.hit(scope, rule.limit, rule.windowMs, rule.persist, cost);
  if (!result.ok) {
    // The window's first refusal per subject only, so refused calls write no D1 row each.
    if (COUNTED.has(scope) && result.firstRefusal !== false) {
      await addUsage(env.DB, { [`limited_${scope}`]: 1 });
    }
    throw new ApiError("rate_limited", result.retryAfterMs);
  }
}

/**
 * Several buckets of one subject in one object and one stored row: each item names a scope of
 * [SCOPES] and its key in the row; a scope shorter than a day is counted per its own window. All or nothing; a refusal
 * of a scope in [COUNTED] is counted as [enforce] does.
 */
async function enforceMany(
  env: Env,
  object: string,
  items: { scope: Scope; key: string }[],
  flushMs = RATE_FLUSH_MS,
): Promise<void> {
  const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(object));
  const result = await stub.hitMany(
    object.split(":")[0] as string,
    DAY,
    items.map((i) => {
      const rule = SCOPES[i.scope];
      // The scope names the item's first-refusal mark, so each scope's first refusal of the day counts.
      return rule.windowMs === DAY
        ? { key: i.key, limit: rule.limit, mark: i.scope }
        : { key: i.key, limit: rule.limit, windowMs: rule.windowMs, mark: i.scope };
    }),
    flushMs,
  );
  if (!result.ok) {
    // The bucket that refused, so the quota watch names the right one.
    const refused = items.find((i) => i.key === result.refusedKey);
    const counted = refused !== undefined && COUNTED.has(refused.scope) ? refused : undefined;
    if (counted !== undefined && result.firstRefusal !== false) {
      await addUsage(env.DB, { [`limited_${counted.scope}`]: 1 });
    }
    throw new ApiError("rate_limited", result.retryAfterMs);
  }
}

/** Per-IP scopes. Cloudflare sets `CF-Connecting-IP`; local runs without it share one bucket. */
export async function limitByIp(env: Env, scope: "session" | "sessionConnector" | "sessionWeb" | "milestones", request: Request): Promise<void> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  await enforce(env, scope, await ipSubject(env, ip));
}

/**
 * `POST /v1/device/challenge` and `POST /v1/device/token` before any check: the bucket is the caller's IP and the named device ID together, so junk from one
 * address never spends what the device's own address may use. Memory only, as every IP-keyed scope.
 */
export async function limitByIpAndDevice(env: Env, scope: "challenge" | "deviceTokenIp", request: Request, deviceId: string): Promise<void> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  await enforce(env, scope, `${await ipSubject(env, ip)}:${deviceId}`);
}

/** `POST /v1/device/token` once the identity key's signature verified: only the key holder spends this bucket. */
export function limitVerifiedDevice(env: Env, accountId: string, deviceId: string): Promise<void> {
  // The device's 60 an hour and the account's day together, one row per write.
  return enforceMany(
    env,
    `deviceToken:${accountId}`,
    [
      { scope: "deviceToken", key: `d:${deviceId}` },
      { scope: "deviceTokenAccount", key: "a" },
    ],
    RATE_FLUSH_SLOW_MS,
  );
}

/** `POST /v1/account/session` per Google account (the `fuid_hash`), counted after the ID token verified. */
export function limitSessionAccount(env: Env, fuidHash: string): Promise<void> {
  return enforce(env, "sessionAccount", fuidHash);
}

/** Purchase checks per IP: per IPv4 address or IPv6 /64, and per IPv6 /48 around it. */
export async function limitVerifyIp(env: Env, request: Request): Promise<void> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  // The narrow bucket first: one /64 that floods stops there and never spends its /48's share.
  await enforce(env, "verifyIp", await ipSubject(env, ip));
  const wide = ipv6Prefix48(ip);
  if (wide !== null) {
    await enforce(env, "verifyIp48", await prefixSubject(env, wide));
  }
}

/** `POST /v1/purchases/state` per IP, before any read. */
export async function limitPurchaseStateIp(env: Env, request: Request): Promise<void> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  await enforce(env, "purchaseStateIp", await ipSubject(env, ip));
}

/** `POST /v1/purchases/state` per stored purchase-token hash, after the IP bucket and only for a row that exists. */
export function limitPurchaseStateToken(env: Env, tokenHash: string): Promise<void> {
  return enforce(env, "purchaseState", tokenHash);
}

/**
 * `POST /v1/purchases/verify` without a valid App Check token: the caller's address gets a small bucket, before any other
 * work. Play's answer still decides the plan; this only bounds what such calls may cost.
 */
export async function limitVerifyUnattestedIp(env: Env, request: Request): Promise<void> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  await enforce(env, "verifyUnattestedIp", await ipSubject(env, ip));
}

/**
 * The same call's purchase token gets its own stored bucket, spent only after every address bucket (memory only)
 * passed, so junk from rotating addresses never writes a stored counter per random token.
 */
export function limitVerifyUnattestedToken(env: Env, tokenHash: string): Promise<void> {
  return enforce(env, "verifyUnattestedToken", tokenHash);
}

/** The Worker-wide Play call pool of unattested `POST /v1/purchases/verify` calls, taken before [limitPlayCalls]. */
export function limitPlayCallsUnattested(env: Env): Promise<void> {
  return enforce(env, "playCallsUnattested", PLAY_CALLS_SUBJECT);
}

/**
 * `POST /v1/purchases/verify`'s Play calls, counted before each call. A signed-in caller spends its own
 * account's bucket, then the signed-in pool; a caller without an account spends the anonymous pool, a quarter of the
 * ceiling, so a flood of calls without an account never blocks a signed-in purchase.
 */
export async function limitPlayCalls(env: Env, accountId: string | undefined, install = "none"): Promise<void> {
  if (accountId === undefined) {
    await enforce(env, "playCallsAnonymous", PLAY_CALLS_SUBJECT);
    return;
  }
  // The install's hour and day first, so one phone's re-check loop leaves the others room.
  await enforceMany(env, `playCallsAccount:${accountId}`, [
    { scope: "playCallsDevice", key: `d:${install}` },
    { scope: "playCallsDeviceDay", key: `e:${install}` },
    { scope: "playCallsAccount", key: "h" },
    { scope: "playCallsAccountDay", key: "a" },
  ]);
  await enforce(env, "playCallsSigned", PLAY_CALLS_SUBJECT);
}

/** Wake pushes to one device (`POST /v1/wake` and room `send` with `wake`). */
export function limitWake(env: Env, accountId: string, deviceId: string, shareId?: string): Promise<void> {
  // In the account's own room or `POST /v1/wake` the target device's 240
  // an hour and the account's day; in a share room the share's own hour for that device (30) and the share's and all
  // shares' days, never the device's own hour or the account's day; one object and row of the target's account.
  const items: { scope: Scope; key: string }[] =
    shareId === undefined
      ? [
          { scope: "wake", key: `d:${deviceId}` },
          { scope: "wakeAccount", key: "a" },
        ]
      : [
          { scope: "wakeShareHour", key: `h:${shareId}:${deviceId}` },
          { scope: "wakeShare", key: `s:${shareId}` },
          { scope: "wakeShares", key: "s" },
        ];
  return enforceMany(env, `wake:${accountId}`, items, RATE_FLUSH_SLOW_MS);
}

/** An envelope kept for an absent device, counted for the account that pays for the room. */
export function limitKeptEnvelopes(env: Env, payerAccountId: string, shareId?: string): Promise<void> {
  // The account room's day, or the share's and the sharer's shares' days, never the sharer's
  // own account room's for a share; one object and row of the paying account.
  const items: { scope: Scope; key: string }[] =
    shareId === undefined
      ? [{ scope: "keptEnvelopes", key: "a" }]
      : [
          { scope: "keptShare", key: `s:${shareId}` },
          { scope: "keptShares", key: "s" },
        ];
  return enforceMany(env, `keptEnvelopes:${payerAccountId}`, items, RATE_FLUSH_SLOW_MS);
}

/** Pairing rooms created by one account. */
export function limitPairing(env: Env, accountId: string): Promise<void> {
  // 10 an hour and 30 a day, so a day's pairing rooms and their rows stay bounded.
  return enforceMany(env, `pairing:${accountId}`, [
    { scope: "pairing", key: "h" },
    { scope: "pairingDay", key: "a" },
  ]);
}

/** New device registrations of one account (`POST /v1/devices/register`). */
export function limitRegister(env: Env, accountId: string): Promise<void> {
  return enforce(env, "register", accountId);
}

/** Device-list entries `GET /v1/devices` may return to one account, counted before the read. */
export function limitAccountReads(env: Env, accountId: string, rows: number): Promise<void> {
  return enforce(env, "accountReads", accountId, Math.max(rows, ACCOUNT_READ_MIN));
}

/**
 * The least a metered read spends of [SCOPES.accountReads], so at most 400 calls a day reach the
 * account's read bucket and its rows written stay bounded; a read of a full chain still spends its rows.
 */
export const ACCOUNT_READ_MIN = 100;

/**
 * `GET /v1/shares`, `GET /v1/entitlement` and `GET /v1/account/phones`: refused when the account's read bucket is spent, then [read] runs on a D1 handle
 * that counts rows, and the rows it read are added to the bucket, so a call costs what it read and one call can pass
 * the day's limit by its own rows only.
 */
export async function meterAccountReads<T>(
  env: Env,
  accountId: string,
  read: (db: D1Database) => Promise<T>,
): Promise<T> {
  await enforce(env, "accountReads", accountId, ACCOUNT_READ_MIN);
  const counted = countRows(env.DB);
  try {
    return await read(counted.db);
  } finally {
    const rest = counted.rowsRead() - ACCOUNT_READ_MIN;
    if (rest > 0) {
      const rule = SCOPES.accountReads;
      await env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`accountReads:${accountId}`)).hit(
        "accountReads",
        rule.limit,
        rule.windowMs,
        rule.persist,
        rest,
        true,
      );
    }
  }
}

/**
 * Push-token writes (`PUT /v1/devices/push`): the device's 50 a day, then the account's 100 a day, so a refusal
 * by the device's bucket never spends the account's.
 */
export function limitPushWrites(env: Env, accountId: string, deviceId: string): Promise<void> {
  // Both in one object of the account and one row; all or nothing, so a refusal by the device's bucket
  // still never spends the account's.
  return enforceMany(env, `pushWrites:${accountId}`, [
    { scope: "pushWrites", key: `d:${deviceId}` },
    { scope: "pushWritesAccount", key: "a" },
  ]);
}

/** Account data exports of one account (`GET /v1/account/export`). */
export function limitExport(env: Env, accountId: string): Promise<void> {
  return enforce(env, "export", accountId);
}

/** Device-list appends of one account (`POST /v1/devices`). */
export function limitListAppends(env: Env, accountId: string): Promise<void> {
  return enforce(env, "listAppends", accountId);
}

/** Shares created by one account (`POST /v1/shares`). */
export function limitShareCreates(env: Env, accountId: string): Promise<void> {
  return enforce(env, "shareCreates", accountId);
}

/**
 * Ticket buckets (`<scope>:<subject>`) whose day is spent, with the window's end: memory of this isolate only, so a
 * refused ticket after the first costs no Durable Object request here. The count only grows within a window, so the
 * memory never refuses a call the object would allow. Bounded: cleared when it holds [REFUSED_MEMORY_MAX] entries.
 */
const refusedTickets = new Map<string, number>();
const REFUSED_MEMORY_MAX = 10_000;

/** Runs a ticket bucket's `check` unless this isolate already saw `key` refused in the current window. */
async function rememberRefusal(key: string, now: number, check: () => Promise<void>): Promise<void> {
  const until = refusedTickets.get(key);
  if (until !== undefined) {
    if (until > now) {
      throw new ApiError("rate_limited", until - now);
    }
    refusedTickets.delete(key);
  }
  try {
    await check();
  } catch (e) {
    if (e instanceof ApiError && e.code === "rate_limited" && e.retryAfterMs !== undefined) {
      if (refusedTickets.size >= REFUSED_MEMORY_MAX) {
        refusedTickets.clear();
      }
      refusedTickets.set(key, now + e.retryAfterMs);
    }
    throw e;
  }
}

/** Relay tickets one account asks in its own rooms or as a share member (`POST /v1/relay`). */
export function limitRelayTickets(env: Env, accountId: string, now = Date.now()): Promise<void> {
  return rememberRefusal(`relayTickets:${accountId}`, now, () => enforce(env, "relayTickets", accountId));
}

/**
 * Share-room ticket buckets per UTC day, all kept in one `RateLimiter` object of the
 * sharing account (`shareTickets:<sharerAccountId>`, one row written per ticket). Keyed by the account the ticket is for
 * (the member or requester), never the sharer's own [SCOPES.relayTickets]. Per share, so a leaked invite link or the
 * members of one share use up only that share's part; per sharer, so one account's worst day stays bounded however many
 * shares it holds and creates (rows written over all scopes at or under 15 % of the Free plan's).
 */
export const SHARE_TICKETS = {
  /** One approved member in one share: a member's connection dropping every 5 minutes for 12 hours asks 144. */
  member: 150,
  /** All members of one share: five members reconnecting about every 25 minutes all day. */
  share: 400,
  /** All members of all shares of one sharer: two such shares (rows written). */
  sharer: 600,
  /** One requester not yet approved in one share: 3 join requests at the 3 tickets each the shipped app asks. */
  requester: 9,
  /** All requesters of one share: 5 requests through the relay, one per member place. */
  handshakeShare: 15,
  /** All requesters of all shares of one sharer: 10 requests through the relay, so one leaked invite link spends half. */
  handshakeSharer: 30,
} as const;

/**
 * A share-room ticket (`POST /v1/relay`): for an approved member its count in the share, the
 * share's and the sharer's; for a requester not yet approved (a join handshake) the same three handshake counts. One
 * call, all or nothing; past any `429 rate_limited` until 00:00 UTC.
 */
export function limitShareTickets(
  env: Env,
  t: { shareId: string; sharerAccountId: string; peerAccountId: string; handshake: boolean },
  now = Date.now(),
): Promise<void> {
  const k = SHARE_TICKETS;
  const items = t.handshake
    ? [
        { key: `h:${t.shareId}:${t.peerAccountId}`, limit: k.requester },
        { key: `h:${t.shareId}`, limit: k.handshakeShare },
        { key: "h", limit: k.handshakeSharer },
      ]
    : [
        { key: `m:${t.shareId}:${t.peerAccountId}`, limit: k.member },
        { key: `m:${t.shareId}`, limit: k.share },
        { key: "m", limit: k.sharer },
      ];
  // The memory key names the narrowest bucket, which names the other two: a refusal of the same three stays a refusal
  // until the window ends.
  return rememberRefusal(`shareTickets:${t.sharerAccountId}:${(items[0] as { key: string }).key}`, now, async () => {
    const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`shareTickets:${t.sharerAccountId}`));
    const result = await stub.hitMany("shareTickets", DAY, items);
    if (!result.ok) {
      throw new ApiError("rate_limited", result.retryAfterMs);
    }
  });
}

/** Join requests one account writes (`POST /v1/shares/:id/join`). */
export function limitShareJoins(env: Env, accountId: string): Promise<void> {
  return enforce(env, "shareJoins", accountId);
}

/** Start over requests of one account (`POST /v1/devices/reset`). */
export function limitReset(env: Env, accountId: string): Promise<void> {
  return enforce(env, "reset", accountId);
}

/** Purchase checks of one install, or of one purchase token when the app sent no install hash. */
export function limitVerify(env: Env, subject: string): Promise<void> {
  return enforce(env, "verify", subject);
}

/** 120 per minute per account (last row). The binding keeps the key in memory only. */
export async function limitByAccount(env: Env, accountId: string): Promise<void> {
  const { success } = await env.ACCOUNT_LIMIT.limit({ key: accountId });
  if (!success) {
    throw new ApiError("rate_limited", 60_000);
  }
}
