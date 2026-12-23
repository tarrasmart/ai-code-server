// `POST /v1/milestones`: the opt-in anonymous milestone count. No auth; nothing but the day, the
// milestone and the app version is kept, as one counter row.
import type { Hono } from "hono";
import type { AppEnv } from "../app";
import { utcDay } from "../day";
import { must, readObject } from "../http/body";
import { limitByIp } from "../limits/limits";

/**
 * The milestones, then a limit sheet shown (one code per limit) and a free trial started, which count how many
 * installs reach a Pro moment and start a trial; the `milestones_daily` CHECK holds the same list (migration 0010).
 */
export const MILESTONES = [
  "workspace_ready",
  "agent_session_within_24h",
  "survived_10_min_screen_off",
  "limit_sheet_agent_session",
  "limit_sheet_shell",
  "limit_sheet_host",
  "limit_sheet_link",
  "limit_sheet_share",
  "limit_sheet_work_separately",
  "limit_sheet_pushes",
  "limit_sheet_deploy_target",
  "limit_sheet_theme",
  "limit_sheet_phones",
  "trial_started",
] as const;

/**
 * An Android `versionName` of a release, `major.minor.patch` (`1.0.9`, `1.1.0`): dropped the free
 * suffix, so every new row is one of few known versions and the column holds no free text.
 */
const APP_VERSION = /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/;
/**
 * The versions `POST /v1/milestones` takes: 1.1.0 (the first release that posts) to 1.9.9, minor and patch one
 * digit each. Every (milestone, version) pair of the range fits [MILESTONE_DAY_ROWS], so made-up versions can never
 * fill a day and keep a real one out; a release outside the range (1.10.0, 2.0.0) widens it here before that release
 * ships.
 */
export const MILESTONE_VERSIONS = { major: 1, minMinor: 1, maxMinor: 9, maxPatch: 9 } as const;

function knownVersion(text: string): boolean {
  if (!APP_VERSION.test(text)) {
    return false;
  }
  const [major, minor, patch] = text.split(".").map(Number) as [number, number, number];
  const v = MILESTONE_VERSIONS;
  return major === v.major && minor >= v.minMinor && minor <= v.maxMinor && patch <= v.maxPatch;
}

/**
 * Most rows one UTC day may hold, every (milestone, version) pair of the accepted range:
 * 14 milestones times 90 versions (1,260). The bound stays in the insert as a guard.
 */
export const MILESTONE_DAY_ROWS =
  MILESTONES.length * ((MILESTONE_VERSIONS.maxMinor - MILESTONE_VERSIONS.minMinor + 1) * (MILESTONE_VERSIONS.maxPatch + 1));

export function milestoneRoutes<E extends AppEnv>(app: Hono<E>): void {
  app.post("/v1/milestones", async (c) => {
    // The per-IP count lives only in the limiter's memory; the address never reaches D1.
    await limitByIp(c.env, "milestones", c.req.raw);
    const body = await readObject(c);
    const milestone = must(typeof body.milestone === "string" && (MILESTONES as readonly string[]).includes(body.milestone) && body.milestone);
    const appVersion = must(typeof body.app_version === "string" && knownVersion(body.app_version) && body.app_version);
    const day = utcDay(Date.now());
    await c.env.DB.prepare(
      "INSERT INTO milestones_daily (day, milestone, app_version, count) SELECT ?1, ?2, ?3, 1 " +
        "WHERE EXISTS (SELECT 1 FROM milestones_daily WHERE day = ?1 AND milestone = ?2 AND app_version = ?3) " +
        "OR (SELECT COUNT(*) FROM milestones_daily WHERE day = ?1) < ?4 " +
        "ON CONFLICT (day, milestone, app_version) DO UPDATE SET count = count + 1",
    )
      .bind(day, milestone, appVersion, MILESTONE_DAY_ROWS)
      .run();
    return c.body(null, 204);
  });
}
