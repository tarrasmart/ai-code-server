// The device's wake hour is 240; the guard also refuses new kept envelopes and wakes past 70 % of
// the day's Durable Object requests and acts at 70 % of rows written; the hourly Cron copies the guard's
// figures to `usage_daily`; a failed budget call is remembered for 10 s and a failed hand-over keeps its counts;
// share-room wakes use an hour of their own; an old plain-number stored count is read as that count;
// each scope's first refusal of the day is recorded. Hold the numbers.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { ApiError } from "../src/http/errors";
import { SCOPES, limitKeptEnvelopes, limitPlayCalls, limitWake } from "../src/limits/limits";
import { type GlobalBudget, syncGlobalBudget } from "../src/link/global-budget";
import { PENDING_MAX_PER_DEVICE } from "../src/link/limits";
import * as rows from "../src/link/rows";

/** The thresholds of the environment the test runs as (staging acts at 10 %), in rows or requests. */
const KEEP_AT = (rows.guardPercents(env.ENVIRONMENT).keep * 100_000) / 100;
import { clearFcmCache } from "../src/push/fcm";
import { spendMany, testId } from "./accounts";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { storedCount } from "./limiter";
import { account, addDevice, envelopeText, errorCode, join, sendText, serveFcm, setPushToken, usage, waitFor } from "./link";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  clearFcmCache();
  rows.forgetGuard();
  serveGoogle(google);
  serveFcm(google);
});

afterEach(() => {
  rows.forgetGuard();
  vi.restoreAllMocks();
});

const DAY = 86_400_000;
const budget = () => env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day"));

async function outcome(call: Promise<unknown>): Promise<string> {
  try {
    await call;
    return "allowed";
  } catch (e) {
    return e instanceof ApiError ? e.code : String(e);
  }
}

async function pendingCount(room: string): Promise<number> {
  return runInDurableObject(env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(room)), async (_o, state) => (await state.storage.list({ prefix: "pending:" })).size);
}

/** A kept envelope (the target is absent) with its wake; answers the room's error code, or "kept". */
async function keepOne(): Promise<string> {
  const acc = await account(google);
  const [a, b] = [await addDevice(acc), await addDevice(acc)];
  await setPushToken(b, "fcm:token-b");
  const room = `account:${acc.accountId}`;
  const { client } = await join(a, "account");
  client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "attention"), true));
  // Whichever comes first, the stored envelope or the room's error: a fixed wait for the row can be too short on a
  // busy machine and then waits for an error that never comes.
  const refused = client.nextOfType("error").then(
    (e) => String(e.code),
    () => "no error",
  );
  const kept = waitFor(async () => (await pendingCount(room)) === 1, 20_000).then(
    () => "kept",
    () => "not kept",
  );
  const result = await Promise.race([kept, refused]);
  client.ws.close(1000, "bye");
  return result;
}

/** A budget binding whose every call fails, counting the calls. */
function failingBudget(): { env: { GLOBAL_BUDGET: DurableObjectNamespace<GlobalBudget> }; calls: () => number } {
  let calls = 0;
  const fail = () => {
    calls += 1;
    return Promise.reject(new Error("budget overloaded"));
  };
  const stub = { rowsGuard: fail, addRows: fail };
  const ns = { idFromName: () => ({}), get: () => stub };
  return { env: { GLOBAL_BUDGET: ns as unknown as DurableObjectNamespace<GlobalBudget> }, calls: () => calls };
}

describe("the device's wake hour fits every wake the shipped clients raise at the design point", () => {
  it("allows 240 wakes an hour to one device, and the account's day passes every device hour of the design point", async () => {
    expect(SCOPES.wake.limit).toBe(240);
    // 6 sessions x 20 turns x 1.5 to 2 wakes a turn (stop, notification, approvals) = 180 to 240 an hour, 3 devices x 16 h.
    expect(SCOPES.wakeAccount.limit).toBeGreaterThanOrEqual(3 * 240 * 16);
    const acc = testId();
    const results = await Promise.all(Array.from({ length: 240 }, () => outcome(limitWake(env, acc, "dev"))));
    expect(results.filter((r) => r === "allowed")).toHaveLength(240);
    expect(await outcome(limitWake(env, acc, "dev"))).toBe("rate_limited");
  }, 120_000);
});

describe("the guard acts at 70 % of rows written or of Durable Object requests", () => {
  // The budget's day is shared by the file's tests: each starts from an empty day.
  beforeEach(async () => {
    await runInDurableObject(budget(), async (o: GlobalBudget, state) => {
      await o.flush();
      await state.storage.deleteAll();
    });
    rows.forgetGuard();
  });

  it("refuses a kept envelope and its wake past 70 % of the day's requests, though rows are low", async () => {
    await budget().observe(0, KEEP_AT);
    expect(await keepOne()).toBe("server_busy");
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    await setPushToken(b, "fcm:token-b");
    const res = await api("/v1/wake", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ to: b.deviceId, room: "account", wakeId: testId() }) });
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
  });

  it("refuses at 70 % of rows written, and keeps below it", async () => {
    await budget().addRows(KEEP_AT - 1_000);
    expect(await keepOne()).toBe("kept");
    rows.forgetGuard();
    await budget().addRows(1_000);
    expect(await keepOne()).toBe("server_busy");
  });

  it("copies the guard's rows and requests to usage_daily each hour", async () => {
    await budget().addRows(1_234);
    await budget().report(0, 20 * 500);
    await syncGlobalBudget(env);
    expect(await usage("guard_rows")).toBeGreaterThanOrEqual(1_234);
    expect(await usage("guard_requests")).toBeGreaterThanOrEqual(500);
  });

  it("remembers a failed budget read for 10 s and lets the writes go meanwhile", async () => {
    const f = failingBudget();
    const now = Date.now();
    expect((await rows.rowsGuard(f.env, now)).keep).toBe(true);
    expect((await rows.rowsGuard(f.env, now + 5_000)).keep).toBe(true);
    // Formerly every write asked the failing object again.
    expect(f.calls()).toBe(1);
    await rows.rowsGuard(f.env, now + 10_001);
    expect(f.calls()).toBe(2);
  });

  it("keeps the rows of a failed hand-over for the next one", async () => {
    await rows.reportRows(env);
    const before = Math.round((await budget().rowsGuard()).percent * 1_000);
    const ctx = { waitUntil: () => undefined };
    rows.countRows(ctx, env, 7, Date.now());
    await rows.reportRows(failingBudget().env);
    await rows.reportRows(env);
    // Formerly the 7 rows were lost with the failed call.
    expect(Math.round((await budget().rowsGuard()).percent * 1_000) - before).toBeGreaterThanOrEqual(7);
  });
});

describe("a share's wakes never spend the device's own hour", () => {
  it("wakes a device from a share after its own hour is spent, and stops the share at its own hour", async () => {
    const acc = testId();
    const share = testId();
    await Promise.all(Array.from({ length: SCOPES.wake.limit }, () => limitWake(env, acc, "dev")));
    expect(await outcome(limitWake(env, acc, "dev"))).toBe("rate_limited");
    // Formerly the share's wake met the device's spent hour.
    expect(await outcome(limitWake(env, acc, "dev", share))).toBe("allowed");
    const other = testId();
    const hour = 30;
    const results = await Promise.all(Array.from({ length: hour }, () => outcome(limitWake(env, acc, "dev2", other))));
    expect(results.filter((r) => r === "allowed")).toHaveLength(hour);
    expect(await outcome(limitWake(env, acc, "dev2", other))).toBe("rate_limited");
    // The device's own wakes are untouched by the share.
    expect(await outcome(limitWake(env, acc, "dev2"))).toBe("allowed");
  }, 120_000);
});

describe("an old plain-number count is read as that count", () => {
  it("counts on from a number an older head stored, never failing the call", async () => {
    const acc = testId();
    const name = `keptEnvelopes:${acc}`;
    await runInDurableObject(env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(name)), async (_o, state) => {
      await state.storage.put(`rate:keptEnvelopes:${Math.floor(Date.now() / DAY)}`, 5);
    });
    expect(await outcome(limitKeptEnvelopes(env, acc))).toBe("allowed");
    expect(await storedCount<Record<string, number>>(name, "keptEnvelopes", DAY)).toEqual({ a: 6 });
  });
});

describe("each scope's first refusal of the day is recorded", () => {
  it("records the account's hour refused after one install's hour was refused in the same object", async () => {
    const acc = testId();
    const installBefore = await usage("limited_playCallsDevice");
    const accountBefore = await usage("limited_playCallsAccount");
    const install = SCOPES.playCallsDevice.limit;
    for (let i = 0; i < install; i++) {
      expect(await outcome(limitPlayCalls(env, acc, "one"))).toBe("allowed");
    }
    expect(await outcome(limitPlayCalls(env, acc, "one"))).toBe("rate_limited");
    expect(await usage("limited_playCallsDevice")).toBe(installBefore + 1);
    for (let i = 0; i < SCOPES.playCallsAccount.limit - install; i++) {
      expect(await outcome(limitPlayCalls(env, acc, "two"))).toBe("allowed");
    }
    expect(await outcome(limitPlayCalls(env, acc, "three"))).toBe("rate_limited");
    // Formerly the install hour's refusal spent the object's only mark, so this one was never written.
    expect(await usage("limited_playCallsAccount")).toBe(accountBefore + 1);
    expect(await outcome(limitPlayCalls(env, acc, "four"))).toBe("rate_limited");
    expect(await usage("limited_playCallsAccount")).toBe(accountBefore + 1);
  });
});

describe("the room's code for a refused kept envelope", () => {
  it("answers server_busy when the payer's kept-envelope day is spent", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    await spendMany(`keptEnvelopes:${acc.accountId}`, [{ scope: "keptEnvelopes", key: "a" }], SCOPES.keptEnvelopes.limit);
    const room = `account:${acc.accountId}`;
    const { client } = await join(a, "account");
    client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId)));
    // Formerly `rate_limited`.
    expect((await client.nextOfType("error")).code).toBe("server_busy");
    expect(await pendingCount(room)).toBe(0);
    client.ws.close(1000, "bye");
  }, 120_000);

  it("answers server_busy past the service-wide guard", async () => {
    await runInDurableObject(budget(), async (o: GlobalBudget, state) => {
      await o.flush();
      await state.storage.deleteAll();
    });
    await budget().addRows(KEEP_AT);
    rows.forgetGuard();
    // Formerly `rate_limited`.
    expect(await keepOne()).toBe("server_busy");
    await runInDurableObject(budget(), async (o: GlobalBudget, state) => {
      await o.flush();
      await state.storage.deleteAll();
    });
  });

  it(`keeps rate_limited for a full queue of ${PENDING_MAX_PER_DEVICE}`, async () => {
    rows.forgetGuard();
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const { client } = await join(a, "account");
    for (let i = 0; i < PENDING_MAX_PER_DEVICE; i++) {
      client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId)));
    }
    await waitFor(async () => (await pendingCount(room)) === PENDING_MAX_PER_DEVICE);
    client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId)));
    expect((await client.nextOfType("error")).code).toBe("rate_limited");
    client.ws.close(1000, "bye");
  });
});
