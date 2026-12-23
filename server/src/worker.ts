// The module shape shared by every entry: `fetch` from the Hono app, `scheduled` for the Cron.
import type { Hono } from "hono";
import type { AppEnv } from "./app";
import type { Env } from "./env";
import { cronFailed, flushCronFailures } from "./quota/cron-failures";
import { runQuotaWatch } from "./quota/watch";

/** A Cron job an entry adds after the quota watch. */
export type CronJob<B extends Env> = (env: B) => Promise<void>;

/**
 * The Cron of staging and prod fires every minute so purchase re-checks keep up with 10,000 live
 * purchases inside the free plan's 50 subrequests per invocation. The hourly jobs run only in the minute-0 run; the
 * other 59 runs do the frequent jobs only. Any other expression (dev's `0 * * * *`) runs the hourly jobs every time.
 */
export const EVERY_MINUTE = "* * * * *";

/**
 * In the minute Cron each hourly job has a minute of its own: job `i` runs alone in minute `i`
 * of the hour (the quota watch with job 0 in minute 0), so each gets the invocation's 50 subrequests to itself and the
 * jobs late in the list never meet a spent budget. The re-checks run in the other minutes.
 */
export function hourlySlot(cron: string, scheduledTime: number, jobs: number): number | null {
  if (cron !== EVERY_MINUTE) {
    return null;
  }
  const minute = new Date(scheduledTime).getUTCMinutes();
  return minute < Math.max(1, jobs) ? minute : null;
}

/** Whether this run is the hour's run: any Cron other than [EVERY_MINUTE], or its run at minute 0 (UTC). */
export function isHourlyRun(cron: string, scheduledTime: number): boolean {
  return cron !== EVERY_MINUTE || new Date(scheduledTime).getUTCMinutes() === 0;
}

/**
 * Each job runs whatever an earlier one did; a failure is logged as `cron_failed` with the job's place
 * in the list, so one failing job never skips the purchase checks (the daily voided sweep, retention) behind it.
 */
async function runEach<B extends Env>(env: B, jobs: readonly CronJob<B>[], code: string, first = 0): Promise<boolean> {
  let failed = false;
  for (const [index, job] of jobs.entries()) {
    try {
      await job(env);
    } catch {
      failed = true;
      // Counted for the ops route as well as logged.
      await cronFailed(env.DB, code, { job: first + index }, `${code}_${first + index}`);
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
    await cronFailed(env.DB, "quota_watch");
  }
  await runEach(env, jobs, "hourly_job");
  if (watchFailed) {
    throw new Error("quota watch failed");
  }
}

/**
 * One Cron run. Any Cron other than [EVERY_MINUTE] runs the quota watch and every hourly job; the minute Cron runs the
 * quota watch and job 0 in minute 0, job `i` alone in minute `i` ([hourlySlot]), and only [frequent] otherwise.
 */
export async function runCron<B extends Env>(
  env: B,
  cron: string,
  scheduledTime: number,
  jobs: readonly CronJob<B>[],
  frequent: readonly CronJob<B>[],
): Promise<void> {
  if (cron !== EVERY_MINUTE) {
    await scheduled(env, jobs);
    return;
  }
  const slot = hourlySlot(cron, scheduledTime, jobs.length);
  if (slot === 0) {
    await scheduled(env, jobs.slice(0, 1));
    return;
  }
  if (slot !== null) {
    await runEach(env, jobs.slice(slot, slot + 1), "hourly_job", slot);
    return;
  }
  await runEach(env, frequent, "minute_job");
}

/** [runCron], then the run's failure counts in one write, also when the run threw. */
export async function runCronCounted<B extends Env>(
  env: B,
  cron: string,
  scheduledTime: number,
  jobs: readonly CronJob<B>[],
  frequent: readonly CronJob<B>[],
): Promise<void> {
  try {
    await runCron(env, cron, scheduledTime, jobs, frequent);
  } finally {
    await flushCronFailures(env.DB);
  }
}

export function worker<B extends Env>(app: Hono<AppEnv<B>>, jobs: readonly CronJob<B>[] = [], frequent: readonly CronJob<B>[] = []): ExportedHandler<B> {
  return {
    fetch: (request, env, ctx) => app.fetch(request, env, ctx),
    scheduled: (controller, env) => runCronCounted(env, controller.cron, controller.scheduledTime, jobs, frequent),
  };
}
