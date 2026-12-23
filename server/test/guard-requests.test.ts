// The guard counts Durable Object requests itself, in each isolate like rows (every RPC call, `fetch`,
// alarm, and incoming WebSocket message at 1/20), handed over with the rows; the Cron's analytics figure, when there
// is one, only raises it. Staging's guard acts at 10 % of rows and requests. Holds the order.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { limitKeptEnvelopes } from "../src/limits/limits";
import { PENDING_SWEEP_MS, PENDING_TTL_MS } from "../src/link/limits";
import * as rows from "../src/link/rows";
import { deviceToken, testId } from "./accounts";
import { type Google, newGoogle, serveGoogle } from "./google";
import { account, addDevice, envelopeText, join, sendText, waitFor } from "./link";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  serveGoogle(google);
});

const budget = () => env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day"));

/** The day's Durable Object requests the budget knows, after the isolate handed over what it counted. */
async function requests(): Promise<number> {
  await rows.reportRows(env);
  return ((await budget().rowsGuard()).requestsPercent * 100_000) / 100;
}

/** How many requests `act` adds to the budget's day. */
async function added(act: () => Promise<unknown>): Promise<number> {
  const before = await requests();
  await act();
  return (await requests()) - before;
}

describe("the guard counts Durable Object requests itself", () => {
  it("counts a limiter call, a room join, a POST /v1/device/token token and a room's sweep", async () => {
    // Formerly the budget's requests grew only by relay messages / 20 and the Cron's analytics figure.
    expect(await added(() => limitKeptEnvelopes(env, testId()))).toBeGreaterThanOrEqual(1);

    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    let client: Awaited<ReturnType<typeof join>>["client"] | undefined;
    expect(
      await added(async () => {
        client = (await join(a, "account")).client;
      }),
    ).toBeGreaterThanOrEqual(1);

    // `POST /v1/device/token`: its limiter call.
    expect(await added(() => deviceToken(b.device))).toBeGreaterThanOrEqual(1);

    // A sweep: the room's alarm, after a kept envelope expired.
    const room = `account:${acc.accountId}`;
    client?.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId)));
    const stub = env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(room));
    await waitFor(async () => (await runInDurableObject(stub, async (_o, s) => (await s.storage.list({ prefix: "pending:" })).size)) === 1);
    client?.ws.close(1000, "bye");
    await runInDurableObject(stub, async (_o, s) => {
      for (const [key, value] of await s.storage.list<{ expiresAt: number }>({ prefix: "pending:" })) {
        await s.storage.put(key, { ...value, expiresAt: Date.now() - PENDING_TTL_MS - PENDING_SWEEP_MS });
      }
      await s.storage.setAlarm(Date.now());
    });
    expect(await added(() => runDurableObjectAlarm(stub))).toBeGreaterThanOrEqual(1);
  });

  it("keeps the higher of its own count and the Cron's analytics figure", async () => {
    for (let i = 0; i < 20; i++) {
      await limitKeptEnvelopes(env, testId());
    }
    const own = await requests();
    expect(own).toBeGreaterThanOrEqual(20);
    // A lower analytics figure does not lower it; a higher one raises it.
    await budget().observe(0, 5);
    expect(await requests()).toBeGreaterThanOrEqual(own);
    await budget().observe(0, own + 1_000);
    expect(await requests()).toBeGreaterThanOrEqual(own + 1_000);
  });
});

describe("staging's guard acts at 10 %", () => {
  it("uses 10 % in staging and 70 % elsewhere, from the environment name the Worker already has", () => {
    expect(rows.guardPercents("staging")).toEqual({ keep: 10, relay: 10 });
    expect(rows.guardPercents("prod")).toEqual({ keep: 70, relay: 95 });
    expect(rows.guardPercents(undefined)).toEqual({ keep: 70, relay: 95 });
  });

  it("scales the relay's own stops in staging: new relays at 10 % of requests or duration, open ones at 11.25 %", async () => {
    expect(rows.relayPercents("staging")).toEqual({ busy: 10, stop: 11.25 });
    expect(rows.relayPercents("prod")).toEqual({ busy: 80, stop: 90 });
    expect(rows.relayPercents(undefined)).toEqual({ busy: 80, stop: 90 });
    await budget().observe(0, 9_000);
    expect(await budget().check()).toMatchObject({ busy: false, stop: false });
    // Formerly staging's relays went on to 80 % and 90 %, whatever its guard.
    await budget().observe(0, 10_000);
    expect(await budget().check()).toMatchObject({ busy: true, stop: false });
    await budget().observe(0, 11_250);
    expect(await budget().check()).toMatchObject({ busy: true, stop: true });
  });

  it("refuses a kept envelope in staging once the day passes 10 % of rows written", async () => {
    expect(env.ENVIRONMENT).toBe("staging");
    await budget().addRows(10_000);
    rows.forgetGuard();
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const { client } = await join(a, "account");
    client.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId)));
    // Formerly staging kept it until 70 %.
    expect((await client.nextOfType("error")).code).toBe("server_busy");
    client.ws.close(1000, "bye");
  });
});
