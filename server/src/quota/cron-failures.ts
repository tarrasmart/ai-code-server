// A failed Cron job is counted per UTC day in `usage_daily` as `cron_failed:<code>`,
// numbers only (no account, device or content), and `GET /v1/ops/quota` reports today's and yesterday's counts as open
// alerts, so the 6-hourly alert workflow mails the owner. Production keeps no logs, so a log line alone would tell nobody.
import { utcDay } from "../day";
import { logEvent } from "../log/redact";
import type { Alert } from "./watch";

const DAY_MS = 86_400_000;
const PREFIX = "cron_failed:";
/** A code is a short identifier, so the metric never holds anything but the job's own name. */
const CODE = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * Failures of the running Cron invocation not written yet, metric to count. A job that failed because its
 * invocation's 50 subrequests were spent could not write its own count; so a failure is only counted here, in memory,
 * and [flushCronFailures] writes them all in one batch when the run ends (each job keeps that one call of its 50).
 */
const pending = new Map<string, number>();

/**
 * Logs `cron_failed` with `fields` and counts 1 for today's `cron_failed:<metric>` (`metric` defaults to `code`) in
 * memory; [flushCronFailures] at the end of the run writes it. Never throws.
 */
export async function cronFailed(_db: D1Database, code: string, fields: Record<string, number> = {}, metric = code): Promise<void> {
  logEvent("cron_failed", { code, ...fields });
  const name = CODE.test(metric) ? metric : "unknown";
  pending.set(name, (pending.get(name) ?? 0) + 1);
}

/**
 * Writes every failure counted since the last flush in one D1 batch (one subrequest), to today's rows. The counts are
 * taken out before the call, so two runs of one isolate never write the same failure twice; a failed write puts them
 * back for the next run and is logged, never thrown.
 */
export async function flushCronFailures(db: D1Database, now = Date.now()): Promise<void> {
  if (pending.size === 0) {
    return;
  }
  const taken = [...pending.entries()];
  pending.clear();
  const day = utcDay(now);
  try {
    await db.batch(
      taken.map(([name, n]) =>
        db
          .prepare("INSERT INTO usage_daily (day, metric, value) VALUES (?, ?, ?) ON CONFLICT (day, metric) DO UPDATE SET value = value + excluded.value")
          .bind(day, `${PREFIX}${name}`, n),
      ),
    );
  } catch {
    for (const [name, n] of taken) {
      pending.set(name, (pending.get(name) ?? 0) + n);
    }
    logEvent("cron_failed", { code: "cron_failed_count" });
  }
}

/** Hours of a UTC day in which yesterday's failures are still reported: the alert workflow's first run of the day. */
export const YESTERDAY_UNTIL_HOUR = 6;

/**
 * Today's failure counts as alerts, and yesterday's before [YESTERDAY_UNTIL_HOUR] UTC only: a failure
 * late in a UTC day is still read by the 6-hourly workflow's first run of the next day, and one passing failure no
 * longer keeps the alert open all of the next day. `level` is the number of failures of that day.
 */
export async function cronFailureAlerts(db: D1Database, now: number): Promise<Alert[]> {
  const yesterday = new Date(now).getUTCHours() < YESTERDAY_UNTIL_HOUR ? utcDay(now - DAY_MS) : utcDay(now);
  const { results } = await db
    .prepare("SELECT day, metric, value FROM usage_daily WHERE day IN (?, ?) AND metric LIKE 'cron_failed:%' ORDER BY day, metric LIMIT 50")
    .bind(yesterday, utcDay(now))
    .all<{ day: string; metric: string; value: number }>();
  return results.map((r) => ({
    key: `${r.day}:${r.metric}`,
    kind: "cron_failed",
    metric: r.metric.slice(PREFIX.length),
    level: r.value,
    percent: 0,
    next: `Cron job ${r.metric.slice(PREFIX.length)} failed ${r.value} time(s) on ${r.day}: check the Worker logs for that day`,
  }));
}
