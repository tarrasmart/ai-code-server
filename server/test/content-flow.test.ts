import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { deviceToken, newDevice, nextIp, register, registerBody } from "./accounts";
import { api, captureLogs } from "./client";
import { appCheckToken, type Google, idToken, newGoogle, serveGoogle } from "./google";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  serveGoogle(google);
});

const TABLES = [
  "accounts",
  "devices",
  "push_tokens",
  "device_lists",
  "shares",
  "share_members",
  "purchases",
  "founder_sales",
  "deletions",
  "usage_daily",
  "milestones_daily",
];

async function everyRow(): Promise<string> {
  const decoder = new TextDecoder();
  const parts: string[] = [];
  for (const table of TABLES) {
    const { results } = await env.DB.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>();
    for (const row of results) {
      for (const v of Object.values(row)) {
        parts.push(Array.isArray(v) ? decoder.decode(new Uint8Array(v as number[])) : String(v));
      }
    }
  }
  return parts.join("\n");
}

describe("no content in logs or D1 across the routes", () => {
  it("keeps the Google identity, every token and the client IP out of D1 and out of every log line", async () => {
    const uid = "canary-firebase-uid-7f3a";
    const email = "canary.person@example.com";
    const name = "Canary Q Person";
    const ip = nextIp();
    const id = await idToken(google.firebase[0]!, { sub: uid, email, name });
    const appCheck = await appCheckToken(google.appCheck[0]!);
    const device = await newDevice();
    let sessionToken = "";
    let devToken = "";
    const lines = await captureLogs(async () => {
      const res = await api("/v1/account/session", {
        method: "POST",
        headers: { Authorization: `Bearer ${id}`, "X-Firebase-AppCheck": appCheck, "CF-Connecting-IP": ip },
        body: JSON.stringify({ installHash: "canaryInstallHash0001" }),
      });
      sessionToken = ((await res.json()) as { accountSession: string }).accountSession;
      expect((await register(sessionToken, await registerBody(device))).status).toBe(201);
      const token = await deviceToken(device);
      devToken = token.body.deviceToken as string;
      const auth = { Authorization: `Bearer ${devToken}` };
      expect((await api("/v1/devices", { headers: auth })).status).toBe(200);
      expect((await api("/v1/devices/push", { method: "PUT", headers: auth, body: JSON.stringify({ fcmToken: "canary:fcm" }) })).status).toBe(204);
      const refused = await api("/v1/devices", { headers: { Authorization: `Bearer ${devToken}x` } });
      expect(await refused.text()).not.toContain(devToken);
      const bad = await api("/v1/devices/register", {
        method: "POST",
        headers: { Authorization: `Bearer ${sessionToken}` },
        body: JSON.stringify({ deviceId: email }),
      });
      expect(await bad.text()).not.toContain(email);
    });
    expect(lines).toEqual([]);
    const stored = await everyRow();
    for (const canary of [uid, email, name, ip, id, appCheck, sessionToken, devToken, "canaryInstallHash0001"]) {
      expect(stored).not.toContain(canary);
    }
    expect(stored).toContain("canary:fcm");
  });

  it("logs a missing secret as a code only", async () => {
    const saved = env.SESSION_KEY;
    (env as { SESSION_KEY?: string }).SESSION_KEY = "broken";
    try {
      const lines = await captureLogs(async () => {
        const res = await api("/v1/devices", { headers: { Authorization: "Bearer a.b.c" } });
        expect(res.status).toBe(500);
      });
      expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([{ event: "config_missing", code: "session_key" }]);
    } finally {
      (env as { SESSION_KEY?: string }).SESSION_KEY = saved;
    }
  });
});
