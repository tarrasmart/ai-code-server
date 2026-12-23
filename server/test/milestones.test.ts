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

describe("POST /v1/milestones", () => {
  it("needs no auth, answers 204 and adds 1 to the day's row for the milestone and app version", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await post({ milestone: "workspace_ready", app_version: "1.8.1" });
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
    }
    expect((await post({ milestone: "survived_10_min_screen_off", app_version: "1.8.1" })).status).toBe(204);
    // A version suffix is refused, so no new row comes from free text.
    expect((await post({ milestone: "agent_session_within_24h", app_version: "1.8.1-rc1" })).status).toBe(400);
    expect(await rows("1.8.1")).toEqual([
      { day: today(), milestone: "survived_10_min_screen_off", app_version: "1.8.1", count: 1 },
      { day: today(), milestone: "workspace_ready", app_version: "1.8.1", count: 3 },
    ]);
    expect(await rows("1.8.1-rc1")).toEqual([]);
  });

  it("counts a limit sheet shown and a free trial started like the other milestones", async () => {
    for (const milestone of ["limit_sheet_agent_session", "limit_sheet_link", "trial_started"]) {
      expect((await post({ milestone, app_version: "1.8.6" })).status).toBe(204);
    }
    // A limit that does not exist is not a code.
    expect((await post({ milestone: "limit_sheet_anything", app_version: "1.8.6" })).status).toBe(400);
    expect((await rows("1.8.6")).map((r) => r.milestone)).toEqual(["limit_sheet_agent_session", "limit_sheet_link", "trial_started"]);
  });

  it("refuses anything but a known milestone and a plain app version, and writes nothing then", async () => {
    const bad: unknown[] = [
      "not json",
      [],
      {},
      { milestone: "workspace_ready" },
      { app_version: "1.8.2" },
      { milestone: "opened_app", app_version: "1.8.2" },
      { milestone: "workspace_ready", app_version: 920 },
      { milestone: "workspace_ready", app_version: "" },
      { milestone: "workspace_ready", app_version: `1.8.2 ${MARKER}` },
      { milestone: "workspace_ready", app_version: "1.8.2-".concat("x".repeat(40)) },
      { milestone: ["workspace_ready"], app_version: "1.8.2" },
    ];
    for (const body of bad) {
      const res = await post(body);
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).toContain("bad_request");
      expect(text).not.toContain(MARKER);
    }
    const { results } = await env.DB.prepare("SELECT * FROM milestones_daily WHERE app_version LIKE '1.8.2%'").all();
    expect(results).toEqual([]);
  });

  it("stores no IP, device, account, time or extra field, and logs none of them", async () => {
    const ip = "203.0.113.77";
    const logs = await captureLogs(async () => {
      const res = await post(
        { milestone: "workspace_ready", app_version: "1.8.3", deviceId: MARKER, accountId: MARKER, prompt: MARKER, at: 1_700_000_000_000 },
        ip,
        { Authorization: `Bearer ${MARKER}`, "User-Agent": `TarraCode/1.8.3 ${MARKER}` },
      );
      expect(res.status).toBe(204);
    });
    expect(await rows("1.8.3")).toEqual([{ day: today(), milestone: "workspace_ready", app_version: "1.8.3", count: 1 }]);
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
      expect((await post({ milestone: "workspace_ready", app_version: "1.8.4" }, ip)).status).toBe(204);
    }
    const limited = await post({ milestone: "workspace_ready", app_version: "1.8.4" }, ip);
    expect(limited.status).toBe(429);
    expect(await codeOf(limited)).toBe("rate_limited");
    const retry = Number(limited.headers.get("Retry-After"));
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(86_400);
    expect((await post({ milestone: "workspace_ready", app_version: "1.8.4" })).status).toBe(204);
    expect(await rows("1.8.4")).toEqual([{ day: today(), milestone: "workspace_ready", app_version: "1.8.4", count: 21 }]);
    // Junk counts too, so a bad body cannot be used to probe without spending the address's day.
    expect((await post("junk", ip)).status).toBe(429);
    const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`milestones:${await ipKey(ip)}`));
    expect((await runInDurableObject(stub, (_o, state) => state.storage.list())).size).toBe(0);
  });
});
