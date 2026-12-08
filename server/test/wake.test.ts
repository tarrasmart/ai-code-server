import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { clearFcmCache } from "../src/push/fcm";
import { testId } from "./accounts";
import { api, captureLogs } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import {
  CANARY,
  type FcmMock,
  type TestLinkDevice,
  account,
  addDevice,
  envelopeText,
  errorCode,
  join,
  rawEnvOf,
  sendText,
  serveFcm,
  setPushToken,
  waitFor,
} from "./link";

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

afterEach(() => {
  vi.restoreAllMocks();
});

function wake(from: TestLinkDevice, body: Record<string, unknown>): Promise<Response> {
  return api("/v1/wake", { method: "POST", headers: { Authorization: `Bearer ${from.token}` }, body: JSON.stringify(body) });
}

/** The whole FCM message carries the wake fields and nothing else. */
function expectOnlyWake(body: Record<string, unknown>, fcmToken: string, wakeId: string): void {
  expect(body).toEqual({
    message: {
      token: fcmToken,
      data: { t: "wake", r: wakeId },
      android: { priority: "HIGH", ttl: "60s", collapse_key: expect.stringMatching(/^w-[A-Za-z0-9_-]{8}$/) },
    },
  });
}

describe("wake pushes", () => {
  it("send only `wake` and the wake ID through FCM HTTP v1 with a service-account token reused across sends", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    await setPushToken(b, "fcm:token-b");
    const ids = [testId(), testId()];
    const lines = await captureLogs(async () => {
      for (const wakeId of ids) {
        const res = await wake(a, { to: b.deviceId, room: "account", wakeId });
        expect(res.status).toBe(202);
      }
    });
    expect(lines).toEqual([]);
    expect(fcm.sends).toHaveLength(2);
    fcm.sends.forEach((s, i) => {
      expectOnlyWake(s.body, "fcm:token-b", ids[i] as string);
      expect(s.authorization).toBe("Bearer ya29.test-1");
      for (const secret of [acc.accountId, a.deviceId, b.deviceId, "account", CANARY]) {
        expect(s.text).not.toContain(secret);
      }
    });
    const collapse = (s: (typeof fcm.sends)[number]): unknown => ((s.body.message as Record<string, unknown>).android as Record<string, unknown>).collapse_key;
    expect(collapse(fcm.sends[0]!)).toBe(collapse(fcm.sends[1]!));
    expect(fcm.tokenRequests).toHaveLength(1);
    const req = fcm.tokenRequests[0]!;
    expect(req.form.grant_type).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(req.assertion.scope).toBe("https://www.googleapis.com/auth/firebase.messaging");
    expect(req.header).toMatchObject({ alg: "RS256", kid: "test-key-1" });
    expect((req.assertion.exp as number) - (req.assertion.iat as number)).toBe(3600);
  });

  it("refuse devices outside the account, devices without a push token, bad bodies and removed callers", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const guest = await addDevice(acc, false);
    const foreign = await addDevice(await account(google));
    await setPushToken(foreign, "fcm:foreign");
    await setPushToken(guest, "fcm:guest");
    expect(await errorCode(await wake(a, { to: foreign.deviceId, room: "account", wakeId: testId() }))).toBe("not_member");
    expect(await errorCode(await wake(a, { to: guest.deviceId, room: "account", wakeId: testId() }))).toBe("not_member");
    expect(await errorCode(await wake(guest, { to: a.deviceId, room: "account", wakeId: testId() }))).toBe("not_member");
    expect(await errorCode(await wake(a, { to: b.deviceId, room: "account", wakeId: testId() }))).toBe("not_found");
    for (const body of [{ to: a.deviceId, room: "account", wakeId: testId() }, { to: b.deviceId, room: "pair:00", wakeId: testId() }, { to: b.deviceId, room: "account", wakeId: "x" }, {}]) {
      expect((await wake(a, body)).status).toBe(400);
    }
    await env.DB.prepare("UPDATE devices SET status = 'removed' WHERE device_id = ?").bind(a.deviceId).run();
    expect(await errorCode(await wake(a, { to: b.deviceId, room: "account", wakeId: testId() }))).toBe("device_removed");
    expect(fcm.sends).toHaveLength(0);
  });

  it("delete the push token when FCM answers UNREGISTERED, and log codes only when FCM fails", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    await setPushToken(b, "fcm:stale");
    fcm.status = 404;
    expect(await errorCode(await wake(a, { to: b.deviceId, room: "account", wakeId: testId() }))).toBe("not_found");
    expect(await env.DB.prepare("SELECT 1 FROM push_tokens WHERE device_id = ?").bind(b.deviceId).first()).toBeNull();

    await setPushToken(b, "fcm:fresh");
    fcm.status = 500;
    const lines = await captureLogs(async () => {
      expect(await errorCode(await wake(a, { to: b.deviceId, room: "account", wakeId: testId() }))).toBe("internal");
    });
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([{ event: "wake_failed", code: "fcm_send", status: 500 }]);
    expect(await env.DB.prepare("SELECT 1 FROM push_tokens WHERE device_id = ?").bind(b.deviceId).first()).not.toBeNull();

    const saved = env.FCM_SERVICE_ACCOUNT;
    (env as { FCM_SERVICE_ACCOUNT?: string }).FCM_SERVICE_ACCOUNT = undefined;
    try {
      const missing = await captureLogs(async () => {
        expect(await errorCode(await wake(a, { to: b.deviceId, room: "account", wakeId: testId() }))).toBe("internal");
      });
      expect(missing.map((l) => JSON.parse(l) as unknown)).toEqual([{ event: "config_missing", code: "fcm_service_account" }]);
    } finally {
      (env as { FCM_SERVICE_ACCOUNT?: string }).FCM_SERVICE_ACCOUNT = saved;
    }
  });

  it("allow 30 an hour per target device", async () => {
    const acc = await account(google);
    const [a, b, c] = [await addDevice(acc), await addDevice(acc), await addDevice(acc)];
    await setPushToken(b, "fcm:b");
    for (let i = 0; i < 15; i++) {
      expect((await wake(a, { to: b.deviceId, room: "account", wakeId: testId() })).status).toBe(202);
      expect((await wake(c, { to: b.deviceId, room: "account", wakeId: testId() })).status).toBe(202);
    }
    const res = await wake(a, { to: b.deviceId, room: "account", wakeId: testId() });
    expect(res.status).toBe(429);
    expect(fcm.sends).toHaveLength(30);
  });

  it("tell the waker `no_token` when a room's `send` with `wake` targets a device without a push token", async () => {
    // Before, the waker heard nothing and showed "asked it to wake up".
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "attention"), true));
    const err = await ca.nextOfType("error");
    expect(err).toEqual({ type: "error", code: "no_token", message: "That device can't be woken.", to: b.deviceId });
    expect(fcm.sends).toHaveLength(0);
    // The envelope is still kept: the device fetches it when it joins by itself.
    const { client: cb, welcome } = await join(b, "account");
    expect(welcome.pending).toBe(1);
    ca.ws.close(1000, "done");
    cb.ws.close(1000, "done");
  });

  it("send no `no_token` for a send without `wake` or to a device with a push token", async () => {
    // Negative: the next error the sender gets is the one its later bad send causes, never `no_token`.
    const acc = await account(google);
    const [a, b, c] = [await addDevice(acc), await addDevice(acc), await addDevice(acc)];
    await setPushToken(c, "fcm:c");
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "attention")));
    ca.send(sendText(c.deviceId, envelopeText(room, a.deviceId, c.deviceId, "attention"), true));
    await waitFor(() => fcm.sends.length === 1);
    ca.send({ type: "send", to: b.deviceId, env: null });
    expect((await ca.nextOfType("error")).code).toBe("bad_request");
    ca.ws.close(1000, "done");
  });

  it("go out from a room's `send` with `wake`, with a fresh wake ID the woken device fetches with", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    await setPushToken(b, "fcm:room-b");
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const envText = envelopeText(room, a.deviceId, b.deviceId, "attention");
    ca.send(sendText(b.deviceId, envText, true));
    await waitFor(() => fcm.sends.length === 1);
    const r = ((fcm.sends[0]!.body.message as Record<string, unknown>).data as Record<string, string>).r as string;
    expectOnlyWake(fcm.sends[0]!.body, "fcm:room-b", r);
    expect(r).toMatch(/^[0-7][0-9a-hjkmnp-tv-z]{25}$/);
    expect(fcm.sends[0]!.text).not.toContain(CANARY);
    const { client: cb, welcome } = await join(b, "account");
    expect(welcome.pending).toBe(1);
    cb.send({ type: "fetch", wakeId: r });
    expect(rawEnvOf(await cb.nextTextOfType("deliver"))).toBe(envText);
    ca.ws.close(1000, "done");
    cb.ws.close(1000, "done");
  });
});
