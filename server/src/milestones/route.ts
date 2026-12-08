// The opt-in anonymous milestone count. No auth; nothing but the day, the
// milestone and the app version is kept, as one counter row.
import type { Hono } from "hono";
import type { AppEnv } from "../app";
import { utcDay } from "../day";
import { must, readObject } from "../http/body";
import { limitByIp } from "../limits/limits";

/** The three milestones; the `milestones_daily` CHECK holds the same list. */
export const MILESTONES = ["workspace_ready", "agent_session_within_24h", "survived_10_min_screen_off"] as const;

/** An Android `versionName` such as `1.0.0` or `1.2.0-rc1`: short and plain, so the column holds no free text. */
const APP_VERSION = /^[0-9]{1,4}(\.[0-9]{1,4}){0,3}(-[A-Za-z0-9.]{1,16})?$/;

export function milestoneRoutes<E extends AppEnv>(app: Hono<E>): void {
  app.post("/v1/milestones", async (c) => {
    // The per-IP count lives only in the limiter's memory; the address never reaches D1.
    await limitByIp(c.env, "milestones", c.req.raw);
    const body = await readObject(c);
    const milestone = must(typeof body.milestone === "string" && (MILESTONES as readonly string[]).includes(body.milestone) && body.milestone);
    const appVersion = must(typeof body.app_version === "string" && APP_VERSION.test(body.app_version) && body.app_version);
    await c.env.DB.prepare(
      "INSERT INTO milestones_daily (day, milestone, app_version, count) VALUES (?, ?, ?, 1) " +
        "ON CONFLICT (day, milestone, app_version) DO UPDATE SET count = count + 1",
    )
      .bind(utcDay(Date.now()), milestone, appVersion)
      .run();
    return c.body(null, 204);
  });
}
