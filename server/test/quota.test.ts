import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { RELAY_SHARE_SECONDS } from "../src/quota/caps";
import { opsQuotaReport } from "../src/quota/route";
import { runQuotaWatch } from "../src/quota/watch";
import { api, captureLogs } from "./client";
import { GRAPHQL, type Google, newGoogle, serveGoogle } from "./google";

const DAY = 86_400_000;
const NOW = Date.UTC(2027, 2, 15, 12, 0, 0);
const ACCOUNT_TAG = "0123456789abcdef0123456789abcdef";
type Writable = { CF_ACCOUNT_ID?: string; CF_ANALYTICS_TOKEN?: string; OPS_TOKEN?: string };
const mutable = env as unknown as Writable;

let google: Google;

function analytics(usage: { workers?: number; doRequests?: number; activeMicros?: number; rowsRead?: number; rowsWritten?: number; bytes?: number }): () => Response {
  return () =>
    Response.json({
      data: {
        viewer: {
          accounts: [
            {
              workersInvocationsAdaptive: [{ sum: { requests: (usage.workers ?? 0) / 2 } }, { sum: { requests: (usage.workers ?? 0) / 2 } }],
              durableObjectsInvocationsAdaptiveGroups: [{ sum: { requests: usage.doRequests ?? 0 } }],
              durableObjectsPeriodicGroups: [{ sum: { activeTime: usage.activeMicros ?? 0 } }],
              d1AnalyticsAdaptiveGroups: [{ sum: { rowsRead: usage.rowsRead ?? 0, rowsWritten: usage.rowsWritten ?? 0 } }],
              d1StorageAdaptiveGroups: [{ max: { databaseSizeBytes: usage.bytes ?? 0 } }, { max: { databaseSizeBytes: 10 } }],
            },
          ],
        },
      },
    });
}

async function rows(day: string): Promise<Record<string, number>> {
  const { results } = await env.DB.prepare("SELECT metric, value FROM usage_daily WHERE day = ?").bind(day).all<{ metric: string; value: number }>();
  return Object.fromEntries(results.map((r) => [r.metric, r.value]));
}

async function seed(day: string, values: Record<string, number>): Promise<void> {
  await env.DB.batch(
    Object.entries(values).map(([metric, value]) =>
      env.DB.prepare("INSERT OR REPLACE INTO usage_daily (day, metric, value) VALUES (?, ?, ?)").bind(day, metric, value),
    ),
  );
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare("DELETE FROM usage_daily"), env.DB.prepare("DELETE FROM milestones_daily")]);
  google.graphql = undefined;
  google.graphqlBodies.length = 0;
  serveGoogle(google);
  mutable.CF_ACCOUNT_ID = ACCOUNT_TAG;
  mutable.CF_ANALYTICS_TOKEN = "analytics-test-token";
});

describe("quota watch Cron", () => {
  it("runs on D1 alone without the Analytics API, and makes no outbound call", async () => {
    mutable.CF_ACCOUNT_ID = undefined;
    const result = await runQuotaWatch(env, NOW);
    expect(result).toMatchObject({ day: "2027-03-15", analytics: false, fired: [] });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    const today = await rows("2027-03-15");
    expect(Object.keys(today).every((m) => m === "d1_storage_bytes")).toBe(true);
  });

  it("stores the day's use from the Analytics API and records each alert level once", async () => {
    google.graphql = analytics({ workers: 75_000, doRequests: 10_000, activeMicros: 3_600_000_000, rowsRead: 1000, rowsWritten: 500, bytes: 1_000_000 });
    const first = await runQuotaWatch(env, NOW);
    expect(first.analytics).toBe(true);
    expect(first.fired.map((a) => [a.key, a.level])).toEqual([["alert:workers_requests", 70]]);
    const sent = JSON.parse(google.graphqlBodies[0] ?? "{}") as { variables: Record<string, string>; query: string };
    expect(sent.variables).toEqual({ account: ACCOUNT_TAG, date: "2027-03-15" });
    expect(sent.query).toContain("workersInvocationsAdaptive");
    const today = await rows("2027-03-15");
    expect(today).toMatchObject({
      workers_requests: 75_000,
      do_requests: 10_000,
      do_gb_s: 450,
      d1_rows_read: 1000,
      d1_rows_written: 500,
      "alert:workers_requests": 70,
      quota_alerts: 1,
    });
    expect(today.d1_storage_bytes).toBeGreaterThanOrEqual(1_000_000);

    expect((await runQuotaWatch(env, NOW + 3_600_000)).fired).toEqual([]);
    google.graphql = analytics({ workers: 92_000 });
    const third = await runQuotaWatch(env, NOW + 7_200_000);
    expect(third.fired.map((a) => [a.key, a.level, a.next])).toEqual([["alert:workers_requests", 90, "Halve the relay caps (30 min and 512 MB per account per day)"]]);
    expect(await rows("2027-03-15")).toMatchObject({ workers_requests: 92_000, "alert:workers_requests": 90, quota_alerts: 2 });
  });

  it("never lowers a stored value when the Analytics API answers less", async () => {
    google.graphql = analytics({ workers: 50_000 });
    await runQuotaWatch(env, NOW);
    google.graphql = analytics({ workers: 10 });
    await runQuotaWatch(env, NOW + 1000);
    expect((await rows("2027-03-15")).workers_requests).toBe(50_000);
  });

  it("fires the streak trigger on the third day above 70 %", async () => {
    await seed(day(NOW - 2 * DAY), { do_requests: 71_000 });
    await seed(day(NOW - DAY), { do_requests: 72_000 });
    google.graphql = analytics({ doRequests: 73_000 });
    const result = await runQuotaWatch(env, NOW);
    expect(result.fired.map((a) => a.key).sort()).toEqual(["alert:d35:do_requests", "alert:do_requests"]);
    const d35 = result.fired.find((a) => a.kind === "d35");
    expect(d35).toMatchObject({ level: 3, next: "Upgrade trigger fired (above 70 % for 3 days): check real users against abuse, then tighten the limit or upgrade that one service" });
    expect((await rows("2027-03-15"))["streak:do_requests"]).toBe(3);

    await env.DB.prepare("DELETE FROM usage_daily").run();
    await seed(day(NOW - DAY), { do_requests: 60_000, "streak:do_requests": 0 });
    const reset = await runQuotaWatch(env, NOW);
    expect(reset.fired.map((a) => a.kind)).toEqual(["quota"]);
    expect((await rows("2027-03-15"))["streak:do_requests"]).toBe(1);
  });

  it("alerts when the day's relay time passes half its share, and on 500 GB of relay in a month once", async () => {
    mutable.CF_ACCOUNT_ID = undefined;
    await seed("2027-03-15", { relay_seconds: Math.ceil(RELAY_SHARE_SECONDS / 2) });
    await seed("2027-03-02", { relay_bytes: 300_000_000_000 });
    await seed("2027-03-14", { relay_bytes: 250_000_000_000 });
    await seed("2027-02-28", { relay_bytes: 900_000_000_000 });
    const result = await runQuotaWatch(env, NOW);
    expect(result.fired.map((a) => a.key).sort()).toEqual(["alert:relay_month", "alert:relay_share"]);
    expect(RELAY_SHARE_SECONDS).toBe(83_200);
    const next = await runQuotaWatch(env, NOW + DAY);
    expect(next.fired).toEqual([]);
    expect((await rows("2027-03-16")).quota_alerts).toBeUndefined();
    const april = await runQuotaWatch(env, Date.UTC(2027, 3, 1, 1));
    expect(april.fired).toEqual([]);
  });

  it("keeps usage and milestone counters 400 days", async () => {
    mutable.CF_ACCOUNT_ID = undefined;
    await seed(day(NOW - 401 * DAY), { workers_requests: 1 });
    await seed(day(NOW - 400 * DAY), { workers_requests: 2 });
    await env.DB.batch([
      env.DB.prepare("INSERT INTO milestones_daily (day, milestone, app_version, count) VALUES (?, 'workspace_ready', '1.0.0', 3)").bind(day(NOW - 401 * DAY)),
      env.DB.prepare("INSERT INTO milestones_daily (day, milestone, app_version, count) VALUES (?, 'workspace_ready', '1.0.0', 4)").bind(day(NOW - 399 * DAY)),
    ]);
    await runQuotaWatch(env, NOW);
    expect(await rows(day(NOW - 401 * DAY))).toEqual({});
    expect(await rows(day(NOW - 400 * DAY))).toEqual({ workers_requests: 2 });
    const left = await env.DB.prepare("SELECT count FROM milestones_daily").all<{ count: number }>();
    expect(left.results.map((r) => r.count)).toEqual([4]);
  });

  it("treats a failing or erroring Analytics API as absent", async () => {
    google.graphql = () => new Response("down", { status: 502 });
    expect((await runQuotaWatch(env, NOW)).analytics).toBe(false);
    google.graphql = () => Response.json({ data: null, errors: [{ message: "denied" }] });
    expect((await runQuotaWatch(env, NOW)).analytics).toBe(false);
    google.graphql = () => new Response("not json");
    expect((await runQuotaWatch(env, NOW)).analytics).toBe(false);
  });

  it("is the scheduled handler, and logs alerts as codes and numbers only", async () => {
    mutable.CF_ACCOUNT_ID = undefined;
    const today = day(Date.now());
    await seed(today, { d1_rows_written: 95_000 });
    const lines = await captureLogs(async () => {
      const ctx = createExecutionContext();
      await worker.scheduled?.(createScheduledController({ scheduledTime: Date.now(), cron: "0 * * * *" }), env, ctx);
      await waitOnExecutionContext(ctx);
    });
    expect((await rows(today))["alert:d1_rows_written"]).toBe(90);
    // The whole Cron runs, wall clock and all: in the UTC hour VOIDED_HOUR the purchase job also reads Play's voided
    // list, which this file does not serve, and logs its own failure. So only the alert lines are counted here; every
    // line is still a JSON event of codes and numbers.
    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.filter((e) => e.event === "quota_alert")).toEqual([
      { event: "quota_alert", code: "d1_rows_written", kind: "quota", level: 90, percent: 95 },
    ]);
    for (const e of events) {
      expect(Object.values(e).every((v) => typeof v === "number" || (typeof v === "string" && /^[a-z0-9_:]+$/.test(v)))).toBe(true);
    }
  });
});

describe("GET /v1/ops/quota (alert path)", () => {
  const get = (token?: string): Promise<Response> =>
    api("/v1/ops/quota", token === undefined ? {} : { headers: { Authorization: `Bearer ${token}` } });

  it("answers the day's aggregates and open alerts to the ops token only", async () => {
    mutable.CF_ACCOUNT_ID = undefined;
    const now = Date.now();
    await seed(day(now - DAY), { workers_requests: 40_000 });
    await seed(day(now), { workers_requests: 71_000 });
    await runQuotaWatch(env, now);
    expect((await get()).status).toBe(401);
    expect((await get("wrong-token-wrong-token-wrong-token")).status).toBe(401);
    const res = await get(env.OPS_TOKEN);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as {
      day: string;
      open: boolean;
      alerts: { key: string; level: number; next: string }[];
      quotas: { metric: string; value: number; percent: number; trend: number[]; limit: number }[];
    };
    expect(body.day).toBe(day(now));
    expect(body.open).toBe(true);
    expect(body.alerts).toEqual([expect.objectContaining({ key: "alert:workers_requests", level: 70, next: "Watch the 7-day trend" })]);
    const workers = body.quotas.find((q) => q.metric === "workers_requests");
    expect(workers).toMatchObject({ value: 71_000, percent: 71, limit: 100_000 });
    expect(workers?.trend.slice(-2)).toEqual([40_000, 71_000]);
  });

  it("reports no open alert on a quiet day", async () => {
    const body = (await (await get(env.OPS_TOKEN)).json()) as { open: boolean; alerts: unknown[] };
    expect(body).toMatchObject({ open: false, alerts: [] });
  });

  it("reports an alert recorded late yesterday at the first run of the next day", async () => {
    mutable.CF_ACCOUNT_ID = undefined;
    const late = Date.UTC(2027, 2, 15, 23, 30, 0);
    const nextRun = Date.UTC(2027, 2, 16, 0, 23, 0);
    const midday = Date.UTC(2027, 2, 16, 12, 23, 0);
    await seed(day(late - 2 * DAY), { workers_requests: 80_000 });
    await seed(day(late - DAY), { workers_requests: 80_000 });
    await seed(day(late), { workers_requests: 91_000 });
    const fired = await runQuotaWatch(env, late);
    expect(fired.fired.map((a) => a.key).sort()).toEqual(["alert:d35:workers_requests", "alert:workers_requests"]);
    const report = await opsQuotaReport(env.DB, nextRun);
    expect(report.day).toBe("2027-03-16");
    expect(report.open).toBe(true);
    expect(report.alerts).toEqual([
      expect.objectContaining({ key: "2027-03-15:alert:d35:workers_requests", kind: "d35", level: 3 }),
      expect.objectContaining({ key: "2027-03-15:alert:workers_requests", kind: "quota", level: 90, percent: 91 }),
    ]);
    expect(report.alerts[1]?.next).toContain("2027-03-15");
    expect(report.alerts[1]?.next).toContain("Halve the relay caps");
    // Later in the day yesterday's alert is no longer open: the morning run mailed it.
    expect(await opsQuotaReport(env.DB, midday)).toMatchObject({ open: false, alerts: [] });
  });

  it("does not exist without an ops token configured", async () => {
    const saved = mutable.OPS_TOKEN;
    mutable.OPS_TOKEN = undefined;
    try {
      const res = await get("anything");
      expect(res.status).toBe(404);
    } finally {
      mutable.OPS_TOKEN = saved;
    }
  });
});
