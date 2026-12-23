// Each hourly Cron job runs alone in its own minute and stays inside the 50
// subrequests of one free invocation, counted here call by call; a failed job is counted for the ops route.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETION_LIMIT } from "../src/account/deletion-jobs";
import { clearJwksCache } from "../src/auth/jwks";
import { HOURLY_JOBS } from "../src/cron-jobs";
import { runResets } from "../src/devices/reset";
import type { LinkEnv } from "../src/env";
import { syncGlobalBudget } from "../src/link/global-budget";
import { CRON_SHARES, runShareExpiry } from "../src/link/shares";
import { cronFailed, cronFailureAlerts, YESTERDAY_UNTIL_HOUR } from "../src/quota/cron-failures";
import { EVERY_MINUTE, runCron, scheduled, worker } from "../src/worker";
import { Hono } from "hono";
import type { AppEnv } from "../src/app";
import { testId } from "./accounts";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { account } from "./link";

/** The subrequests of one free invocation (D1 queries and batches, Durable Object calls and `fetch` together). */
const INVOCATION_LIMIT = 50;
const MINUTE = 60_000;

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

/**
 * `env` with every subrequest counted: each D1 `first`/`all`/`run`/`raw` and each `batch` is one, each call on a Durable
 * Object stub is one, each `fetch` is one (the accounting uses).
 */
function counting(): { env: LinkEnv; calls: () => number } {
  let n = 0;
  const real = new WeakMap<object, D1PreparedStatement>();
  const statement = (s: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      bind: (...values: unknown[]) => statement(s.bind(...values)),
      first: (...a: unknown[]) => {
        n += 1;
        return (s.first as (...x: unknown[]) => unknown)(...a);
      },
      all: () => {
        n += 1;
        return s.all();
      },
      run: () => {
        n += 1;
        return s.run();
      },
      raw: (...a: unknown[]) => {
        n += 1;
        return (s.raw as (...x: unknown[]) => unknown)(...a);
      },
    } as unknown as D1PreparedStatement;
    real.set(wrapped, s);
    return wrapped;
  };
  const db = {
    prepare: (sql: string) => statement(env.DB.prepare(sql)),
    batch: (list: D1PreparedStatement[]) => {
      n += 1;
      return env.DB.batch(list.map((s) => real.get(s) ?? s));
    },
  } as unknown as D1Database;
  const namespace = <T extends object>(ns: T): T =>
    new Proxy(ns, {
      get(target, prop) {
        if (prop === "get") {
          return (id: DurableObjectId) => {
            const stub = (target as unknown as DurableObjectNamespace).get(id);
            return new Proxy(stub, {
              get(s, p) {
                if (p === "then") {
                  return undefined;
                }
                const value = (s as unknown as Record<string | symbol, unknown>)[p];
                if (typeof value !== "function") {
                  return value;
                }
                return (...args: unknown[]) => {
                  n += 1;
                  return (value as (...x: unknown[]) => unknown).apply(s, args);
                };
              },
            });
          };
        }
        const value = (target as unknown as Record<string | symbol, unknown>)[prop];
        return typeof value === "function" ? (value as (...x: unknown[]) => unknown).bind(target) : value;
      },
    });
  const base = env as unknown as LinkEnv;
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((...args: Parameters<typeof fetch>) => {
    n += 1;
    return original(...args);
  });
  return {
    env: {
      ...base,
      DB: db,
      SIGNAL_ROOM: namespace(base.SIGNAL_ROOM),
      GLOBAL_BUDGET: namespace(base.GLOBAL_BUDGET),
      RELAY_SESSION: namespace(base.RELAY_SESSION),
      RATE_LIMITER: namespace(base.RATE_LIMITER),
    },
    calls: () => n,
  };
}

async function listedDevices(accountId: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = testId();
    ids.push(id);
    await env.DB.prepare(
      "INSERT INTO devices (device_id, account_id, kind, client, status, identity_key, noise_key, noise_key_sig, noise_not_after, " +
        "proto_major, proto_minor, added_at) VALUES (?, ?, 'phone', 'app', 'listed', randomblob(32), randomblob(32), randomblob(64), 0, 1, 0, ?)",
    )
      .bind(id, accountId, Date.now())
      .run();
  }
  return ids;
}

describe("one hourly job per minute, inside one invocation's 50 subrequests", () => {
  it("runs job i alone in minute i of the minute Cron, the quota watch with job 0, the re-checks in the other minutes", async () => {
    const top = Date.UTC(2026, 11, 14, 5, 0, 0);
    const ran: string[] = [];
    const jobs = Array.from({ length: 8 }, (_, i) => async () => void ran.push(`job${i}`));
    const frequent = [async () => void ran.push("rechecks")];
    for (let m = 0; m < 10; m++) {
      await runCron(env, EVERY_MINUTE, top + m * MINUTE, jobs, frequent);
    }
    expect(ran).toEqual(["job0", "job1", "job2", "job3", "job4", "job5", "job6", "job7", "rechecks", "rechecks"]);
    expect(HOURLY_JOBS.length).toBeLessThanOrEqual(10);
  });

  it(`ends ${CRON_SHARES + 15} expired shares in one run inside ${INVOCATION_LIMIT} subrequests`, async () => {
    const acc = await account(google);
    const now = Date.now();
    for (let i = 0; i < CRON_SHARES + 15; i++) {
      await env.DB.prepare(
        "INSERT INTO shares (share_id, owner_account_id, owner_device_id, role, state, created_at, expires_at, extended) VALUES (?, ?, ?, 'view', 'open', ?, ?, 0)",
      )
        .bind(testId(), acc.accountId, testId(), now - 7_200_000, now - 3_600_000 + i)
        .run();
    }
    const c = counting();
    await runShareExpiry(c.env, now);
    expect(c.calls()).toBeLessThanOrEqual(INVOCATION_LIMIT);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM shares WHERE expires_at <= ?").bind(now).first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it(`resets accounts of 10 listed devices with shares inside ${INVOCATION_LIMIT} subrequests, the rest next hour`, async () => {
    const now = Date.now();
    const accounts: string[] = [];
    for (let i = 0; i < 3; i++) {
      const acc = await account(google);
      accounts.push(acc.accountId);
      for (const id of await listedDevices(acc.accountId, 10)) {
        await env.DB.prepare(
          "INSERT INTO shares (share_id, owner_account_id, owner_device_id, role, state, created_at, expires_at, extended) VALUES (?, ?, ?, 'view', 'open', ?, ?, 0)",
        )
          .bind(testId(), acc.accountId, id, now, now + 3_600_000)
          .run();
      }
      await env.DB.prepare("UPDATE accounts SET reset_at = ? WHERE account_id = ?").bind(now - 1000 + i, acc.accountId).run();
    }
    const c = counting();
    await runResets(c.env, now);
    expect(c.calls()).toBeLessThanOrEqual(INVOCATION_LIMIT);
    const pending = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM accounts WHERE reset_at IS NOT NULL AND account_id IN (?, ?, ?)`,
    )
      .bind(...accounts)
      .first<{ n: number }>();
    expect(pending?.n).toBeLessThan(3);
    // The next runs take the rest.
    await runResets(env as unknown as LinkEnv, now);
    await runResets(env as unknown as LinkEnv, now);
    const after = await env.DB.prepare(`SELECT COUNT(*) AS n FROM accounts WHERE reset_at IS NOT NULL AND account_id IN (?, ?, ?)`)
      .bind(...accounts)
      .first<{ n: number }>();
    expect(after?.n).toBe(0);
  });

  it(`runs the quota watch and the relay budget of minute 0 inside ${INVOCATION_LIMIT} subrequests`, async () => {
    const c = counting();
    await scheduled(c.env, [(e) => syncGlobalBudget(e)]);
    expect(c.calls()).toBeLessThanOrEqual(INVOCATION_LIMIT);
  });

  it("sizes the deletion jobs inside one invocation: 4 reads and writes plus 2 calls a job", () => {
    expect(4 + 2 * DELETION_LIMIT).toBeLessThanOrEqual(INVOCATION_LIMIT);
  });
});

describe("failed Cron jobs reach the ops route", () => {
  it("counts a failed job per day and reports it as an open alert, numbers and codes only", async () => {
    const minute3 = Date.UTC(2026, 11, 14, 6, 3, 0);
    const jobs = Array.from({ length: 8 }, (_, i) => async () => {
      if (i === 3) {
        throw new Error("Play key revoked for user@example.com");
      }
    });
    await runCronOnce(env as unknown as LinkEnv, minute3, jobs);
    const row = await env.DB.prepare("SELECT value FROM usage_daily WHERE day = ? AND metric = 'cron_failed:hourly_job_3'")
      .bind(new Date().toISOString().slice(0, 10))
      .first<{ value: number }>();
    expect(row?.value).toBeGreaterThanOrEqual(1);
    const res = await api("/v1/ops/quota", { headers: { Authorization: "Bearer ops-test-token-not-a-secret-0123456789" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { open: boolean; alerts: { kind: string; metric: string; level: number }[] };
    expect(body.open).toBe(true);
    expect(body.alerts).toContainEqual(expect.objectContaining({ kind: "cron_failed", metric: "hourly_job_3" }));
    expect(JSON.stringify(body)).not.toContain("example.com");
  });
});

/** One Cron event through the Worker's own `scheduled` handler, as the platform calls it. */
async function runCronOnce(e: LinkEnv, scheduledTime: number, jobs: (() => Promise<void>)[]): Promise<void> {
  const handler = worker(new Hono<AppEnv<LinkEnv>>(), jobs, []);
  await (handler.scheduled as (c: ScheduledController, e: LinkEnv, ctx: ExecutionContext) => Promise<void>)(
    { cron: EVERY_MINUTE, scheduledTime, noRetry: () => undefined } as ScheduledController,
    e,
    {} as ExecutionContext,
  );
}

describe("failure counts cost one call a run, and a passing failure does not stay open for a day", () => {
  it("writes every failure of a run in one D1 call at its end, none inside the job", async () => {
    const counted = counting();
    let inJob = -1;
    const minute3 = Date.UTC(2026, 11, 14, 6, 3, 0);
    const jobs = Array.from({ length: 8 }, (_, i) => async () => {
      if (i === 3) {
        const before = counted.calls();
        for (const code of ["recheck_play_unavailable", "recheck_play_unavailable", "reset"]) {
          await cronFailed(counted.env.DB, code);
        }
        inJob = counted.calls() - before;
        throw new Error("job failed");
      }
    });
    await runCronOnce(counted.env, minute3, jobs);
    // No count is a D1 write of its own inside the job's 50 subrequests (that would be 3 here, plus the job's own).
    expect(inJob).toBe(0);
    expect(counted.calls()).toBe(1);
    const rows = await env.DB.prepare("SELECT metric, value FROM usage_daily WHERE day = ? AND metric IN ('cron_failed:recheck_play_unavailable', 'cron_failed:reset', 'cron_failed:hourly_job_3')")
      .bind(new Date().toISOString().slice(0, 10))
      .all<{ metric: string; value: number }>();
    const byMetric = Object.fromEntries(rows.results.map((r) => [r.metric, r.value]));
    expect(byMetric["cron_failed:recheck_play_unavailable"]).toBeGreaterThanOrEqual(2);
    expect(byMetric["cron_failed:reset"]).toBeGreaterThanOrEqual(1);
    expect(byMetric["cron_failed:hourly_job_3"]).toBeGreaterThanOrEqual(1);
  });

  it(`reports yesterday's failures before ${YESTERDAY_UNTIL_HOUR}:00 UTC only`, async () => {
    const yesterday = "2026-12-13";
    await env.DB.prepare("INSERT INTO usage_daily (day, metric, value) VALUES (?, 'cron_failed:c13_probe', 1)").bind(yesterday).run();
    const early = await cronFailureAlerts(env.DB, Date.UTC(2026, 11, 14, YESTERDAY_UNTIL_HOUR - 1, 30));
    expect(early.map((a) => a.metric)).toContain("c13_probe");
    const late = await cronFailureAlerts(env.DB, Date.UTC(2026, 11, 14, YESTERDAY_UNTIL_HOUR, 0));
    expect(late.map((a) => a.metric)).not.toContain("c13_probe");
  });
});
