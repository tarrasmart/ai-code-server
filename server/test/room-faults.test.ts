// A change that D1 already committed (Start over asked or cancelled, a guest
// phone removed) is answered as done when the account room's Durable Object call fails once, the room is told once
// more after the answer, the listed devices are woken, and an app retry is answered as done (never 500, never 404).
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import type { LinkEnv } from "../src/env";
import worker from "../src/index";
import { clearFcmCache } from "../src/push/fcm";
import { BASE, captureLogs } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { type FcmMock, type TestAccount, type TestLinkDevice, account, addDevice, join, serveFcm, setPushToken, waitFor } from "./link";

let google: Google;
let fcm: FcmMock;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  clearFcmCache();
  serveGoogle(google);
  fcm = serveFcm(google);
});

type RoomMethod = "resetPending" | "removeDevice";

/**
 * The real `SIGNAL_ROOM` namespace, except that the first `failures` calls of `method` on any room throw as a passing
 * Durable Object error would. `calls` counts every call of `method`, failed or not.
 */
function flakyRooms(method: RoomMethod, failures: number): { env: LinkEnv; calls: () => number } {
  const base = env as unknown as LinkEnv;
  let calls = 0;
  const namespace = new Proxy(base.SIGNAL_ROOM, {
    get(target, prop) {
      if (prop === "get") {
        return (id: DurableObjectId) => {
          const stub = target.get(id);
          return new Proxy(stub, {
            get(s, name) {
              // An RPC stub's methods are called on the stub itself (`apply` and `bind` are sent as RPC calls).
              const real = s as unknown as Record<string | symbol, (...a: unknown[]) => Promise<unknown>>;
              if (name !== method) {
                return typeof name === "string" && name !== "then" ? (...args: unknown[]) => real[name]!(...args) : real[name];
              }
              return async (...args: unknown[]) => {
                calls += 1;
                if (calls <= failures) {
                  throw new Error("Durable Object reset because its code was updated.");
                }
                return real[name]!(...args);
              };
            },
          });
        };
      }
      const value = (target as unknown as Record<string | symbol, unknown>)[prop];
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { env: { ...base, SIGNAL_ROOM: namespace }, calls: () => calls };
}

/** One request through the real entry with `bindings`; resolves after its `waitUntil` work has finished too. */
async function call(bindings: LinkEnv, path: string, init: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch!(new Request(`${BASE}${path}`, init) as Request<unknown, IncomingRequestCfProperties>, bindings, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** A Pro account with two listed devices, the second with a push token, and the guest phone that asks to start over. */
async function lostAll(): Promise<{ acc: TestAccount; a: TestLinkDevice; b: TestLinkDevice; guest: TestLinkDevice }> {
  const acc = await account(google);
  const a = await addDevice(acc);
  const b = await addDevice(acc);
  const guest = await addDevice(acc, false);
  await setPushToken(b, `fcm-of-${b.deviceId}`);
  return { acc, a, b, guest };
}

const wakesTo = (d: TestLinkDevice): number => fcm.sends.filter((s) => s.text.includes(`fcm-of-${d.deviceId}`)).length;

async function resetAt(accountId: string): Promise<number | null> {
  return (await env.DB.prepare("SELECT reset_at FROM accounts WHERE account_id = ?").bind(accountId).first<{ reset_at: number | null }>())!.reset_at;
}

describe("Start over when the account room fails once", () => {
  it("answers the stored time, wakes the listed devices and tells the room on its retry after the answer", async () => {
    const { acc, a, b } = await lostAll();
    const { client: room } = await join(a, "account");
    const flaky = flakyRooms("resetPending", 1);
    let res: Response | undefined;
    const logs = await captureLogs(async () => {
      res = await call(flaky.env, "/v1/devices/reset", { method: "POST", headers: { Authorization: `Bearer ${acc.session}` }, body: "{}" });
    });

    expect(res!.status).toBe(200);
    const { resetAt: answered } = (await res!.json()) as { resetAt: number };
    expect(await resetAt(acc.accountId)).toBe(answered);
    expect(logs.some((l) => l.includes('"rooms_not_told"') && l.includes('"reset_pending"'))).toBe(true);
    // The retry after the answer reached the room, and the device with a push token was woken.
    expect(flaky.calls()).toBe(2);
    expect(await room.nextOfType("reset_pending")).toEqual({ type: "reset_pending", resetAt: answered });
    await waitFor(() => wakesTo(b) === 1);
    room.ws.close();
  });

  it("tells the room and wakes the devices again on a repeat, so a first call that told no one is made good", async () => {
    const { acc, a, b } = await lostAll();
    // The first call loses both room calls (its own and the retry), as a longer outage would.
    const down = flakyRooms("resetPending", 2);
    const first = await call(down.env, "/v1/devices/reset", { method: "POST", headers: { Authorization: `Bearer ${acc.session}` }, body: "{}" });
    expect(first.status).toBe(200);
    const { resetAt: answered } = (await first.json()) as { resetAt: number };
    await waitFor(() => wakesTo(b) === 1);

    const { client: room } = await join(a, "account");
    const again = await call(env as unknown as LinkEnv, "/v1/devices/reset", {
      method: "POST",
      headers: { Authorization: `Bearer ${acc.session}` },
      body: "{}",
    });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ resetAt: answered });
    expect(await room.nextOfType("reset_pending")).toEqual({ type: "reset_pending", resetAt: answered });
    await waitFor(() => wakesTo(b) === 2);
    room.ws.close();
  });
});

describe("cancelling Start over when the account room fails once", () => {
  it("answers 204, wakes the other devices and tells the room on its retry after the answer", async () => {
    const { acc, a, b } = await lostAll();
    const asked = await call(env as unknown as LinkEnv, "/v1/devices/reset", {
      method: "POST",
      headers: { Authorization: `Bearer ${acc.session}` },
      body: "{}",
    });
    expect(asked.status).toBe(200);
    await waitFor(() => wakesTo(b) === 1);
    const { client: room } = await join(b, "account");

    const flaky = flakyRooms("resetPending", 1);
    const res = await call(flaky.env, "/v1/devices/reset", { method: "DELETE", headers: { Authorization: `Bearer ${a.token}` } });

    expect(res.status).toBe(204);
    expect(await resetAt(acc.accountId)).toBeNull();
    expect(flaky.calls()).toBe(2);
    expect(await room.nextOfType("reset_pending")).toEqual({ type: "reset_pending", resetAt: null, by: a.deviceId });
    await waitFor(() => wakesTo(b) === 2);

    // A repeat finds nothing to clear: 204, and no second "cancelled" claim to the room.
    const repeat = await call(flaky.env, "/v1/devices/reset", { method: "DELETE", headers: { Authorization: `Bearer ${a.token}` } });
    expect(repeat.status).toBe(204);
    expect(flaky.calls()).toBe(2);
    room.ws.close();
  });
});

describe("removing a guest phone when the account room fails once", () => {
  it("answers 204 for a removal that worked, cuts the phone off on the retry, and a repeat is 204 too", async () => {
    const acc = await account(google);
    const guest = await addDevice(acc, false);
    const flaky = flakyRooms("removeDevice", 1);
    let res: Response | undefined;
    const logs = await captureLogs(async () => {
      res = await call(flaky.env, `/v1/account/phones/${guest.deviceId}`, { method: "DELETE", headers: { Authorization: `Bearer ${acc.session}` } });
    });

    expect(res!.status).toBe(204);
    expect(logs.some((l) => l.includes('"rooms_not_told"') && l.includes('"phone_removed"'))).toBe(true);
    expect(flaky.calls()).toBe(2);
    const row = await env.DB.prepare("SELECT status FROM devices WHERE device_id = ?").bind(guest.deviceId).first<{ status: string }>();
    expect(row?.status).toBe("removed");

    const again = await call(env as unknown as LinkEnv, `/v1/account/phones/${guest.deviceId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${acc.session}` },
    });
    expect(again.status).toBe(204);
  });

  it("answers 204 to a double tap: both calls at once, one removal", async () => {
    const acc = await account(google);
    const guest = await addDevice(acc, false);
    const init = { method: "DELETE", headers: { Authorization: `Bearer ${acc.session}` } };
    const both = await Promise.all([
      call(env as unknown as LinkEnv, `/v1/account/phones/${guest.deviceId}`, init),
      call(env as unknown as LinkEnv, `/v1/account/phones/${guest.deviceId}`, init),
    ]);
    expect(both.map((r) => r.status)).toEqual([204, 204]);
  });

  it("still refuses another account's phone and a listed phone", async () => {
    const acc = await account(google);
    const listed = await addDevice(acc, true);
    const other = await account(google);
    const theirs = await addDevice(other, false);
    const mine = await call(env as unknown as LinkEnv, `/v1/account/phones/${listed.deviceId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${acc.session}` },
    });
    expect(mine.status).toBe(409);
    const foreign = await call(env as unknown as LinkEnv, `/v1/account/phones/${theirs.deviceId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${acc.session}` },
    });
    expect(foreign.status).toBe(404);
  });
});
