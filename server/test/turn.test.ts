import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { api, captureLogs } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { account, addDevice, CANARY, errorCode, everyRow, usage } from "./link";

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

function turn(token: string | null, body: unknown = {}): Promise<Response> {
  return api("/v1/turn", {
    method: "POST",
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

describe("POST /v1/turn (route 15)", () => {
  it("answers TURN off (404 not_found) to a Pro device, so the app goes from direct to the relay", async () => {
    const pro = await addDevice(await account(google, "pro"));
    const trial = await addDevice(await account(google, "trial"));
    const before = await usage("turn_credentials");
    for (const d of [pro, trial]) {
      const res = await turn(d.token);
      expect(res.status).toBe(404);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(["error"]);
      expect((body.error as { code: string }).code).toBe("not_found");
      expect(body).not.toHaveProperty("iceServers");
    }
    // Nothing is minted, so nothing is counted.
    expect(await usage("turn_credentials")).toBe(before);
  });

  it("needs a device token and Pro", async () => {
    expect(await errorCode(await turn(null))).toBe("unauthenticated");
    expect(await errorCode(await turn("not-a-token"))).toBe("unauthenticated");
    const free = await addDevice(await account(google, "free"));
    const res = await turn(free.token);
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("plan_required");
    const acc = await account(google, "pro");
    const session = await turn(acc.session);
    expect(session.status).toBe(401);
  });

  it("refuses a removed device at once", async () => {
    const d = await addDevice(await account(google, "pro"));
    await env.DB.prepare("UPDATE devices SET status = 'removed', removed_at = ? WHERE device_id = ?").bind(Date.now(), d.deviceId).run();
    expect(await errorCode(await turn(d.token))).toBe("device_removed");
  });

  it("stores and logs nothing from the body", async () => {
    const d = await addDevice(await account(google, "pro"));
    const logs = await captureLogs(async () => {
      const res = await turn(d.token, { peer: CANARY, sdp: CANARY });
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(CANARY);
    });
    expect(logs.join("\n")).not.toContain(CANARY);
    expect(await everyRow()).not.toContain(CANARY);
  });
});
