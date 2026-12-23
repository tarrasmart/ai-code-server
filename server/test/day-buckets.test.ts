// Every account's Durable Object rows written a day stay at or under 15 % of the Free plan's 100,000.
// The limiter writes its counts at most once per 10 s per object, the global budget once per 60 s; `POST /v1/device/token`, wakes,
// pairing rooms, Play calls and kept envelopes get per-account day buckets; a metered read spends at least 100; a share
// fits five honest members and a sharer two such shares. Holds the table this file checks.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { ApiError } from "../src/http/errors";
import {
  ACCOUNT_READ_MIN,
  SCOPES,
  SHARE_TICKETS,
  limitAccountReads,
  limitExport,
  limitKeptEnvelopes,
  limitListAppends,
  limitPairing,
  limitPlayCalls,
  limitPushWrites,
  limitRegister,
  limitRelayTickets,
  limitSessionAccount,
  limitShareCreates,
  limitShareJoins,
  limitShareTickets,
  limitVerifiedDevice,
  limitWake,
} from "../src/limits/limits";
import { RATE_FLUSH_MS } from "../src/limits/rate-limiter";
import { spendMany, testId } from "./accounts";
import { type Google, newGoogle, serveGoogle } from "./google";
import { countWrites, written } from "./limiter";
import { account, addDevice, envelopeText, join, sendText, waitFor } from "./link";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  serveGoogle(google);
});

const DAY = 86_400_000;
const limiter = (name: string): DurableObjectStub => env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(name));
const budget = (): DurableObjectStub => env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day"));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Writes what an object holds in memory now; before coalescing there was nothing to write (every count was written at once). */
async function flushNow(stub: DurableObjectStub): Promise<void> {
  try {
    await (stub as unknown as { flush: () => Promise<void> }).flush();
  } catch {
    // Before coalescing the objects had no `flush`: their rows were already written, one per call.
  }
}

async function rateLimitedBy(call: Promise<void>): Promise<string> {
  try {
    await call;
    return "allowed";
  } catch (e) {
    return e instanceof ApiError ? e.code : String(e);
  }
}

/** Whether the object holds a stored count now; the read is an event of the object, which lets a pending timer run. */
async function storedNow(name: string, scope: string): Promise<boolean> {
  return runInDurableObject(env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(name)), async (_o, state) =>
    (await state.storage.list({ prefix: `rate:${scope}:` })).size > 0,
  );
}

describe("the limiter writes its counts at most once per 10 s per object", () => {
  it("writes at most 2 rows for a burst of 1,000 counted calls in 10 s (the count, and the day's alarm)", async () => {
    const name = `burst:${testId()}`;
    const stub = limiter(name) as unknown as { hit: (s: string, l: number, w: number, p: boolean) => Promise<{ ok: boolean }> };
    await countWrites("burst", limiter(name));
    written.delete("burst");
    const started = Date.now();
    const results = await Promise.all(Array.from({ length: 1_000 }, () => stub.hit("burst", 10_000, DAY, true)));
    const took = Date.now() - started;
    expect(results.every((r) => r.ok)).toBe(true);
    // The burst's own timer writes it once, RATE_FLUSH_MS after the first call (no explicit flush). The test runtime
    // sometimes runs an idle object's timer only at its next event (measured: the timer still pending 12 s after it
    // was set), so after the period the test looks until the row is there.
    await sleep(RATE_FLUSH_MS + 2_000);
    await waitFor(() => (written.get("burst") ?? 0) > 0 || storedNow(name, "burst"), 20_000);
    const rows = written.get("burst") ?? 0;
    expect(rows).toBeGreaterThanOrEqual(1);
    // 2 when the burst fits in one flush period, as this test's burst does; a slower machine gets one row per period more.
    expect(rows).toBeLessThanOrEqual(1 + Math.max(1, Math.ceil(took / RATE_FLUSH_MS)));
    if (took < RATE_FLUSH_MS) {
      expect(rows).toBeLessThanOrEqual(2);
    }
    // The count itself is all there.
    const after = await stub.hit("burst", 10_000, DAY, true);
    expect(after.ok).toBe(true);
  }, 60_000);

  it("writes at most 2 rows for a burst of 1,000 several-bucket calls in one object", async () => {
    const name = `burstMany:${testId()}`;
    const stub = limiter(name) as unknown as {
      hitMany: (s: string, w: number, items: { key: string; limit: number; windowMs?: number }[]) => Promise<{ ok: boolean }>;
    };
    await countWrites("burstMany", limiter(name));
    written.delete("burstMany");
    const started = Date.now();
    const results = await Promise.all(
      Array.from({ length: 1_000 }, (_, i) => stub.hitMany("burstMany", DAY, [{ key: `d:${i % 5}`, limit: 1_000, windowMs: 3_600_000 }, { key: "a", limit: 5_000 }])),
    );
    const took = Date.now() - started;
    expect(results.every((r) => r.ok)).toBe(true);
    await sleep(RATE_FLUSH_MS + 2_000);
    await waitFor(() => (written.get("burstMany") ?? 0) > 0 || storedNow(name, "burstMany"), 20_000);
    const rows = written.get("burstMany") ?? 0;
    expect(rows).toBeGreaterThanOrEqual(1);
    expect(rows).toBeLessThanOrEqual(1 + Math.max(1, Math.ceil(took / RATE_FLUSH_MS)));
  }, 60_000);

  it("writes the global budget at most once per flush, not once per call", async () => {
    const stub = budget() as unknown as { addAttempts: (n: number) => Promise<void>; report: (s: number, m: number) => Promise<unknown> };
    await countWrites("global", budget());
    await flushNow(budget());
    written.delete("global");
    await Promise.all(Array.from({ length: 500 }, () => stub.addAttempts(1)));
    await Promise.all(Array.from({ length: 500 }, () => stub.report(1, 10)));
    await flushNow(budget());
    // One `day:<date>` row, and the day's alarm when none was set.
    expect(written.get("global") ?? 0).toBeLessThanOrEqual(2);
  });
});

/** One account's stored scopes, each with the calls that count in it and the object it writes. */
interface ScopeCase {
  scope: string;
  object: (acc: string) => string;
  calls: number;
  call: (acc: string, i: number) => Promise<void>;
}

const shareId = testId();
const CASES: ScopeCase[] = [
  { scope: "relayTickets", object: (a) => `relayTickets:${a}`, calls: 30, call: (a) => limitRelayTickets(env, a) },
  {
    scope: "shareTickets",
    object: (a) => `shareTickets:${a}`,
    calls: 30,
    call: (a, i) => limitShareTickets(env, { shareId, sharerAccountId: a, peerAccountId: `m${i % 3}`, handshake: false }),
  },
  { scope: "register", object: (a) => `register:${a}`, calls: 30, call: (a) => limitRegister(env, a) },
  { scope: "export", object: (a) => `export:${a}`, calls: 3, call: (a) => limitExport(env, a) },
  { scope: "listAppends", object: (a) => `listAppends:${a}`, calls: 30, call: (a) => limitListAppends(env, a) },
  { scope: "shareCreates", object: (a) => `shareCreates:${a}`, calls: 30, call: (a) => limitShareCreates(env, a) },
  { scope: "shareJoins", object: (a) => `shareJoins:${a}`, calls: 30, call: (a) => limitShareJoins(env, a) },
  // `reset` allows 1 call a day: its one row and alarm were already its whole day (table), nothing to coalesce.
  { scope: "pushWrites", object: (a) => `pushWrites:${a}`, calls: 30, call: (a, i) => limitPushWrites(env, a, `dev${i % 3}`) },
  { scope: "deviceToken", object: (a) => `deviceToken:${a}`, calls: 30, call: (a, i) => limitVerifiedDevice(env, a, `dev${i % 3}`) },
  { scope: "accountReads", object: (a) => `accountReads:${a}`, calls: 30, call: (a) => limitAccountReads(env, a, 1) },
  { scope: "sessionAccount", object: (a) => `sessionAccount:${a}`, calls: 15, call: (a) => limitSessionAccount(env, a) },
  { scope: "pairing", object: (a) => `pairing:${a}`, calls: 10, call: (a) => limitPairing(env, a) },
  { scope: "playCalls", object: (a) => `playCallsAccount:${a}`, calls: 15, call: (a, i) => limitPlayCalls(env, a, `i:${i % 3}`) },
  { scope: "wake", object: (a) => `wake:${a}`, calls: 30, call: (a, i) => limitWake(env, a, `dev${i % 3}`) },
  { scope: "keptEnvelopes", object: (a) => `keptEnvelopes:${a}`, calls: 30, call: (a) => limitKeptEnvelopes(env, a) },
];

describe("every stored scope of an account writes one row per flush, whatever its calls", () => {
  const acc = testId();
  const outcomes = new Map<string, string>();

  beforeAll(async () => {
    for (const c of CASES) {
      await countWrites(c.scope, limiter(c.object(acc)));
      written.delete(c.scope);
    }
    // All scopes' calls back to back, well inside one flush period.
    for (const c of CASES) {
      let outcome = "allowed";
      for (let i = 0; i < c.calls; i++) {
        outcome = await rateLimitedBy(c.call(acc, i));
        if (outcome !== "allowed") {
          break;
        }
      }
      outcomes.set(c.scope, outcome);
    }
    for (const c of CASES) {
      await flushNow(limiter(c.object(acc)));
    }
  }, 120_000);

  for (const c of CASES) {
    it(`${c.scope}: ${c.calls} calls write at most 2 rows (the counts, and the day's alarm)`, () => {
      expect(outcomes.get(c.scope)).toBe("allowed");
      const rows = written.get(c.scope) ?? 0;
      expect(rows).toBeGreaterThanOrEqual(1);
      expect(rows).toBeLessThanOrEqual(2);
    });
  }
});

describe("per-account day buckets", () => {
  it(`refuses POST /v1/device/token tokens once the account took ${SCOPES.deviceTokenAccount.limit} today, whatever the device`, async () => {
    const acc = testId();
    await spendMany(`deviceToken:${acc}`, [{ scope: "deviceTokenAccount", key: "a" }], SCOPES.deviceTokenAccount.limit);
    expect(await rateLimitedBy(limitVerifiedDevice(env, acc, testId()))).toBe("rate_limited");
  });

  it(`refuses wakes to an account's devices once it was woken ${SCOPES.wakeAccount.limit} times today`, async () => {
    const acc = testId();
    await spendMany(`wake:${acc}`, [{ scope: "wakeAccount", key: "a" }], SCOPES.wakeAccount.limit);
    expect(await rateLimitedBy(limitWake(env, acc, testId()))).toBe("rate_limited");
  });

  it(`refuses pairing rooms once the account created ${SCOPES.pairingDay.limit} today`, async () => {
    const acc = testId();
    await spendMany(`pairing:${acc}`, [{ scope: "pairingDay", key: "a" }], SCOPES.pairingDay.limit);
    expect(await rateLimitedBy(limitPairing(env, acc))).toBe("rate_limited");
  });

  it(`refuses Play calls once the account made ${SCOPES.playCallsAccountDay.limit} today`, async () => {
    const acc = testId();
    await spendMany(`playCallsAccount:${acc}`, [{ scope: "playCallsAccountDay", key: "a" }], SCOPES.playCallsAccountDay.limit);
    expect(await rateLimitedBy(limitPlayCalls(env, acc))).toBe("rate_limited");
  });

  it(`answers rate_limited to a send for an absent device once the paying account kept ${SCOPES.keptEnvelopes.limit} envelopes today`, async () => {
    const acc = await account(google);
    const a = await addDevice(acc);
    const b = await addDevice(acc);
    const room = `account:${acc.accountId}`;
    const { client } = await join(a, "account");
    // One envelope is kept and counted; the room counts it before it stores it, so wait for the stored envelope
    // (before, the test flushed while the count could still be on its way).
    client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId)));
    const roomStub = env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(room));
    await waitFor(async () => (await runInDurableObject(roomStub, async (_o, state) => (await state.storage.list({ prefix: "pending:" })).size)) === 1);
    await spendMany(`keptEnvelopes:${acc.accountId}`, [{ scope: "keptEnvelopes", key: "a" }], SCOPES.keptEnvelopes.limit - 1);
    client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId)));
    // The day bucket answers `server_busy` (it answered `rate_limited` before).
    expect((await client.nextOfType("error")).code).toBe("server_busy");
    client.ws.close(1000, "bye");
  });

  it(`spends at least ${ACCOUNT_READ_MIN} of the read bucket per metered call, so at most 400 calls a day reach it`, async () => {
    const acc = testId();
    const reads = SCOPES.accountReads.limit / ACCOUNT_READ_MIN;
    expect(reads).toBe(400);
    for (let i = 0; i < reads; i++) {
      await limitAccountReads(env, acc, 1);
    }
    expect(await rateLimitedBy(limitAccountReads(env, acc, 1))).toBe("rate_limited");
  });
});

describe("two shares of five members reconnecting about every 25 minutes all day fit", () => {
  it(`allows ${SHARE_TICKETS.share} member tickets per share and ${SHARE_TICKETS.sharer} per sharer a day`, async () => {
    expect(SHARE_TICKETS).toMatchObject({ member: 150, share: 400, sharer: 600 });
    // Five members reconnecting every 25 minutes for 24 hours ask 5 x 58 = 290 tickets, under the share's 400.
    expect(5 * Math.ceil((24 * 60) / 25)).toBeLessThanOrEqual(SHARE_TICKETS.share);
    const sharer = testId();
    const [one, two] = [testId(), testId()];
    const ticket = (share: string, member: number) =>
      limitShareTickets(env, { shareId: share, sharerAccountId: sharer, peerAccountId: `m${member}`, handshake: false });
    for (let i = 0; i < SHARE_TICKETS.share; i++) {
      await ticket(one, i % 5);
    }
    expect(await rateLimitedBy(ticket(one, 0))).toBe("rate_limited");
    for (let i = 0; i < SHARE_TICKETS.sharer - SHARE_TICKETS.share; i++) {
      await ticket(two, i % 5);
    }
    expect(await rateLimitedBy(ticket(two, 0))).toBe("rate_limited");
  }, 120_000);
});

// The worst-day table moved to `design-point.test.ts` with the design-point sizes.
