// Entry of staging, prod and the local top level (wrangler.toml): the /v1 app with Link's rooms, relays and wakes, and
// the Cron (each hour, one job a minute in minutes 0 to 7: quota watch and relay budget, account deletion jobs, share
// expiry, Start over, purchase checks, idle guests, push tokens idle 270 days, removed devices after 30 days; every
// other minute: purchase re-checks only). Nothing dev-only is part of this bundle.
import { accountDeletionRoutes } from "./account/delete";
import { createApp } from "./app";
import { HOURLY_JOBS } from "./cron-jobs";
import { resetRoutes } from "./devices/reset";
import { GlobalBudget } from "./link/global-budget";
import { shareRoutes } from "./link/shares";
import { runPurchaseRechecks } from "./purchases/cron";
import { worker } from "./worker";
import { deviceListRoutes } from "./devices/list";
import { phoneRoutes } from "./devices/phones";
import type { LinkEnv } from "./env";
import { RateLimiter } from "./limits/rate-limiter";
import { closeAccountRooms } from "./link/account-rooms";
import { RelaySession } from "./link/relay-session";
import { linkRoutes } from "./link/routes";
import { SignalRoom } from "./link/signal-room";

export { GlobalBudget, RateLimiter, RelaySession, SignalRoom };

const app = createApp<LinkEnv>();
linkRoutes(app);
shareRoutes(app);
deviceListRoutes(app);
phoneRoutes(app);
resetRoutes(app);
accountDeletionRoutes(app, closeAccountRooms);

export default worker<LinkEnv>(app, HOURLY_JOBS, [(env) => runPurchaseRechecks(env)]);
