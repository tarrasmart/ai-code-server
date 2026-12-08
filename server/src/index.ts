// Entry of staging, prod and the local top level (wrangler.toml): the /v1 app with Link's rooms, relays and wakes, and
// the Cron (hourly: quota watch, relay budget, account deletion jobs, share and reset expiry, purchase re-checks; every
// other minute: purchase re-checks only). Nothing dev-only is part of this bundle.
import { accountDeletionRoutes } from "./account/delete";
import { runDeletionJobs } from "./account/deletion-jobs";
import { createApp } from "./app";
import { deviceListRoutes } from "./devices/list";
import { phoneRoutes } from "./devices/phones";
import { resetRoutes, runResets } from "./devices/reset";
import type { LinkEnv } from "./env";
import { RateLimiter } from "./limits/rate-limiter";
import { closeAccountRooms } from "./link/account-rooms";
import { GlobalBudget, syncGlobalBudget } from "./link/global-budget";
import { RelaySession } from "./link/relay-session";
import { linkRoutes } from "./link/routes";
import { runShareExpiry, shareRoutes } from "./link/shares";
import { pruneIdleGuests } from "./devices/phones";
import { runPurchaseChecks, runPurchaseRechecks } from "./purchases/cron";
import { SignalRoom } from "./link/signal-room";
import { logEvent } from "./log/redact";
import { worker } from "./worker";

export { GlobalBudget, RateLimiter, RelaySession, SignalRoom };

const app = createApp<LinkEnv>();
linkRoutes(app);
shareRoutes(app);
deviceListRoutes(app);
phoneRoutes(app);
resetRoutes(app);
accountDeletionRoutes(app, closeAccountRooms);

export default worker<LinkEnv>(app, [
  (env) => syncGlobalBudget(env),
  (env) => runDeletionJobs(env).then(() => undefined, () => logEvent("cron_failed", { code: "deletion_jobs" })),
  (env) => runShareExpiry(env),
  (env) => runResets(env),
  (env) => runPurchaseChecks(env),
  (env) => pruneIdleGuests(env),
], [(env) => runPurchaseRechecks(env)]);
