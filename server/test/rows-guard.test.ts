// Kept envelopes 6,000 an account day (1x the design point); a kept `attention` replaces the live one of
// the same sender and device in place; the global budget tracks Durable Object rows written service-wide and past 80 %
// refuses new kept envelopes and wakes, past 95 % relay tickets too, while live signalling goes on; the device's wake
// hour is 120. Holds the order and the restated worst day this file checks.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { ApiError } from "../src/http/errors";
import { ACCOUNT_READ_MIN, SCOPES, SHARE_TICKETS, limitKeptEnvelopes, limitWake } from "../src/limits/limits";
import { PENDING_MAX_PER_DEVICE, PENDING_SWEEP_MS } from "../src/link/limits";
import { DO_ROWS_WRITTEN_PER_DAY, ROWS_KEEP_PERCENT, forgetGuard, guardPercents, reportRows } from "../src/link/rows";

/** The thresholds of the environment the test runs as (staging acts at 10 %). */
const AT = guardPercents(env.ENVIRONMENT);
import { clearFcmCache } from "../src/push/fcm";
import { spendMany, testId } from "./accounts";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { flushLimiter } from "./limiter";
import { type FcmMock, account, addDevice, envelopeText, errorCode, join, rawEnvOf, sendText, serveFcm, setPushToken, waitFor } from "./link";

let google: Google;
let fcm: FcmMock;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  clearFcmCache();
  forgetGuard();
  serveGoogle(google);
  fcm = serveFcm(google);
});

afterEach(() => {
  forgetGuard();
  vi.restoreAllMocks();
});

const DAY = 86_400_000;
/** The design point: 6 sessions ending a turn every 3 minutes for 16 hours, 3 phones and tablets to reach. */
const EVENTS = 6 * 20 * 16;
const TARGETS = 3;

const budget = () => env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day"));

async function outcome(call: Promise<unknown>): Promise<string> {
  try {
    await call;
    return "allowed";
  } catch (e) {
    return e instanceof ApiError ? e.code : String(e);
  }
}

/** The rows written the budget knows of today (its counts in memory included). */
async function budgetRows(): Promise<number> {
  return Math.round(((await budget().rowsGuard()).percent * DO_ROWS_WRITTEN_PER_DAY) / 100);
}

/** Pending envelopes of a room for one device, read from its storage. */
async function pendingOf(room: string, to: string): Promise<{ env: string; kind?: string }[]> {
  return runInDurableObject(env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(room)), async (_o, state) =>
    [...(await state.storage.list<{ to: string; env: string; kind?: string }>({ prefix: "pending:" })).values()].filter((p) => p.to === to),
  );
}

function ticket(from: { token: string }, peer: string): Promise<Response> {
  return api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${from.token}` }, body: JSON.stringify({ peer, room: "account" }) });
}

describe("kept envelopes and wakes at 1x the design point", () => {
  it("keeps 6,000 envelopes of the account's own room a day, the design point's 5,760, and refuses the next", async () => {
    expect(EVENTS * TARGETS).toBe(5_760);
    expect(SCOPES.keptEnvelopes.limit).toBe(6_000);
    const acc = testId();
    await spendMany(`keptEnvelopes:${acc}`, [{ scope: "keptEnvelopes", key: "a" }], 6_000);
    expect(await outcome(limitKeptEnvelopes(env, acc))).toBe("rate_limited");
  }, 120_000);

  it("wakes one device a whole hour of the design point, and the account's day passes all the device hours", async () => {
    // It was 120 (one wake per turn end) and is now 240 (`guard-thresholds.test.ts`). The device buckets let
    // all of it through, and the day must not refuse first.
    expect(SCOPES.wake.limit).toBeGreaterThanOrEqual(120);
    expect(SCOPES.wakeAccount.limit).toBeGreaterThanOrEqual(TARGETS * SCOPES.wake.limit * 16);
    const acc = testId();
    const hour = SCOPES.wake.limit;
    const results = await Promise.all(Array.from({ length: hour }, () => outcome(limitWake(env, acc, "dev"))));
    expect(results.filter((r) => r === "allowed")).toHaveLength(hour);
    expect(await outcome(limitWake(env, acc, "dev"))).toBe("rate_limited");
    expect(await outcome(limitWake(env, acc, "other"))).toBe("allowed");
  }, 120_000);
});

describe("one live kept attention per sender and device", () => {
  it("replaces the live attention of the same sender in place and leaves every other envelope as it was", async () => {
    const acc = await account(google);
    const [a, b, c] = [await addDevice(acc), await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const cc = (await join(c, "account")).client;
    const offer = envelopeText(room, a.deviceId, b.deviceId, "offer", "OFFER");
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "attention", "FIRST")));
    await waitFor(async () => (await pendingOf(room, b.deviceId)).length === 1);
    ca.send(sendText(b.deviceId, offer));
    await waitFor(async () => (await pendingOf(room, b.deviceId)).length === 2);
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "attention", "SECOND")));
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "attention", "THIRD")));
    // Another sender's attention is its own.
    cc.send(sendText(b.deviceId, envelopeText(room, c.deviceId, b.deviceId, "attention", "OTHER")));
    await waitFor(async () => (await pendingOf(room, b.deviceId)).some((p) => p.env.includes("OTHER")));
    await waitFor(async () => (await pendingOf(room, b.deviceId)).some((p) => p.env.includes("THIRD")));
    const kept = await pendingOf(room, b.deviceId);
    // Formerly every attention stayed: 5 envelopes.
    expect(kept).toHaveLength(3);
    expect(kept.filter((p) => p.env.includes("FIRST") || p.env.includes("SECOND"))).toHaveLength(0);

    // The device that comes back gets the newest attention, the offer byte for byte, and the other sender's.
    const cb = (await join(b, "account")).client;
    cb.send({ type: "fetch" });
    const got = [rawEnvOf(await cb.nextTextOfType("deliver")), rawEnvOf(await cb.nextTextOfType("deliver")), rawEnvOf(await cb.nextTextOfType("deliver"))];
    expect(got).toContain(offer);
    expect(got.filter((e) => e.includes("THIRD"))).toHaveLength(1);
    expect(got.filter((e) => e.includes("OTHER"))).toHaveLength(1);
    for (const client of [ca, cb, cc]) {
      client.ws.close(1000, "bye");
    }
  });

  it(`replaces the live attention even when the device's queue of ${PENDING_MAX_PER_DEVICE} is full`, async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const { client } = await join(a, "account");
    client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "attention", "FIRST")));
    for (let i = 1; i < PENDING_MAX_PER_DEVICE; i++) {
      client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId)));
    }
    await waitFor(async () => (await pendingOf(room, b.deviceId)).length === PENDING_MAX_PER_DEVICE);
    client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "attention", "NEWER")));
    await waitFor(async () => (await pendingOf(room, b.deviceId)).some((p) => p.env.includes("NEWER")));
    const kept = await pendingOf(room, b.deviceId);
    expect(kept).toHaveLength(PENDING_MAX_PER_DEVICE);
    expect(kept.some((p) => p.env.includes("FIRST"))).toBe(false);
    // Any other kind still meets the full queue.
    client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId)));
    expect((await client.nextOfType("error")).code).toBe("rate_limited");
    client.ws.close(1000, "bye");
  });
});

describe("the service-wide guard on rows written", () => {
  it("adds the rows the limiters and rooms write to the budget's day", async () => {
    // Hand over what the isolate holds now, so its next hand-over is this test's own (at most once a minute).
    await reportRows(env);
    const before = await budgetRows();
    const acc = testId();
    await limitKeptEnvelopes(env, acc);
    await flushLimiter(`keptEnvelopes:${acc}`);
    await reportRows(env);
    // The count's row and the object's cleanup alarm.
    expect(await budgetRows()).toBe(before + 2);

    const owner = await account(google);
    const [a, b] = [await addDevice(owner), await addDevice(owner)];
    const room = `account:${owner.accountId}`;
    const { client } = await join(a, "account");
    client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId)));
    await waitFor(async () => (await pendingOf(room, b.deviceId)).length === 1);
    const mid = await budgetRows();
    await reportRows(env);
    // At least the kept envelope and its sweep alarm (joining may write the room's own rows too).
    expect((await budgetRows()) - mid).toBeGreaterThanOrEqual(2);
    client.ws.close(1000, "bye");
    // A relay session's alarm rows ride on its minute report.
    const relayBefore = await budgetRows();
    await budget().report(0, 0, Date.now(), 0, 5);
    expect(await budgetRows()).toBe(relayBefore + 5);
  });

  it("past 80 % refuses new kept envelopes and wakes with a retry, while live envelopes, joins and relay tickets go on", async () => {
    const acc = await account(google);
    const [a, b, c] = [await addDevice(acc), await addDevice(acc), await addDevice(acc)];
    await setPushToken(b, "fcm:token-b");
    const room = `account:${acc.accountId}`;
    await budget().addRows((DO_ROWS_WRITTEN_PER_DAY * AT.keep) / 100);
    forgetGuard();
    const ca = (await join(a, "account")).client;
    // A kept envelope (the target is absent) and its wake are refused; nothing is written for it.
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "attention"), true));
    // `server_busy` (it was `rate_limited` before).
    expect((await ca.nextOfType("error")).code).toBe("server_busy");
    expect(await pendingOf(room, b.deviceId)).toHaveLength(0);
    // `POST /v1/wake`.
    const res = await api("/v1/wake", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ to: b.deviceId, room: "account", wakeId: testId() }) });
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
    expect(fcm.sends).toHaveLength(0);
    // Live signalling goes on: a connected device gets its envelope at once.
    const cc = (await join(c, "account")).client;
    const live = envelopeText(room, a.deviceId, c.deviceId);
    ca.send(sendText(c.deviceId, live));
    expect(rawEnvOf(await cc.nextTextOfType("deliver"))).toBe(live);
    // Relay tickets go on until 95 %.
    // Relay tickets go on until their own threshold; staging's is the same 10 %.
    expect((await ticket(a, c.deviceId)).status).toBe(AT.relay > AT.keep ? 201 : 429);
    ca.ws.close(1000, "bye");
    cc.ws.close(1000, "bye");
  });

  it("past 95 % refuses relay tickets too, with relay_busy until 00:00 UTC", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    await budget().addRows((DO_ROWS_WRITTEN_PER_DAY * AT.relay) / 100);
    const res = await ticket(a, b.deviceId);
    const body = (await res.json()) as { error: { code: string; retryAfterMs: number } };
    expect([res.status, body.error.code]).toEqual([429, "relay_busy"]);
    expect(body.error.retryAfterMs).toBeGreaterThan(0);
    expect(body.error.retryAfterMs).toBeLessThanOrEqual(DAY);
    // Open relays are not closed by rows alone (they write a row a minute at most); the 90 % stop stays on duration.
    expect((await budget().check()).stop).toBe(false);
    // Signalling still joins.
    const { client } = await join(a, "account");
    client.ws.close(1000, "bye");
  });
});

/**
 * One account's worst day of Durable Object rows written, per scope (1x sizes). A stored counter writes at most
 * one row per allowed call and per flush period (10 s; 60 s for the device-token, wake and kept-envelope objects, at
 * most 1,440 a day), plus its day alarm set, fired and the cleanup; a refused call writes nothing. A kept envelope
 * writes 2 rows (stored, then deleted at its `ack` or the sweep); a room's sweeps at most 2 rows per 5 minutes.
 */
const WORST_DAY: [string, number][] = [
  ["relay path (450 x 8 + 600 x 7 + 30 x 19 + 76 x 4 + 132 x 2 + 50)", 8_988],
  ["register 53, export 6, listAppends 203, shareCreates 53, shareJoins 53, reset 4", 372],
  ["pushWrites (account 100 + 3)", 103],
  ["deviceToken (6,500 a day, one row per 60 s: 1,440 + 3)", 1_443],
  ["accountReads (2 x 400 + 3)", 803],
  ["sessionAccount (480 + 24 + 2)", 506],
  ["pairing 33 and its rooms 30 x 7", 243],
  ["playCalls (account 200 + 3) and the signed-in pool's rows for them 200", 403],
  ["wake (12,000 own and 1,200 share wakes, one row per 60 s: 1,440 + 3)", 1_443],
  ["keptEnvelopes limiter (6,000 own and 1,200 share, one row per 60 s: 1,440 + 3)", 1_443],
  ["kept in its account room (6,000 x 2, sweeps 288 x 2)", 12_576],
  ["kept in its share rooms (1,200 x 2, sweeps at most 1,200 x 2)", 4_800],
  ["global budget (whole service, counted in full)", 1_443],
];

describe("one account's worst day of rows written", () => {
  it("is about 35 % of the Free plan's 100,000 with the 1x sizes", () => {
    expect(SCOPES.deviceTokenAccount.limit).toBe(6_500);
    expect(SCOPES.wakeAccount.limit + SCOPES.wakeShares.limit).toBe(13_200);
    expect(SCOPES.keptEnvelopes.limit).toBe(6_000);
    expect(SCOPES.keptShares.limit).toBe(1_200);
    expect(SCOPES.playCallsAccountDay.limit).toBe(200);
    expect(SCOPES.accountReads.limit / ACCOUNT_READ_MIN).toBe(400);
    expect(SHARE_TICKETS).toMatchObject({ share: 400, sharer: 600 });
    expect(Math.ceil(DAY / PENDING_SWEEP_MS)).toBe(288);
    const sum = WORST_DAY.reduce((s, [, n]) => s + n, 0);
    expect(sum).toBe(34_566);
    // Past 80 % of the service's rows the guard stops kept envelopes and wakes: one account alone never reaches it.
    expect(sum).toBeLessThan((DO_ROWS_WRITTEN_PER_DAY * ROWS_KEEP_PERCENT) / 100);
  });
});
