// Hourly quota watch: stores today's use in `usage_daily`, compares it with
// the free allowances and the cost triggers, and records each alert once per day. Aggregates only.
import { utcDay } from "../day";
import type { Env } from "../env";
import { logEvent } from "../log/redact";
import { fetchUsage } from "./analytics";
import {
  DAILY_QUOTAS,
  RELAY_MONTH_BYTES,
  RELAY_SHARE_ALERT_PERCENT,
  RELAY_SHARE_SECONDS,
  RETENTION_DAYS,
  STREAK_DAYS,
  STREAK_PERCENT,
} from "./caps";

const DAY_MS = 86_400_000;

export type AlertKind = "quota" | "d35" | "relay_share" | "relay_month" | "cron_failed" | "founder";

export interface Alert {
  /** `usage_daily.metric` that records it: `alert:<...>`. */
  key: string;
  kind: AlertKind;
  /** The quota it concerns. */
  metric: string;
  /** 70 or 90 for quotas, 50 for the relay share, the streak length for the streak trigger, 100 for the monthly relay trigger. */
  level: number;
  percent: number;
  next: string;
}

export interface QuotaLine {
  metric: string;
  limit: number;
  value: number;
  percent: number;
  streak: number;
  /** The last 7 days, oldest first, today included. */
  trend: number[];
}

export interface QuotaStatus {
  day: string;
  quotas: QuotaLine[];
  relay: { seconds: number; sharePercent: number; monthBytes: number };
  /** Every alert the rows call for today, recorded or not. */
  due: Alert[];
  /** Alerts already recorded today (and the monthly relay trigger, this month). */
  recorded: Alert[];
}

type Rows = Map<string, Map<string, number>>;

function value(rows: Rows, day: string, metric: string): number {
  return rows.get(day)?.get(metric) ?? 0;
}

function percent(v: number, limit: number): number {
  return Math.floor((v * 1000) / limit) / 10;
}

/**
 * Days above 70 % right before today: a stored `streak:` row ends the walk, so the count survives the 7-day window;
 * a day without one (a missed Cron run) counts by its value.
 */
function priorStreak(rows: Rows, earlier: string[], metric: string, limit: number): number {
  let n = 0;
  for (const d of earlier) {
    const stored = rows.get(d)?.get(`streak:${metric}`);
    if (stored !== undefined) {
      return n + stored;
    }
    if (percent(value(rows, d, metric), limit) <= STREAK_PERCENT) {
      return n;
    }
    n += 1;
  }
  return n;
}

async function readRows(db: D1Database, since: string): Promise<Rows> {
  const { results } = await db
    .prepare("SELECT day, metric, value FROM usage_daily WHERE day >= ?")
    .bind(since)
    .all<{ day: string; metric: string; value: number }>();
  const rows: Rows = new Map();
  for (const r of results) {
    const day = rows.get(r.day) ?? new Map<string, number>();
    day.set(r.metric, r.value);
    rows.set(r.day, day);
  }
  return rows;
}

/** Today's quota lines and alerts from the stored rows; writes nothing. */
export async function quotaStatus(db: D1Database, now: number): Promise<QuotaStatus> {
  const day = utcDay(now);
  const days = Array.from({ length: 7 }, (_, i) => utcDay(now - (6 - i) * DAY_MS));
  const earlier = days.slice(0, -1).reverse();
  const month = day.slice(0, 8);
  const since = [days[0] ?? day, `${month}01`].sort()[0] ?? day;
  const rows = await readRows(db, since);

  const quotas: QuotaLine[] = [];
  const due: Alert[] = [];
  const recorded: Alert[] = [];
  for (const q of DAILY_QUOTAS) {
    const v = value(rows, day, q.metric);
    const p = percent(v, q.limit);
    const streak = p > STREAK_PERCENT ? priorStreak(rows, earlier, q.metric, q.limit) + 1 : 0;
    quotas.push({ metric: q.metric, limit: q.limit, value: v, percent: p, streak, trend: days.map((d) => value(rows, d, q.metric)) });
    const level = p >= 90 ? 90 : p >= 70 ? 70 : 0;
    if (level > 0) {
      due.push({ key: `alert:${q.metric}`, kind: "quota", metric: q.metric, level, percent: p, next: level === 90 ? q.at90 : q.at70 });
    }
    if (streak >= STREAK_DAYS) {
      due.push({
        key: `alert:d35:${q.metric}`,
        kind: "d35",
        metric: q.metric,
        level: streak,
        percent: p,
        next: "Upgrade trigger fired (above 70 % for 3 days): check real users against abuse, then tighten the limit or upgrade that one service",
      });
    }
  }

  const relaySeconds = value(rows, day, "relay_seconds");
  const sharePercent = percent(relaySeconds, RELAY_SHARE_SECONDS);
  if (sharePercent >= RELAY_SHARE_ALERT_PERCENT) {
    due.push({
      key: "alert:relay_share",
      kind: "relay_share",
      metric: "relay_seconds",
      level: RELAY_SHARE_ALERT_PERCENT,
      percent: sharePercent,
      next: "Relay passed half its daily share; new relays stop at 80 % of the Durable Object allowance",
    });
  }
  let monthBytes = 0;
  let monthRecorded = false;
  for (const [d, metrics] of rows) {
    if (d.startsWith(month)) {
      monthBytes += metrics.get("relay_bytes") ?? 0;
      monthRecorded ||= metrics.has("alert:relay_month");
    }
  }
  if (monthBytes > RELAY_MONTH_BYTES) {
    due.push({
      key: "alert:relay_month",
      kind: "relay_month",
      metric: "relay_bytes",
      level: 100,
      percent: percent(monthBytes, RELAY_MONTH_BYTES),
      next: "Upgrade trigger fired (relay above 500 GB this month): raise TURN use or add relay capacity",
    });
  }

  const today = rows.get(day);
  for (const alert of due) {
    const stored = alert.kind === "relay_month" ? (monthRecorded ? alert.level : undefined) : today?.get(alert.key);
    if (stored !== undefined && stored >= alert.level) {
      recorded.push(alert);
    }
  }
  return { day, quotas, relay: { seconds: relaySeconds, sharePercent, monthBytes }, due, recorded };
}

/** Hours of a UTC day in which yesterday's recorded alerts are still reported (the same window as Cron failures). */
export const YESTERDAY_ALERTS_UNTIL_HOUR = 6;

function alertOf(key: string, level: number, day: string, rows: Map<string, number>): Alert | undefined {
  const name = key.slice("alert:".length);
  const tag = `${day}:${key}`;
  if (name === "relay_share") {
    const p = percent(rows.get("relay_seconds") ?? 0, RELAY_SHARE_SECONDS);
    return { key: tag, kind: "relay_share", metric: "relay_seconds", level, percent: p, next: `Relay passed half its daily share on ${day}` };
  }
  if (name === "relay_month") {
    return { key: tag, kind: "relay_month", metric: "relay_bytes", level, percent: 0, next: `Upgrade trigger fired on ${day} (relay above 500 GB this month)` };
  }
  const d35 = name.startsWith("d35:");
  const metric = d35 ? name.slice("d35:".length) : name;
  const q = DAILY_QUOTAS.find((x) => x.metric === metric);
  if (q === undefined) {
    return undefined;
  }
  const p = percent(rows.get(metric) ?? 0, q.limit);
  if (d35) {
    return { key: tag, kind: "d35", metric, level, percent: p, next: `Upgrade trigger fired on ${day} (above 70 % for ${level} days): check real users against abuse, then tighten the limit or upgrade that one service` };
  }
  return { key: tag, kind: "quota", metric, level, percent: p, next: `Reached ${level} % on ${day}: ${level >= 90 ? q.at90 : q.at70}` };
}

/**
 * Alerts recorded on the previous UTC day, before [YESTERDAY_ALERTS_UNTIL_HOUR] UTC only. Use grows during a
 * UTC day, so a threshold is most often crossed late, after the 6-hourly workflow's last run of that day; its first run
 * of the next day reads them here, or no mail would ever be sent. Keys carry the day: `<day>:alert:<...>`.
 */
export async function yesterdayAlerts(db: D1Database, now: number): Promise<Alert[]> {
  if (new Date(now).getUTCHours() >= YESTERDAY_ALERTS_UNTIL_HOUR) {
    return [];
  }
  const day = utcDay(now - DAY_MS);
  const { results } = await db
    .prepare("SELECT metric, value FROM usage_daily WHERE day = ?")
    .bind(day)
    .all<{ metric: string; value: number }>();
  const rows = new Map(results.map((r) => [r.metric, r.value]));
  const alerts: Alert[] = [];
  for (const [metric, level] of rows) {
    if (metric.startsWith("alert:")) {
      const alert = alertOf(metric, level, day, rows);
      if (alert !== undefined) {
        alerts.push(alert);
      }
    }
  }
  return alerts.sort((a, b) => a.key.localeCompare(b.key));
}

export interface WatchResult {
  day: string;
  /** Whether the GraphQL Analytics API answered this run. */
  analytics: boolean;
  /** Alerts recorded by this run. */
  fired: Alert[];
}

/** One Cron run. */
export async function runQuotaWatch(env: Env, now = Date.now()): Promise<WatchResult> {
  const db = env.DB;
  const day = utcDay(now);
  const cutoff = utcDay(now - RETENTION_DAYS * DAY_MS);

  const pruned = await db.batch([
    db.prepare("DELETE FROM usage_daily WHERE day < ?").bind(cutoff),
    db.prepare("DELETE FROM milestones_daily WHERE day < ?").bind(cutoff),
  ]);
  const usage = await fetchUsage(env, day);
  const measured: Record<string, number> = { ...(usage ?? {}) } as Record<string, number>;
  const sizeAfter = pruned.at(-1)?.meta.size_after;
  if (typeof sizeAfter === "number" && sizeAfter > (measured.d1_storage_bytes ?? 0)) {
    measured.d1_storage_bytes = sizeAfter;
  }
  const upsert = db.prepare(
    "INSERT INTO usage_daily (day, metric, value) VALUES (?, ?, ?) " +
      "ON CONFLICT (day, metric) DO UPDATE SET value = max(value, excluded.value)",
  );
  const writes = Object.entries(measured).map(([metric, v]) => upsert.bind(day, metric, v));
  if (writes.length > 0) {
    await db.batch(writes);
  }

  const status = await quotaStatus(db, now);
  const set = db.prepare(
    "INSERT INTO usage_daily (day, metric, value) VALUES (?, ?, ?) " +
      "ON CONFLICT (day, metric) DO UPDATE SET value = excluded.value",
  );
  const record: D1PreparedStatement[] = status.quotas
    .filter((q) => q.streak > 0)
    .map((q) => set.bind(day, `streak:${q.metric}`, q.streak));
  const fired = status.due.filter((a) => !status.recorded.includes(a));
  for (const alert of fired) {
    record.push(set.bind(day, alert.key, alert.level));
  }
  if (fired.length > 0) {
    record.push(
      db
        .prepare(
          "INSERT INTO usage_daily (day, metric, value) VALUES (?, 'quota_alerts', ?) " +
            "ON CONFLICT (day, metric) DO UPDATE SET value = value + excluded.value",
        )
        .bind(day, fired.length),
    );
  }
  if (record.length > 0) {
    await db.batch(record);
  }
  for (const alert of fired) {
    logEvent("quota_alert", { code: alert.metric, kind: alert.kind, level: alert.level, percent: alert.percent });
  }
  return { day, analytics: usage !== null, fired };
}
