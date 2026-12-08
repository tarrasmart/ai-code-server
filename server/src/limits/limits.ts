// Rate limits of (defaults, tuned in OPERATIONS). Errors never echo input.
import { requireKeyring } from "../crypto/keyring";
import { concat, toBase64Url, utf8 } from "../crypto/encoding";
import type { Env } from "../env";
import { ApiError } from "../http/errors";
import { addUsage } from "../link/usage";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Route 24's hourly ceiling on Play Developer API calls, both pools together (RR-11). */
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
   * Route 1 per Google account, counted after the ID token (and App Check) verified, every client together: 20 per
   * hour. Up to 10 listed devices refresh about hourly, plus the connector, the web page and retries.
   */
  sessionAccount: { limit: 20, windowMs: HOUR, persist: true },
  /** `POST /v1/device/challenge`: 60 per hour per IP and device ID together, memory only as every IP scope. */
  challenge: { limit: 60, windowMs: HOUR, persist: false },
  /** `POST /v1/device/token` before any check: 60 per hour per IP and device ID together. */
  deviceTokenIp: { limit: 60, windowMs: HOUR, persist: false },
  /** `POST /v1/device/token` after the identity key's signature verified: 60 per hour per device ID. */
  deviceToken: { limit: 60, windowMs: HOUR, persist: true },
  /** Wake pushes: 30 per hour per target device, from route 14 and from rooms alike. */
  wake: { limit: 30, windowMs: HOUR, persist: true },
  /** Pairing rooms: 10 per hour per account. */
  pairing: { limit: 10, windowMs: HOUR, persist: true },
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
   * /48 holds many phones; purchase checks are rare, so 600 an hour leaves room for them (OPERATIONS tuning row).
   */
  verifyIp48: { limit: 600, windowMs: HOUR, persist: false },
  /**
   * Calls route 24 makes to the Play Developer API for callers without an account, the whole Worker together: a quarter
   * of the 2,000-an-hour ceiling (RR-11). Play's default quota is 200,000 a day
   * (about 8,300 an hour); the ceiling keeps most of it for the daily re-check Cron and real purchases, and rotating
   * callers without an account can spend only this share, never the signed-in pool.
   */
  playCallsAnonymous: { limit: PLAY_CALL_CEILING / 4, windowMs: HOUR, persist: true },
  /**
   * Route 24 without a valid App Check token, per IP (IPv4 or IPv6 /64): 10 per hour. Some real phones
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
   * Play calls of route 24 without a valid App Check token, the whole Worker together: 100 per hour, a twentieth of the
   * ceiling and taken before the anonymous or signed-in pool, so unattested callers never spend more of either.
   */
  playCallsUnattested: { limit: PLAY_CALL_CEILING / 20, windowMs: HOUR, persist: true },
  /** The rest of the ceiling, for calls carrying a signed-in account session, the whole Worker together. */
  playCallsSigned: { limit: PLAY_CALL_CEILING - PLAY_CALL_CEILING / 4, windowMs: HOUR, persist: true },
  /**
   * Route 24 Play calls of one signed-in account: 20 per hour, the `verify` budget of one install, so
   * one account never spends the signed-in pool for the others.
   */
  playCallsAccount: { limit: 20, windowMs: HOUR, persist: true },
  /** `POST /v1/devices/reset` ("Start over"): once per UTC day per account. */
  reset: { limit: 1, windowMs: DAY, persist: true },
  /** `POST /v1/milestones`: 20 per UTC day per IP, memory only (the route stores no IP). */
  milestones: { limit: 20, windowMs: DAY, persist: false },
} as const;

export type Scope = keyof typeof SCOPES;

/**
 * Scopes whose `429` answers are counted per UTC day in `usage_daily` (`limited_<scope>`), numbers only: the Worker has
 * no monitoring service and its logs are off in production, so the weekly check reads these to tune route 24's limits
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
]);

/** "Every other authenticated route": 120 per minute per account, through the Workers rate-limiting binding. */
export const ACCOUNT_LIMIT_PER_MINUTE = 120;

/** The one subject of each Worker-wide Play call pool (`playCallsAnonymous`, `playCallsSigned`). */
export const PLAY_CALLS_SUBJECT = "all";

/**
 * The part of an address that names one caller: an IPv4 address whole, an IPv6 address by its /64, since one line or
 * phone holds a whole /64 and picks a new address in it at will (RR-11). An IPv4-mapped IPv6 address is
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

async function enforce(env: Env, scope: Scope, subject: string): Promise<void> {
  const rule = SCOPES[scope];
  const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`${scope}:${subject}`));
  const result = await stub.hit(scope, rule.limit, rule.windowMs, rule.persist);
  if (!result.ok) {
    if (COUNTED.has(scope)) {
      await addUsage(env.DB, { [`limited_${scope}`]: 1 });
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
 * Routes 5 and 6 before any check: the bucket is the caller's IP and the named device ID together, so junk from one
 * address never spends what the device's own address may use. Memory only, as every IP-keyed scope.
 */
export async function limitByIpAndDevice(env: Env, scope: "challenge" | "deviceTokenIp", request: Request, deviceId: string): Promise<void> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  await enforce(env, scope, `${await ipSubject(env, ip)}:${deviceId}`);
}

/** Route 6 once the identity key's signature verified: only the key holder spends this bucket. */
export function limitVerifiedDevice(env: Env, deviceId: string): Promise<void> {
  return enforce(env, "deviceToken", deviceId);
}

/** Route 1 per Google account (the `fuid_hash`), counted after the ID token verified. */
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

/**
 * Route 24 without a valid App Check token: the caller's address gets a small bucket, before any other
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

/** The Worker-wide Play call pool of unattested route 24 calls, taken before [limitPlayCalls]. */
export function limitPlayCallsUnattested(env: Env): Promise<void> {
  return enforce(env, "playCallsUnattested", PLAY_CALLS_SUBJECT);
}

/**
 * Route 24's Play calls, counted before each call (RR-11). A signed-in caller spends its own
 * account's bucket, then the signed-in pool; a caller without an account spends the anonymous pool, a quarter of the
 * ceiling, so a flood of calls without an account never blocks a signed-in purchase.
 */
export async function limitPlayCalls(env: Env, accountId: string | undefined): Promise<void> {
  if (accountId === undefined) {
    await enforce(env, "playCallsAnonymous", PLAY_CALLS_SUBJECT);
    return;
  }
  await enforce(env, "playCallsAccount", accountId);
  await enforce(env, "playCallsSigned", PLAY_CALLS_SUBJECT);
}

/** Wake pushes to one device (`POST /v1/wake` and room `send` with `wake`). */
export function limitWake(env: Env, deviceId: string): Promise<void> {
  return enforce(env, "wake", deviceId);
}

/** Pairing rooms created by one account. */
export function limitPairing(env: Env, accountId: string): Promise<void> {
  return enforce(env, "pairing", accountId);
}

/** Start over requests of one account. */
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
