// A held Founder licence that Play no longer knows keeps its last state
// and only the voided-purchases list revokes it; the Cron runs every minute, takes renewals inside their grace first and
// confirms a paid renewal inside its 48 h grace at 10,000 live purchases; `POST /v1/device/token` reserves a new phone's place so two
// new phones at the limit never both get a `pro` claim.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { clearJwksCache } from "../src/auth/jwks";
import { parseKeyring } from "../src/crypto/keyring";
import { GUEST_IDLE_MS, phoneHolders } from "../src/devices/phones";
import { planFor } from "../src/devices/plan";
import {
  MINUTE_RECHECK_LIMIT,
  RECHECK_BACKOFF_FIRST_MS,
  RECHECK_BACKOFF_MAX_MS,
  RECHECK_LIMIT,
  recheckBackoff,
  recheckDue,
  runPurchaseChecks,
  runPurchaseRechecks,
  SAME_FAILURE_STOP,
  VOIDED_HOUR,
  VOIDED_RECHECK_LIMIT,
} from "../src/purchases/cron";
import { clearPlayCache } from "../src/purchases/play";
import { DAY_MS, HOUR_MS, nextCheckAt, RENEWAL_GRACE_MS, RENEWAL_RECHECK_MS } from "../src/purchases/state";
import { clearStatementCache } from "../src/purchases/statement";
import { EVERY_MINUTE, isHourlyRun, runCron, worker } from "../src/worker";
import { HOURLY_JOBS, PURCHASE_SLOT } from "../src/cron-jobs";
import { deviceToken, newDevice, register, registerBody, signIn } from "./accounts";
import { api, captureLogs } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { account, addDevice, type TestAccount } from "./link";
import { openStatement, type PlayMock, product, purchaseToken, servePlay, sha256Url, subscription, verify, markVoidedRead } from "./play";

let google: Google;
let play: PlayMock;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(async () => {
  clearJwksCache();
  clearPlayCache();
  clearStatementCache();
  serveGoogle(google);
  play = servePlay(google);
  // Runs after VOIDED_HOUR take no 3-day sweep; they still read the hourly voided window.
  await markVoidedRead();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const MINUTE = 60_000;

async function row(token: string): Promise<Record<string, unknown> | null> {
  return env.DB.prepare("SELECT * FROM purchases WHERE token_hash = ?").bind(await sha256Url(token)).first();
}

async function verified(token: string, answer: Record<string, unknown>, productId = "code_pro", session?: string): Promise<void> {
  play.answers.set(token, answer);
  expect((await verify(google, { productId, purchaseToken: token, ...(session !== undefined ? { session } : {}) })).status).toBe(200);
}

async function onlyDue(tokens: string[], at = 0): Promise<void> {
  await env.DB.prepare("UPDATE purchases SET next_check_at = 9000000000000").run();
  for (const t of tokens) {
    await env.DB.prepare("UPDATE purchases SET next_check_at = ? WHERE token_hash = ?").bind(at, await sha256Url(t)).run();
  }
}

/** A time that is neither the voided-list hour nor minute 0. */
function quietTime(t: number): number {
  const d = new Date(t);
  if (d.getUTCHours() === VOIDED_HOUR) {
    d.setUTCHours(VOIDED_HOUR + 2);
  }
  if (d.getUTCMinutes() === 0) {
    d.setUTCMinutes(7);
  }
  return d.getTime();
}

function hour3(): number {
  const d = new Date();
  d.setUTCHours(VOIDED_HOUR, 5, 0, 0);
  return d.getTime();
}

async function code(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

describe("a Founder licence Play answers 400, 404 or 410 about", () => {
  for (const status of [400, 404, 410]) {
    it(`keeps its last state at the Cron re-check on ${status}, confirmed as held now and asked again tomorrow`, async () => {
      const { session, accountId } = await signIn(google, `founder-kept-${status}-${crypto.randomUUID()}`);
      const token = purchaseToken();
      await verified(token, product(0, { acknowledged: true }), "code_founder", session);
      play.tokenStatus = new Map([[token, status]]);
      await onlyDue([token]);
      const at = quietTime(Date.now());
      const lines = await captureLogs(() => runPurchaseChecks(env, at));
      expect(await row(token)).toMatchObject({ play_state: "active", checked_at: at, next_check_at: at + DAY_MS, plan: "founder" });
      expect(lines).toContain(JSON.stringify({ event: "founder_unknown_to_play", code: "kept" }));
      // Device tokens carry `pro` for Founder too (`POST /v1/device/token`).
      expect(await planFor(env, accountId, Date.now())).toBe("pro");
    });
  }

  it("answers the held state to the buying phone on POST /v1/purchases/verify, naming only the account the row keeps", async () => {
    const { session } = await signIn(google, `founder-held-${crypto.randomUUID()}`);
    const token = purchaseToken();
    await verified(token, product(0, { acknowledged: true }), "code_founder", session);
    play.tokenStatus = new Map([[token, 410]]);
    const before = await row(token);
    let res: Response | undefined;
    const lines = await captureLogs(async () => {
      res = await verify(google, { productId: "code_founder", purchaseToken: token, session });
    });
    expect(res!.status).toBe(200);
    const s = await openStatement((await res!.json()) as { statement: string; sig: string; kid: string });
    expect(s).toMatchObject({ plan: "founder", playState: "active", productId: "code_founder", tokenHash: await sha256Url(token) });
    expect(typeof s.accountId).toBe("string");
    expect(lines).toContain(JSON.stringify({ event: "founder_unknown_to_play", code: "held" }));
    // Nothing written: the row is exactly as before.
    expect(await row(token)).toEqual(before);

    // Another account's session is never named.
    const other = await signIn(google, `founder-held-other-${crypto.randomUUID()}`);
    const s2 = await openStatement((await (await verify(google, { productId: "code_founder", purchaseToken: token, session: other.session })).json()) as {
      statement: string;
      sig: string;
      kid: string;
    });
    expect(s2.plan).toBe("founder");
    expect(s2).not.toHaveProperty("accountId");
  });

  it("is revoked by the daily voided-purchases read, and then stays revoked whatever Play answers", async () => {
    const { session, accountId } = await signIn(google, `founder-voided-${crypto.randomUUID()}`);
    const token = purchaseToken();
    await verified(token, product(0, { acknowledged: true }), "code_founder", session);
    play.tokenStatus = new Map([[token, 404]]);
    await onlyDue([token]);
    await runPurchaseChecks(env, quietTime(Date.now()));
    expect((await row(token))?.play_state).toBe("active");

    // The Cron reads the voided list (type=1: one-time products and subscriptions) in the run of VOIDED_HOUR.
    play.voided = [token];
    play.calls.length = 0;
    await onlyDue([]);
    await runPurchaseChecks(env, hour3());
    const voidedCall = play.calls.find((c) => c.url.includes("/purchases/voidedpurchases"));
    expect(new URL(voidedCall!.url).searchParams.get("type")).toBe("1");
    expect((await row(token))?.play_state).toBe("revoked");
    const sale = await env.DB.prepare("SELECT voided_at FROM founder_sales WHERE token_hash = ?").bind(await sha256Url(token)).first<{ voided_at: number | null }>();
    expect(sale?.voided_at).not.toBeNull();
    expect(await planFor(env, accountId, Date.now())).toBe("free");

    // `POST /v1/purchases/verify` now refuses it as Play does; a later "purchased" answer never hands it back.
    expect(await code(await verify(google, { productId: "code_founder", purchaseToken: token, session }))).toBe("play_invalid");
    play.tokenStatus = undefined;
    play.answers.set(token, product(0, { acknowledged: true }));
    const again = await openStatement((await (await verify(google, { productId: "code_founder", purchaseToken: token, session })).json()) as {
      statement: string;
      sig: string;
      kid: string;
    });
    expect([again.plan, again.playState]).toEqual(["free", "revoked"]);
  });

  it("still ends a subscription, an unacknowledged licence and a pending licence Play no longer knows", async () => {
    const [sub, unacked, pending] = [purchaseToken(), purchaseToken(), purchaseToken()];
    await verified(sub, subscription({ acknowledged: true }));
    await verified(unacked, product(0, { acknowledged: true }), "code_founder");
    await env.DB.prepare("UPDATE purchases SET acknowledged = 0 WHERE token_hash = ?").bind(await sha256Url(unacked)).run();
    await verified(pending, product(2), "code_founder");
    expect((await row(pending))?.play_state).toBe("pending");
    play.tokenStatus = new Map([sub, unacked, pending].map((t) => [t, 410]));
    await onlyDue([sub, unacked, pending]);
    await runPurchaseChecks(env, quietTime(Date.now()));
    for (const t of [sub, unacked, pending]) {
      expect((await row(t))?.play_state).toBe("expired");
    }
  });

  it("refuses on POST /v1/purchases/verify a Founder token it never held, and a held one of another product", async () => {
    const token = purchaseToken();
    play.tokenStatus = new Map([[token, 404]]);
    expect(await code(await verify(google, { productId: "code_founder", purchaseToken: token }))).toBe("play_invalid");
    const sub = purchaseToken();
    await verified(sub, subscription({ acknowledged: true }));
    play.tokenStatus = new Map([[sub, 404]]);
    expect(await code(await verify(google, { productId: "code_pro", purchaseToken: sub }))).toBe("play_invalid");
  });
});

describe("re-check capacity and order", () => {
  it("takes a renewal inside its grace before rows that were due longer", async () => {
    const [old1, old2, renewing] = [purchaseToken(), purchaseToken(), purchaseToken()];
    const now = quietTime(Date.now());
    await verified(old1, subscription({ acknowledged: true, expiry: now + 10 * DAY_MS }));
    await verified(old2, subscription({ acknowledged: true, expiry: now + 10 * DAY_MS }));
    await verified(renewing, subscription({ acknowledged: true, expiry: now + 10 * DAY_MS }));
    await onlyDue([old1, old2], 0);
    // Past its period end, inside the grace, due only now.
    await env.DB.prepare("UPDATE purchases SET period_end = ?, next_check_at = ? WHERE token_hash = ?")
      .bind(now - HOUR_MS, now - MINUTE, await sha256Url(renewing))
      .run();
    play.answers.set(renewing, subscription({ acknowledged: true, expiry: now + 30 * DAY_MS }));
    play.calls.length = 0;
    expect(await recheckDue(env, parseKeyring(env.SEAL_KEY)!, 1, now)).toBe(1);
    expect(play.calls).toHaveLength(1);
    expect(play.calls[0]!.url).toContain(encodeURIComponent(renewing));
    expect((await row(renewing))?.period_end).toBe(now + 30 * DAY_MS);
    // The others wait, oldest first, for the next run.
    play.calls.length = 0;
    expect(await recheckDue(env, parseKeyring(env.SEAL_KEY)!, 1, now)).toBe(1);
    expect(play.calls[0]!.url).toMatch(new RegExp(`${encodeURIComponent(old1)}|${encodeURIComponent(old2)}`));
  });

  it("never puts a row past its grace, or a dead state, ahead of the oldest due", async () => {
    const [oldest, pastGrace, onHold] = [purchaseToken(), purchaseToken(), purchaseToken()];
    const now = quietTime(Date.now());
    for (const t of [oldest, pastGrace, onHold]) {
      await verified(t, subscription({ acknowledged: true, expiry: now + 10 * DAY_MS }));
    }
    await onlyDue([oldest], 0);
    await env.DB.prepare("UPDATE purchases SET period_end = ?, next_check_at = ? WHERE token_hash = ?")
      .bind(now - RENEWAL_GRACE_MS - MINUTE, 5, await sha256Url(pastGrace))
      .run();
    await env.DB.prepare("UPDATE purchases SET play_state = 'on_hold', period_end = ?, next_check_at = ? WHERE token_hash = ?")
      .bind(now - HOUR_MS, 6, await sha256Url(onHold))
      .run();
    play.calls.length = 0;
    await recheckDue(env, parseKeyring(env.SEAL_KEY)!, 1, now);
    expect(play.calls[0]!.url).toContain(encodeURIComponent(oldest));
  });

  it("re-checks in the minute runs up to its limit, without the voided list or the retention step", async () => {
    const tokens = Array.from({ length: MINUTE_RECHECK_LIMIT + 4 }, () => purchaseToken());
    for (const t of tokens) {
      await verified(t, subscription({ acknowledged: true }));
    }
    const gone = purchaseToken();
    await verified(gone, subscription({ acknowledged: true }));
    const at = hour3() + 2 * MINUTE;
    await env.DB.prepare("UPDATE purchases SET play_state = 'expired', state_since = ? WHERE token_hash = ?").bind(at - 40 * DAY_MS, await sha256Url(gone)).run();
    await onlyDue(tokens);
    play.voided = [tokens[0]!];
    play.calls.length = 0;
    await runPurchaseRechecks(env, at);
    expect(play.calls).toHaveLength(MINUTE_RECHECK_LIMIT);
    expect(play.calls.some((c) => c.url.includes("voidedpurchases"))).toBe(false);
    expect(await row(gone)).not.toBeNull();
    expect((await row(tokens[0]!))?.play_state).toBe("active");
  });

  it("asks a renewal not yet seen every 10 minutes for 2 hours after its period end, then hourly until the grace ends", () => {
    const end = Date.now();
    expect(nextCheckAt("active", end, end, end + MINUTE)).toBe(end + MINUTE + RENEWAL_RECHECK_MS);
    expect(nextCheckAt("active", end, end, end + 2 * HOUR_MS - 1)).toBe(end + 2 * HOUR_MS - 1 + RENEWAL_RECHECK_MS);
    expect(nextCheckAt("trial", end, end, end + 2 * HOUR_MS)).toBe(end + 3 * HOUR_MS);
    expect(nextCheckAt("grace", end, end, end + 47 * HOUR_MS)).toBe(end + 48 * HOUR_MS);
    expect(nextCheckAt("active", end, end, end + RENEWAL_GRACE_MS)).toBe(end + RENEWAL_GRACE_MS + DAY_MS);
  });

  it("runs the hourly jobs only in the minute-0 run of the minute Cron, and every run of any other Cron", async () => {
    const top = Date.UTC(2026, 11, 7, 5, 0, 0);
    expect(isHourlyRun(EVERY_MINUTE, top)).toBe(true);
    expect(isHourlyRun(EVERY_MINUTE, top + MINUTE)).toBe(false);
    expect(isHourlyRun(EVERY_MINUTE, top + 59 * MINUTE)).toBe(false);
    expect(isHourlyRun("0 * * * *", top + 7 * MINUTE)).toBe(true);
    const ran: string[] = [];
    const hourly = [async () => void ran.push("hourly")];
    const frequent = [async () => void ran.push("frequent")];
    await runCron(env, EVERY_MINUTE, top + 7 * MINUTE, hourly, frequent);
    expect(ran).toEqual(["frequent"]);
    const handler = worker(createApp(), hourly, frequent);
    await handler.scheduled?.({ cron: EVERY_MINUTE, scheduledTime: top + 31 * MINUTE, noRetry: () => undefined } as ScheduledController, env, {} as ExecutionContext);
    expect(ran).toEqual(["frequent", "frequent"]);
  });

  it("states a per-run budget that fits 50 subrequests with the run's own reads", () => {
    // Each re-check: one Play GET, at most one acknowledgement inside the same budget, one D1 batch. The run adds its
    // due SELECT, at most two Google token calls and, in the hour's run, the jobs before it.
    expect(MINUTE_RECHECK_LIMIT * 2 + 1 + 2).toBeLessThanOrEqual(50);
    expect(RECHECK_LIMIT).toBeLessThanOrEqual(MINUTE_RECHECK_LIMIT);
    // Minutes 0 to 7 each run one hourly job; the purchase job (minute 4) reads the voided list every hour since, so
    // it re-checks [VOIDED_RECHECK_LIMIT] rows in each of its 24 runs.
    const perDay = 24 * VOIDED_RECHECK_LIMIT + 24 * (60 - HOURLY_JOBS.length) * MINUTE_RECHECK_LIMIT;
    expect(perDay).toBe(25_320);
  });
});

describe("per-row re-check backoff", () => {
  const keys = () => parseKeyring(env.SEAL_KEY)!;

  async function failures(token: string): Promise<{ next: number; failures: number; state: string; end: number | null }> {
    const r = await row(token);
    return { next: r?.next_check_at as number, failures: r?.check_failures as number, state: r?.play_state as string, end: r?.period_end as number | null };
  }

  it("waits 15 minutes after a first failure, doubling, at most 6 hours", () => {
    expect(RECHECK_BACKOFF_FIRST_MS).toBe(15 * MINUTE);
    expect(RECHECK_BACKOFF_MAX_MS).toBe(6 * HOUR_MS);
    expect([1, 2, 3, 4, 5, 6, 7, 40].map((n) => recheckBackoff(n) / MINUTE)).toEqual([15, 30, 60, 120, 240, 360, 360, 360]);
  });

  it("moves a row Play fails on alone and goes on, so a renewal behind it is confirmed inside its grace", async () => {
    const now = quietTime(Date.now());
    const [poisoned, renewing, plain] = [purchaseToken(), purchaseToken(), purchaseToken()];
    for (const t of [poisoned, renewing, plain]) {
      await verified(t, subscription({ acknowledged: true, expiry: now + 10 * DAY_MS }));
    }
    await onlyDue([plain], 10);
    // Both renewals are past their period end, inside the grace; the poisoned one is first in line.
    await env.DB.prepare("UPDATE purchases SET period_end = ?, next_check_at = 0 WHERE token_hash = ?").bind(now - 2 * HOUR_MS, await sha256Url(poisoned)).run();
    await env.DB.prepare("UPDATE purchases SET period_end = ?, next_check_at = 5 WHERE token_hash = ?").bind(now - HOUR_MS, await sha256Url(renewing)).run();
    play.tokenStatus = new Map([[poisoned, 409]]);
    play.answers.set(renewing, subscription({ acknowledged: true, expiry: now + 30 * DAY_MS }));
    play.calls.length = 0;
    const lines = await captureLogs(async () => {
      expect(await recheckDue(env, keys(), 3, now)).toBe(2);
    });
    expect(play.calls.map((c) => decodeURIComponent(c.url.split("/tokens/")[1] ?? ""))).toEqual([poisoned, renewing, plain]);
    expect(lines).toContain(JSON.stringify({ event: "renewal_unconfirmed", code: "in_grace" }));
    expect(lines).toContain(JSON.stringify({ event: "recheck_backoff", code: "status", status: 409, failures: 1 }));
    expect(await failures(poisoned)).toEqual({ next: now + 15 * MINUTE, failures: 1, state: "active", end: now - 2 * HOUR_MS });
    expect((await row(renewing))?.period_end).toBe(now + 30 * DAY_MS);
    // The poisoned renewal keeps Pro inside its grace: the backoff changes nothing but its next check.
    const { accountId } = await signIn(google, `backoff-${crypto.randomUUID()}`);
    await env.DB.prepare("UPDATE purchases SET account_id = ? WHERE token_hash = ?").bind(accountId, await sha256Url(poisoned)).run();
    expect(await planFor(env, accountId, now)).toBe("pro");
  });

  it("grows the wait with each failure, caps it, never marks the row expired, and starts again from 0 once Play answers", async () => {
    let now = quietTime(Date.now());
    const token = purchaseToken();
    await verified(token, subscription({ acknowledged: true, expiry: now + 10 * DAY_MS }));
    const end = now - HOUR_MS;
    await onlyDue([token]);
    await env.DB.prepare("UPDATE purchases SET period_end = ? WHERE token_hash = ?").bind(end, await sha256Url(token)).run();
    play.tokenStatus = new Map([[token, 409]]);
    const waits: number[] = [];
    // Past the grace too: the row keeps its state and period end; only the grace (from the period end) ends its Pro.
    for (let i = 1; i <= 12; i++) {
      await recheckDue(env, keys(), 20, now);
      const f = await failures(token);
      expect(f.failures).toBe(i);
      expect(f.state).toBe("active");
      expect(f.end).toBe(end);
      waits.push((f.next - now) / MINUTE);
      now = f.next;
    }
    expect(waits).toEqual([15, 30, 60, 120, 240, 360, 360, 360, 360, 360, 360, 360]);
    expect(now).toBeGreaterThan(end + RENEWAL_GRACE_MS);

    play.tokenStatus = undefined;
    play.answers.set(token, subscription({ acknowledged: true, expiry: now + 30 * DAY_MS }));
    await recheckDue(env, keys(), 20, now);
    expect(await failures(token)).toMatchObject({ failures: 0, state: "active", end: now + 30 * DAY_MS });
  });

  it("stops the run while Play is down for everyone and leaves every row due, with no backoff", async () => {
    const now = quietTime(Date.now());
    const tokens = [purchaseToken(), purchaseToken(), purchaseToken()];
    for (const t of tokens) {
      await verified(t, subscription({ acknowledged: true }));
    }
    for (const status of [500, 503, 401, 403, 429]) {
      await onlyDue(tokens);
      play.status = status;
      play.calls.length = 0;
      await expect(recheckDue(env, keys(), 20, now), String(status)).rejects.toMatchObject({ code: "play_unavailable" });
      // 401 is asked twice (a fresh Google token after the first); either way one row only.
      expect(new Set(play.calls.map((c) => c.url)).size, String(status)).toBe(1);
      for (const t of tokens) {
        expect(await failures(t), String(status)).toMatchObject({ next: 0, failures: 0, state: "active" });
      }
    }
    play.status = undefined;
    const lines = await captureLogs(async () => {
      await onlyDue(tokens);
      play.status = 503;
      await runPurchaseRechecks(env, now);
    });
    expect(lines).toContain(JSON.stringify({ event: "cron_failed", code: "recheck_play_unavailable" }));
  });

  it(`stops the run when the same failure comes back on ${SAME_FAILURE_STOP} rows in a row, leaving that row and the rest due`, async () => {
    const now = quietTime(Date.now());
    const tokens = Array.from({ length: 5 }, () => purchaseToken());
    for (const t of tokens) {
      await verified(t, subscription({ acknowledged: true }));
    }
    await onlyDue([]);
    for (const [i, t] of tokens.entries()) {
      await env.DB.prepare("UPDATE purchases SET next_check_at = ? WHERE token_hash = ?").bind(i + 1, await sha256Url(t)).run();
    }
    play.tokenStatus = new Map(tokens.map((t) => [t, 409]));
    play.calls.length = 0;
    await expect(recheckDue(env, keys(), 20, now)).rejects.toMatchObject({ code: "play_unavailable" });
    expect(play.calls).toHaveLength(SAME_FAILURE_STOP);
    expect((await failures(tokens[0]!)).failures).toBe(1);
    expect((await failures(tokens[1]!)).failures).toBe(1);
    for (const t of tokens.slice(2)) {
      expect(await failures(t)).toMatchObject({ failures: 0, state: "active" });
      expect((await failures(t)).next).toBeLessThanOrEqual(now);
    }
    // Another failure between them resets the count: different failures on rows in a row never stop the run.
    await onlyDue([]);
    for (const [i, t] of tokens.entries()) {
      await env.DB.prepare("UPDATE purchases SET next_check_at = ?, check_failures = 0 WHERE token_hash = ?").bind(i + 1, await sha256Url(t)).run();
    }
    play.tokenStatus = new Map(tokens.map((t, i) => [t, i % 2 === 0 ? 409 : 412]));
    play.calls.length = 0;
    expect(await recheckDue(env, keys(), 20, now)).toBe(0);
    expect(play.calls).toHaveLength(tokens.length);
    for (const t of tokens) {
      expect(await failures(t)).toMatchObject({ next: now + 15 * MINUTE, failures: 1, state: "active" });
    }
  });
});

/**
 * The Cron at 10,000 live purchases, minute by minute, with the Worker's own [nextCheckAt], budgets and the order of
 * [recheckDue] (renewals inside their grace first, then the oldest due). Play shows a paid renewal at `paidAt`; the row
 * is confirmed at its first check at or after it, and its next period starts. Founder rows are checked daily.
 */
function simulate(opts: { subs: number; founders: number; periodEnd: (i: number) => number; paidAfter: (i: number) => number; days: number }): {
  worstConfirmMs: number;
  worstLagMs: number;
  unconfirmed: number;
  maxGapMs: number;
  renewals: number;
} {
  const n = opts.subs + opts.founders;
  const next = new Float64Array(n);
  const end = new Float64Array(n).fill(Number.NaN);
  const paidAt = new Float64Array(n).fill(Number.NaN);
  const lastCheck = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    // Steady state: every row due once in the coming day, or at its period end if sooner.
    next[i] = ((i * 7919) % 1440) * MINUTE;
    if (i < opts.subs) {
      end[i] = opts.periodEnd(i);
      paidAt[i] = end[i]! + opts.paidAfter(i);
      next[i] = Math.min(next[i]!, end[i]!);
    }
  }
  let worst = 0;
  let lag = 0;
  let maxGap = 0;
  let renewals = 0;
  const keys = new Float64Array(n);
  for (let t = 0; t < opts.days * DAY_MS; t += MINUTE) {
    const minute = Math.round(t / MINUTE) % 60;
    // The hourly purchase run has its own minute; the other hourly jobs' minutes run no re-checks.
    const budget =
      minute === PURCHASE_SLOT
        ? VOIDED_RECHECK_LIMIT
        : minute < HOURLY_JOBS.length
          ? 0
          : MINUTE_RECHECK_LIMIT;
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (next[i]! <= t) {
        const inGrace = end[i]! <= t && end[i]! > t - RENEWAL_GRACE_MS;
        // Order key: in grace first, then the oldest due, then the index (unique).
        keys[count++] = ((inGrace ? 0 : 1e7) + Math.floor(next[i]! / MINUTE)) * 16_384 + i;
      }
    }
    const order = keys.subarray(0, count).sort();
    for (let k = 0; k < Math.min(budget, count); k++) {
      const i = order[k]! % 16_384;
      const inGrace = end[i]! <= t && end[i]! > t - RENEWAL_GRACE_MS;
      if (!inGrace) {
        maxGap = Math.max(maxGap, t - lastCheck[i]!);
      }
      lastCheck[i] = t;
      if (Number.isNaN(end[i]!)) {
        next[i] = nextCheckAt("active", null, 0, t);
        continue;
      }
      if (t >= paidAt[i]!) {
        worst = Math.max(worst, t - end[i]!);
        lag = Math.max(lag, t - paidAt[i]!);
        renewals += 1;
        end[i] = end[i]! + 30 * DAY_MS;
        paidAt[i] = end[i]! + opts.paidAfter(i);
      }
      next[i] = nextCheckAt("active", end[i]!, 0, t);
    }
  }
  let unconfirmed = 0;
  for (let i = 0; i < opts.subs; i++) {
    // A renewal paid before its grace ended, whose grace ended inside the run, and still not seen.
    if (paidAt[i]! < end[i]! + RENEWAL_GRACE_MS && end[i]! + RENEWAL_GRACE_MS <= opts.days * DAY_MS) {
      unconfirmed += 1;
    }
  }
  return { worstConfirmMs: worst, worstLagMs: lag, unconfirmed, maxGapMs: maxGap, renewals };
}

describe("10,000 live purchases", () => {
  it("confirms every paid renewal inside its 48 h grace and still checks every live row about daily", () => {
    // 9,500 monthly subscriptions renewing evenly over 30 days, 500 Founder licences. Play shows 90 % of renewals within
    // 30 minutes of the period end and the other 10 % (payment retried) up to 40 hours later.
    const r = simulate({
      subs: 9_500,
      founders: 500,
      periodEnd: (i) => HOUR_MS + ((i * 104_729) % (30 * 1440)) * MINUTE,
      paidAfter: (i) => (i % 10 === 0 ? ((i * 31) % 2400) * MINUTE : ((i * 13) % 30) * MINUTE),
      days: 4,
    });
    expect(r.renewals).toBeGreaterThan(1_100);
    expect(r.unconfirmed).toBe(0);
    expect(r.worstConfirmMs).toBeLessThan(RENEWAL_GRACE_MS);
    // Seen within the hour after Play shows it (the hourly step after the first 2 hours); measured: 50 min, 24 h 1 min.
    expect(r.worstLagMs).toBeLessThanOrEqual(HOUR_MS);
    expect(r.maxGapMs).toBeLessThan(DAY_MS + HOUR_MS);
  }, 120_000);

  it("confirms them inside the grace even when all 10,000 renew in the same hour", () => {
    const r = simulate({
      subs: 10_000,
      founders: 0,
      periodEnd: (i) => DAY_MS + (i % 60) * MINUTE,
      paidAfter: (i) => (i % 10 === 0 ? ((i * 31) % 2400) * MINUTE : ((i * 13) % 30) * MINUTE),
      days: 4,
    });
    expect(r.renewals).toBe(10_000);
    expect(r.unconfirmed).toBe(0);
    expect(r.worstConfirmMs).toBeLessThan(RENEWAL_GRACE_MS);
    // Each of 10,000 rows in grace is reached about every 8 hours; measured: 7 h 41 min.
    expect(r.worstLagMs).toBeLessThan(9 * HOUR_MS);
  }, 120_000);
});

/** `POST /v1/device/token` reserves the last place for a Pro token. */
function claimOf(token: string): string {
  return (JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { plan: string }).plan;
}

async function entitlement(token: string): Promise<Record<string, unknown>> {
  const res = await api("/v1/entitlement", { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return openStatement((await res.json()) as { statement: string; sig: string; kid: string });
}

async function usedPhone(acc: TestAccount): Promise<{ deviceId: string; token: string; device: Awaited<ReturnType<typeof newDevice>> }> {
  const p = await addDevice(acc, false);
  await entitlement(p.token);
  return { deviceId: p.deviceId, token: p.token, device: p.device };
}

async function newPhone(acc: TestAccount): Promise<Awaited<ReturnType<typeof newDevice>>> {
  const d = await newDevice();
  expect((await register(acc.session, await registerBody(d))).status).toBe(201);
  return d;
}

async function lastUsed(deviceId: string): Promise<number | null> {
  return (await env.DB.prepare("SELECT last_used_at FROM devices WHERE device_id = ?").bind(deviceId).first<{ last_used_at: number | null }>())?.last_used_at ?? null;
}

describe("POST /v1/device/token reserves the last place", () => {
  it("gives the last place to the first of two new phones; the second gets free before either used its token", async () => {
    const acc = await account(google, "pro");
    const holders = [await usedPhone(acc), await usedPhone(acc)];
    const [a, b] = [await newPhone(acc), await newPhone(acc)];
    const ta = (await deviceToken(a)).body as { plan: string; deviceToken: string };
    const tb = (await deviceToken(b)).body as { plan: string; deviceToken: string };
    expect([ta.plan, tb.plan]).toEqual(["pro", "free"]);
    expect(claimOf(tb.deviceToken)).toBe("free");
    expect(await phoneHolders(env.DB, acc.accountId, Date.now())).toEqual([...holders.map((h) => h.deviceId), a.deviceId]);
    expect(await lastUsed(b.deviceId)).toBeNull();
    expect(await entitlement(tb.deviceToken)).toMatchObject({ plan: "free", reason: "phone_limit" });
    // A's next token keeps its place.
    expect((await deviceToken(a)).body.plan).toBe("pro");
  });

  it("lets only one of two new phones asking at the same moment get pro", async () => {
    const acc = await account(google, "pro");
    await usedPhone(acc);
    await usedPhone(acc);
    const [a, b] = [await newPhone(acc), await newPhone(acc)];
    const [ta, tb] = await Promise.all([deviceToken(a), deviceToken(b)]);
    expect([ta.body.plan, tb.body.plan].sort()).toEqual(["free", "pro"]);
    expect(await phoneHolders(env.DB, acc.accountId, Date.now())).toHaveLength(3);
  });

  it("frees the place for the waiting phone when a holder is removed", async () => {
    const acc = await account(google, "pro");
    const holders = [await usedPhone(acc), await usedPhone(acc), await usedPhone(acc)];
    const waiting = await newPhone(acc);
    expect((await deviceToken(waiting)).body.plan).toBe("free");
    const res = await api(`/v1/account/phones/${holders[1]!.deviceId}`, { method: "DELETE", headers: { Authorization: `Bearer ${acc.session}` } });
    expect(res.status).toBe(204);
    expect((await deviceToken(waiting)).body.plan).toBe("pro");
  });

  it("reserves nothing for a Free account, a computer or a phone that already holds", async () => {
    const free = await account(google, "free");
    const p = await newPhone(free);
    expect((await deviceToken(p)).body.plan).toBe("free");
    expect(await lastUsed(p.deviceId)).toBeNull();

    const sub = `p11-conn-${crypto.randomUUID()}`;
    const first = await signIn(google, sub);
    const connectorSession = (await signIn(google, sub, true)).session;
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO purchases (token_hash, token_sealed, product_id, base_plan, offer, plan, source, play_state, period_end, checked_at, next_check_at, account_id, state_since, created_at) " +
        "VALUES (?, x'00', 'code_pro', 'monthly', NULL, 'pro', 'subscription', 'active', ?, ?, ?, ?, ?, ?)",
    )
      .bind(`hash-${first.accountId}`, now + DAY_MS, now, now, first.accountId, now, now)
      .run();
    const computer = await newDevice();
    expect((await register(connectorSession, await registerBody(computer, "connector"))).status).toBe(201);
    expect((await deviceToken(computer)).body.plan).toBe("pro");
    expect(await lastUsed(computer.deviceId)).toBeNull();

    const acc = await account(google, "pro");
    const holder = await usedPhone(acc);
    const before = await lastUsed(holder.deviceId);
    const added = (await env.DB.prepare("SELECT added_at FROM devices WHERE device_id = ?").bind(holder.deviceId).first<{ added_at: number }>())?.added_at;
    expect((await deviceToken(holder.device)).body.plan).toBe("pro");
    expect(await lastUsed(holder.deviceId)).toBe(before);
    expect((await env.DB.prepare("SELECT added_at FROM devices WHERE device_id = ?").bind(holder.deviceId).first<{ added_at: number }>())?.added_at).toBe(added);
  });

  it("puts a phone back at the end of the queue when it returns after the idle time", async () => {
    const acc = await account(google, "pro");
    const old = await newPhone(acc);
    expect((await deviceToken(old)).body.plan).toBe("pro");
    await env.DB.prepare("UPDATE devices SET last_used_at = ?, added_at = 1 WHERE device_id = ?").bind(Date.now() - GUEST_IDLE_MS - DAY_MS, old.deviceId).run();
    const holders = [await usedPhone(acc), await usedPhone(acc), await usedPhone(acc)];
    expect((await deviceToken(old)).body.plan).toBe("free");
    expect(await phoneHolders(env.DB, acc.accountId, Date.now())).toEqual(holders.map((h) => h.deviceId));
  });
});
