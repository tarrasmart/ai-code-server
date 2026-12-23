// The per-account day buckets fit the design point (an account with 4 devices, 6 agent sessions ending a
// turn every 3 minutes for 16 hours, two shares of five members) with at least a 2x margin, from the shipped clients'
// real call rates; share rooms count their kept envelopes and wakes in buckets of the share, after the
// full-queue check; Play calls have per-install buckets; a refusal is counted for the quota watch; expired
// kept envelopes are swept on 5-minute boundaries. Holds the table this file checks.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { ApiError } from "../src/http/errors";
import { SCOPES, limitKeptEnvelopes, limitPlayCalls, limitVerifiedDevice, limitWake } from "../src/limits/limits";
import { PENDING_MAX_PER_DEVICE, PENDING_SWEEP_MS } from "../src/link/limits";
import { clearPlayCache } from "../src/purchases/play";
import { signIn, spendMany, testId } from "./accounts";
import { type Google, newGoogle, serveGoogle } from "./google";
import { flushLimiter, storedCount } from "./limiter";
import { account, addDevice, addMember, createShare, envelopeText, join, sendText, usage, waitFor } from "./link";
import { purchaseToken, servePlay, subscription, verify } from "./play";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  clearPlayCache();
  serveGoogle(google);
});

const DAY = 86_400_000;

async function outcome(call: Promise<void>): Promise<string> {
  try {
    await call;
    return "allowed";
  } catch (e) {
    return e instanceof ApiError ? e.code : String(e);
  }
}

/** Runs `n` calls in batches at once and answers how many were allowed. */
async function allowed(n: number, call: (i: number) => Promise<void>): Promise<number> {
  let ok = 0;
  for (let done = 0; done < n; ) {
    const batch = Math.min(200, n - done);
    const results = await Promise.all(Array.from({ length: batch }, (_, j) => outcome(call(done + j))));
    ok += results.filter((r) => r === "allowed").length;
    done += batch;
  }
  return ok;
}

/** The design point's counts, from the shipped clients' rates. */
const HOURS = 16;
/** 4 devices: the host and 3 phones or tablets to wake or keep for. */
const TARGETS = 3;

/** The day's count of `key` in the object `name` (a `hitMany` row), after writing what waits in memory. */
async function counted(name: string, key: string): Promise<number> {
  await flushLimiter(name);
  const row = await storedCount<Record<string, number> | number>(name, name.split(":")[0] as string, DAY);
  // Formerly a one-bucket object kept a plain number; read it as the account's own day, so a test fails on its count.
  if (typeof row === "number") {
    return key === "a" ? row : 0;
  }
  return row?.[key] ?? 0;
}

describe("wakes and kept envelopes past their day", () => {
  // The design point's wake and kept-envelope sizes moved to 1x (`rows-guard.test.ts`).
  it("counts a refused wake or kept envelope for the quota watch, once per window", async () => {
    const acc = testId();
    await spendMany(`keptEnvelopes:${acc}`, [{ scope: "keptEnvelopes", key: "a" }], SCOPES.keptEnvelopes.limit);
    const before = await usage("limited_keptEnvelopes");
    expect(await outcome(limitKeptEnvelopes(env, acc))).toBe("rate_limited");
    expect(await outcome(limitKeptEnvelopes(env, acc))).toBe("rate_limited");
    expect(await usage("limited_keptEnvelopes")).toBe(before + 1);
  }, 120_000);
});

describe("a share room's kept envelopes and wakes count in the share's buckets", () => {
  it("keeps a share's envelopes in its own day and leaves the sharer's account room its whole day", async () => {
    const sharer = testId();
    const [one, two, three] = [testId(), testId(), testId()];
    expect(await allowed(SCOPES.keptShare.limit, () => limitKeptEnvelopes(env, sharer, one))).toBe(SCOPES.keptShare.limit);
    expect(await outcome(limitKeptEnvelopes(env, sharer, one))).toBe("rate_limited");
    expect(await allowed(SCOPES.keptShares.limit - SCOPES.keptShare.limit, () => limitKeptEnvelopes(env, sharer, two))).toBe(
      SCOPES.keptShares.limit - SCOPES.keptShare.limit,
    );
    // The sharer's shares together are spent; its own account room is not touched.
    expect(await outcome(limitKeptEnvelopes(env, sharer, three))).toBe("rate_limited");
    expect(await outcome(limitKeptEnvelopes(env, sharer))).toBe("allowed");
    expect(await counted(`keptEnvelopes:${sharer}`, "a")).toBe(1);
  }, 120_000);

  it("wakes asked in a share count in the share's day, never the target account's own", async () => {
    const target = testId();
    const share = testId();
    // A share's wakes to one device have their own hour, so the day is spread over enough devices.
    const devices = Math.ceil(SCOPES.wakeShare.limit / SCOPES.wakeShareHour.limit);
    expect(await allowed(SCOPES.wakeShare.limit, (i) => limitWake(env, target, `dev${i % devices}`, share))).toBe(SCOPES.wakeShare.limit);
    expect(await outcome(limitWake(env, target, "devX", share))).toBe("rate_limited");
    expect(await outcome(limitWake(env, target, "devX"))).toBe("allowed");
    expect(await counted(`wake:${target}`, "a")).toBe(1);
  }, 120_000);

  it("counts a member's envelope kept for the absent sharing device in the share's bucket, not the sharer's account room's", async () => {
    const owner = await account(google);
    const sharerDevice = await addDevice(owner);
    const shareId = await createShare(sharerDevice, "terminal");
    const macc = await account(google, "free");
    const mdev = await addDevice(macc, false);
    await addMember(shareId, macc, mdev.deviceId, "allowed");
    const room = `share:${shareId}`;
    const { client } = await join(mdev, room);
    client.send(sendText(sharerDevice.deviceId, envelopeText(room, mdev.deviceId, sharerDevice.deviceId)));
    const roomStub = env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(room));
    await waitFor(async () => (await runInDurableObject(roomStub, async (_o, state) => (await state.storage.list({ prefix: "pending:" })).size)) === 1);
    const name = `keptEnvelopes:${owner.accountId}`;
    expect(await counted(name, `s:${shareId}`)).toBe(1);
    expect(await counted(name, "s")).toBe(1);
    expect(await counted(name, "a")).toBe(0);
    client.ws.close(1000, "bye");
  });

  it(`counts a kept envelope only once the device's queue of ${PENDING_MAX_PER_DEVICE} takes it`, async () => {
    const acc = await account(google);
    const a = await addDevice(acc);
    const b = await addDevice(acc);
    const room = `account:${acc.accountId}`;
    const { client } = await join(a, "account");
    const extra = 6;
    for (let i = 0; i < PENDING_MAX_PER_DEVICE + extra; i++) {
      client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId)));
    }
    for (let i = 0; i < extra; i++) {
      expect((await client.nextOfType("error")).code).toBe("rate_limited");
    }
    // Formerly every send to the absent device was counted, the refused ones too.
    expect(await counted(`keptEnvelopes:${acc.accountId}`, "a")).toBe(PENDING_MAX_PER_DEVICE);
    client.ws.close(1000, "bye");
  });
});

describe("one install's Play calls leave the account's other phones room", () => {
  it(`stops one install at ${SCOPES.playCallsDevice.limit} an hour while another install of the account goes on`, async () => {
    const acc = testId();
    expect(await allowed(SCOPES.playCallsDevice.limit, () => limitPlayCalls(env, acc, "i:loop"))).toBe(SCOPES.playCallsDevice.limit);
    expect(await outcome(limitPlayCalls(env, acc, "i:loop"))).toBe("rate_limited");
    expect(await outcome(limitPlayCalls(env, acc, "i:other"))).toBe("allowed");
  });

  it(`stops one install at ${SCOPES.playCallsDeviceDay.limit} a day, the account's day at ${SCOPES.playCallsAccountDay.limit}`, async () => {
    const acc = testId();
    await spendMany(`playCallsAccount:${acc}`, [{ scope: "playCallsDeviceDay", key: "e:i:loop" }], SCOPES.playCallsDeviceDay.limit);
    expect(await outcome(limitPlayCalls(env, acc, "i:loop"))).toBe("rate_limited");
    expect(await outcome(limitPlayCalls(env, acc, "i:other"))).toBe("allowed");
    // 4 phones at about 5 a day, one looping to its 30: far under the account's day.
    expect(SCOPES.playCallsAccountDay.limit).toBeGreaterThanOrEqual(2 * (3 * 5 + SCOPES.playCallsDeviceDay.limit));
  });

  it("POST /v1/purchases/verify counts a signed-in call in its install's buckets", async () => {
    const play = servePlay(google);
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    const one = await signIn(google, `d411-26-${crypto.randomUUID()}`);
    const installHash = `loop${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    for (let i = 0; i < SCOPES.playCallsDevice.limit; i++) {
      expect((await verify(google, { productId: "code_pro", purchaseToken: token, session: one.session, installHash })).status).toBe(200);
    }
    const looped = await verify(google, { productId: "code_pro", purchaseToken: token, session: one.session, installHash });
    expect(looped.status).toBe(429);
    // Another phone of the account still reaches Play.
    expect((await verify(google, { productId: "code_pro", purchaseToken: token, session: one.session })).status).toBe(200);
  }, 120_000);
});

describe("device tokens fit ten always-on devices and the CLI", () => {
  it(`allows ${SCOPES.deviceTokenAccount.limit} POST /v1/device/token tokens an account a day`, async () => {
    // Ten devices renewing hourly 240, a start per turn-end wake (120 an hour per device: the `notification` and approval
    // wakes it also counts come within about a minute of it, while the process it started still runs), the CLI about 200;
    // The day is sized at 1x of it.
    const TURN_END_WAKES_PER_HOUR = 120;
    const designPoint = 10 * 24 + TARGETS * TURN_END_WAKES_PER_HOUR * HOURS + 200;
    expect(SCOPES.deviceTokenAccount.limit).toBeGreaterThanOrEqual(designPoint);
    const acc = testId();
    const limit = SCOPES.deviceTokenAccount.limit;
    const devices = Math.ceil(limit / SCOPES.deviceToken.limit);
    expect(await allowed(limit, (i) => limitVerifiedDevice(env, acc, `dev${i % devices}`))).toBe(limit);
    expect(await outcome(limitVerifiedDevice(env, acc, "devNew"))).toBe("rate_limited");
  }, 240_000);
});

describe("expired kept envelopes are swept on 5-minute boundaries", () => {
  it("sets the room's alarm on a sweep boundary, so many envelopes share one alarm", async () => {
    const acc = await account(google);
    const a = await addDevice(acc);
    const b = await addDevice(acc);
    const room = `account:${acc.accountId}`;
    const { client } = await join(a, "account");
    for (let i = 0; i < 3; i++) {
      client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId)));
    }
    const roomStub = env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(room));
    await waitFor(async () => (await runInDurableObject(roomStub, async (_o, state) => (await state.storage.list({ prefix: "pending:" })).size)) === 3);
    const alarm = await runInDurableObject(roomStub, async (_o, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    expect((alarm as number) % PENDING_SWEEP_MS).toBe(0);
    client.ws.close(1000, "bye");
  });
});

// One account's worst day of rows written is restated with the 1x sizes in `rows-guard.test.ts`.

