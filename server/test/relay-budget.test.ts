import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { utcDay } from "../src/day";
import { type GlobalBudget, syncGlobalBudget } from "../src/link/global-budget";
import { DO_REQUESTS_PER_DAY, DO_SECONDS_PER_DAY } from "../src/link/limits";
import { relayPercents } from "../src/link/rows";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { account, addDevice, mustOpen } from "./link";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  serveGoogle(google);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const budget = () => env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day"));

describe("global relay budget", () => {
  it("takes the Cron's measured use, refuses new relays at 80 % and closes open ones at 90 %", async () => {
    // Staging scales both stops to its 10 % (80 % and 90 % become 10 % and 11.25 %); the figures below scale with them.
    const k = relayPercents(env.ENVIRONMENT).busy / 80;
    const day = utcDay(Date.now());
    await env.DB.batch([
      env.DB.prepare("INSERT INTO usage_daily (day, metric, value) VALUES (?, 'do_gb_s', ?)").bind(day, Math.round(1300 * k)),
      env.DB.prepare("INSERT INTO usage_daily (day, metric, value) VALUES (?, 'do_requests', ?)").bind(day, Math.round(5000 * k)),
    ]);
    await syncGlobalBudget(env);
    const synced = await budget().check();
    expect(synced.percent).toBeCloseTo(10 * k, 1);
    expect(synced.busy).toBe(false);

    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const res = await api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ peer: b.deviceId, room: "account" }) });
    const t = (await res.json()) as { ticket: string };
    const ca = await mustOpen(`/v1/relay/${t.ticket}`, a.token);
    const cb = await mustOpen(`/v1/relay/${t.ticket}`, b.token);

    await budget().report(DO_SECONDS_PER_DAY * 0.81 * k, 0);
    const busy = await api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ peer: b.deviceId, room: "account" }) });
    expect(busy.status).toBe(429);
    const body = (await busy.json()) as { error: { code: string; retryAfterMs: number } };
    expect(body.error.code).toBe("relay_busy");
    expect(body.error.retryAfterMs).toBeGreaterThan(0);
    expect(body.error.retryAfterMs).toBeLessThanOrEqual(86_400_000);

    // Open sessions continue past the busy stop; signalling is never refused for the budget.
    ca.ws.send(new Uint8Array([1, 2, 3]));
    expect(new Uint8Array((await cb.next()) as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
    const room = await mustOpen("/v1/signal?room=account", a.token);
    expect((await room.nextOfType("welcome")).type).toBe("welcome");
    room.ws.close(1000, "done");

    await budget().report(0, DO_REQUESTS_PER_DAY * 0.9 * k * 20);
    expect((await budget().check()).stop).toBe(true);
    expect(await runDurableObjectAlarm(env.RELAY_SESSION.get(env.RELAY_SESSION.idFromName(t.ticket)))).toBe(true);
    expect(await ca.closed).toEqual({ code: 4429, reason: "relay_busy" });
  });

  it("keeps only today and yesterday, with numbers only", async () => {
    await budget().report(10, 100);
    const { runInDurableObject } = await import("cloudflare:test");
    // The day is written (and its alarm set) by the flush; each test starts from an empty budget.
    await runInDurableObject(budget(), async (o: GlobalBudget, state) => {
      await o.flush();
      await state.storage.put("day:2020-01-01", { doSeconds: 1, relaySeconds: 1, requests: 1, relayOpen: 1 });
    });
    expect(await runDurableObjectAlarm(budget())).toBe(true);
    const keys = await runInDurableObject(budget(), async (_o, state) => [...(await state.storage.list()).keys()]);
    expect(keys).toEqual([`day:${utcDay(Date.now())}`]);
    const value = await runInDurableObject(budget(), async (_o, state) => state.storage.get(`day:${utcDay(Date.now())}`));
    expect(Object.keys(value as object).sort()).toEqual(["doSeconds", "relayBytes", "relayOpen", "relaySeconds", "requests", "rows"]);
  });
});
