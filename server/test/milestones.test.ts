import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ipKey, nextIp } from "./accounts";
import { api, captureLogs } from "./client";
import { everyRow } from "./link";

const MARKER = "MILESTONE-CANARY-41c9";

function post(body: unknown, ip = nextIp(), headers: Record<string, string> = {}): Promise<Response> {
  return api("/v1/milestones", {
    method: "POST",
    headers: { "CF-Connecting-IP": ip, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function codeOf(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

async function rows(appVersion: string): Promise<Record<string, unknown>[]> {
  const { results } = await env.DB.prepare("SELECT * FROM milestones_daily WHERE app_version = ? ORDER BY milestone")
    .bind(appVersion)
    .all<Record<string, unknown>>();
  return results;
}

const today = (): string => new Date().toISOString().slice(0, 10);

describe("POST /v1/milestones (route 27)", () => {
  it("needs no auth, answers 204 and adds 1 to the day's row for the milestone and app version", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await post({ milestone: "workspace_ready", app_version: "9.1.0" });
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
    }
    expect((await post({ milestone: "survived_10_min_screen_off", app_version: "9.1.0" })).status).toBe(204);
    expect((await post({ milestone: "agent_session_within_24h", app_version: "9.1.0-rc1" })).status).toBe(204);
    expect(await rows("9.1.0")).toEqual([
      { day: today(), milestone: "survived_10_min_screen_off", app_version: "9.1.0", count: 1 },
      { day: today(), milestone: "workspace_ready", app_version: "9.1.0", count: 3 },
    ]);
    expect(await rows("9.1.0-rc1")).toEqual([{ day: today(), milestone: "agent_session_within_24h", app_version: "9.1.0-rc1", count: 1 }]);
  });

  it("refuses anything but a known milestone and a plain app version, and writes nothing then", async () => {
    const bad: unknown[] = [
      "not json",
      [],
      {},
      { milestone: "workspace_ready" },
      { app_version: "9.2.0" },
      { milestone: "opened_app", app_version: "9.2.0" },
      { milestone: "workspace_ready", app_version: 920 },
      { milestone: "workspace_ready", app_version: "" },
      { milestone: "workspace_ready", app_version: `9.2.0 ${MARKER}` },
      { milestone: "workspace_ready", app_version: "9.2.0-".concat("x".repeat(40)) },
      { milestone: ["workspace_ready"], app_version: "9.2.0" },
    ];
    for (const body of bad) {
      const res = await post(body);
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).toContain("bad_request");
      expect(text).not.toContain(MARKER);
    }
    const { results } = await env.DB.prepare("SELECT * FROM milestones_daily WHERE app_version LIKE '9.2.%'").all();
    expect(results).toEqual([]);
  });

  it("stores no IP, device, account, time or extra field, and logs none of them", async () => {
    const ip = "203.0.113.77";
    const logs = await captureLogs(async () => {
      const res = await post(
        { milestone: "workspace_ready", app_version: "9.3.0", deviceId: MARKER, accountId: MARKER, prompt: MARKER, at: 1_700_000_000_000 },
        ip,
        { Authorization: `Bearer ${MARKER}`, "User-Agent": `TarraCode/9.3.0 ${MARKER}` },
      );
      expect(res.status).toBe(204);
    });
    expect(await rows("9.3.0")).toEqual([{ day: today(), milestone: "workspace_ready", app_version: "9.3.0", count: 1 }]);
    const stored = await everyRow();
    expect(stored).not.toContain(MARKER);
    expect(stored).not.toContain(ip);
    expect(stored).not.toContain("1700000000000");
    expect(logs.join("\n")).not.toContain(MARKER);
    expect(logs.join("\n")).not.toContain(ip);
  });

  it("allows 20 a day per IP, counted in the limiter's memory only", async () => {
    const ip = nextIp();
    for (let i = 0; i < 20; i++) {
      expect((await post({ milestone: "workspace_ready", app_version: "9.4.0" }, ip)).status).toBe(204);
    }
    const limited = await post({ milestone: "workspace_ready", app_version: "9.4.0" }, ip);
    expect(limited.status).toBe(429);
    expect(await codeOf(limited)).toBe("rate_limited");
    const retry = Number(limited.headers.get("Retry-After"));
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(86_400);
    expect((await post({ milestone: "workspace_ready", app_version: "9.4.0" })).status).toBe(204);
    expect(await rows("9.4.0")).toEqual([{ day: today(), milestone: "workspace_ready", app_version: "9.4.0", count: 21 }]);
    // Junk counts too, so a bad body cannot be used to probe without spending the address's day.
    expect((await post("junk", ip)).status).toBe(429);
    const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`milestones:${await ipKey(ip)}`));
    expect((await runInDurableObject(stub, (_o, state) => state.storage.list())).size).toBe(0);
  });
});
