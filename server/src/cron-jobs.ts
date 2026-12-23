// The hourly Cron jobs of staging and prod, in their minutes: job `i` runs alone in minute
// `i` of the hour ([hourlySlot] in worker.ts), the quota watch with job 0.
import { runDeletionJobs } from "./account/deletion-jobs";
import { pruneIdleGuests, prunePushTokens, pruneRemovedDevices } from "./devices/phones";
import { runResets } from "./devices/reset";
import type { LinkEnv } from "./env";
import { syncGlobalBudget } from "./link/global-budget";
import { runShareExpiry } from "./link/shares";
import { runPurchaseChecks } from "./purchases/cron";
import type { CronJob } from "./worker";

/**
 * The hourly jobs, job `i` in minute `i` of the hour: each has the invocation's 50 subrequests to
 * itself. A failed job is counted for the ops route by the runner, so none is caught here.
 */
/** The minute of the hour that runs [runPurchaseChecks] (its place in [HOURLY_JOBS]). */
export const PURCHASE_SLOT = 4;

export const HOURLY_JOBS: readonly CronJob<LinkEnv>[] = [
  (env) => syncGlobalBudget(env),
  (env) => runDeletionJobs(env).then(() => undefined),
  (env) => runShareExpiry(env),
  (env) => runResets(env),
  (env) => runPurchaseChecks(env),
  (env) => pruneIdleGuests(env),
  (env) => prunePushTokens(env),
  (env) => pruneRemovedDevices(env),
];

