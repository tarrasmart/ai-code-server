// The module shape shared by every entry: `fetch` from the Hono app, `scheduled` for the Cron.
import type { Hono } from "hono";
import type { AppEnv } from "./app";
import type { Env } from "./env";
import { logEvent } from "./log/redact";
import { runQuotaWatch } from "./quota/watch";

/** A Cron job an entry adds after the quota watch. */
export type CronJob<B extends Env> = (env: B) => Promise<void>;

/**
 * The Cron of staging and prod fires every minute so purchase re-checks keep up with 10,000 live
 * purchases inside the free plan's 50 subrequests per invocation. The hourly jobs run only in the minute-0 run; the
 * other 59 runs do the frequent jobs only. Any other expression (dev's `0 * * * *`) runs the hourly jobs every time.
 */
export const EVERY_MINUTE = "* * * * *";

/** Whether this run is the hour's run: any Cron other than [EVERY_MINUTE], or its run at minute 0 (UTC). */
export function isHourlyRun(cron: string, scheduledTime: number): boolean {
  return cron !== EVERY_MINUTE || new Date(scheduledTime).getUTCMinutes() === 0;
}

/**
 * Each job runs whatever an earlier one did; a failure is logged as `cron_failed` with the job's place
 * in the list, so one failing job never skips the purchase checks (the daily voided sweep, retention) behind it.
 */
async function runEach<B extends Env>(env: B, jobs: readonly CronJob<B>[], code: string): Promise<boolean> {
  let failed = false;
  for (const [index, job] of jobs.entries()) {
    try {
      await job(env);
    } catch {
      failed = true;
      logEvent("cron_failed", { code, job: index });
    }
  }
  return failed;
}

/**
 * The hourly Cron. Owns the quota watch; later tasks add their jobs after it. A failed quota watch
 * still fails the run, after the other jobs ran.
 */
export async function scheduled<B extends Env>(env: B, jobs: readonly CronJob<B>[] = []): Promise<void> {
  let watchFailed = false;
  try {
    await runQuotaWatch(env);
  } catch {
    watchFailed = true;
    logEvent("cron_failed", { code: "quota_watch" });
  }
  await runEach(env, jobs, "hourly_job");
  if (watchFailed) {
    throw new Error("quota watch failed");
  }
}

/** One Cron run: the hourly jobs in the hour's run ([isHourlyRun]), otherwise only [frequent]. */
export async function runCron<B extends Env>(
  env: B,
  cron: string,
  scheduledTime: number,
  jobs: readonly CronJob<B>[],
  frequent: readonly CronJob<B>[],
): Promise<void> {
  if (isHourlyRun(cron, scheduledTime)) {
    await scheduled(env, jobs);
    return;
  }
  await runEach(env, frequent, "minute_job");
}

export function worker<B extends Env>(app: Hono<AppEnv<B>>, jobs: readonly CronJob<B>[] = [], frequent: readonly CronJob<B>[] = []): ExportedHandler<B> {
  return {
    fetch: (request, env, ctx) => app.fetch(request, env, ctx),
    scheduled: (controller, env) => runCron(env, controller.cron, controller.scheduledTime, jobs, frequent),
  };
}
