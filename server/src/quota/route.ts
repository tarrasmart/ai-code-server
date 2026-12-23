// Read-only quota route for the alert workflow: Cloudflare Email Routing is not used,
// so a scheduled GitHub Actions workflow in the public repository reads this aggregate and fails when an alert is
// open (quota alerts and, since, failed Cron jobs), and GitHub mails the owner. Aggregates only; the route does
// not exist without OPS_TOKEN.
import type { Hono } from "hono";
import type { AppEnv } from "../app";
import { bearer } from "../auth/tokens";
import { sha256, utf8 } from "../crypto/encoding";
import { ApiError } from "../http/errors";
import { json } from "../http/json";
import { founderAlerts } from "../purchases/founder";
import { cronFailureAlerts } from "./cron-failures";
import { type Alert, quotaStatus, yesterdayAlerts } from "./watch";

export interface OpsQuotaReport {
  day: string;
  open: boolean;
  alerts: Alert[];
  quotas: Awaited<ReturnType<typeof quotaStatus>>["quotas"];
  relay: Awaited<ReturnType<typeof quotaStatus>>["relay"];
}

/**
 * The route's body at `now`: today's recorded alerts, yesterday's in the first hours of a day, and failed
 * Cron jobs of today and yesterday, all in the same shape.
 */
export async function opsQuotaReport(db: D1Database, now: number): Promise<OpsQuotaReport> {
  const status = await quotaStatus(db, now);
  // Failed Cron jobs of today and yesterday, yesterday's late alerts, and Founder sales nearing 500 are open alerts too.
  const alerts = [...status.recorded, ...(await yesterdayAlerts(db, now)), ...(await cronFailureAlerts(db, now)), ...(await founderAlerts(db, now))];
  return { day: status.day, open: alerts.length > 0, alerts, quotas: status.quotas, relay: status.relay };
}

async function sameSecret(presented: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(utf8(presented)), sha256(utf8(expected))]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export function quotaRoutes(app: Hono<AppEnv>): void {
  app.get("/v1/ops/quota", async (c) => {
    const expected = c.env.OPS_TOKEN;
    if (expected === undefined || expected.length < 32) {
      throw new ApiError("not_found");
    }
    if (!(await sameSecret(bearer(c.req.header("Authorization")), expected))) {
      throw new ApiError("unauthenticated");
    }
    return json(await opsQuotaReport(c.env.DB, Date.now()), 200, { "Cache-Control": "no-store" });
  });
}
