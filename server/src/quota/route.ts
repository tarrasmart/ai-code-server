// Read-only quota route for the alert workflow: Cloudflare Email Routing is not used,
// so a scheduled GitHub Actions workflow in the public repository reads this aggregate and fails when an alert is
// open, and GitHub mails the owner. Aggregates only; the route does not exist without OPS_TOKEN.
import type { Hono } from "hono";
import type { AppEnv } from "../app";
import { bearer } from "../auth/tokens";
import { sha256, utf8 } from "../crypto/encoding";
import { ApiError } from "../http/errors";
import { json } from "../http/json";
import { quotaStatus } from "./watch";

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
    const status = await quotaStatus(c.env.DB, Date.now());
    return json(
      {
        day: status.day,
        open: status.recorded.length > 0,
        alerts: status.recorded,
        quotas: status.quotas,
        relay: status.relay,
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });
}
