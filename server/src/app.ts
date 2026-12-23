import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { exportRoutes } from "./account/export";
import { accountRoutes } from "./account/route";
import type { DeviceAuth } from "./auth/middleware";
import type { AccountSession } from "./auth/tokens";
import { deviceRoutes } from "./devices/route";
import type { Env } from "./env";
import { healthRoutes } from "./health/route";
import { ApiError, errorResponse } from "./http/errors";
import { newId } from "./http/ids";
import { logEvent } from "./log/redact";
import { milestoneRoutes } from "./milestones/route";
import { founderRoutes } from "./purchases/founder";
import { purchaseRoutes } from "./purchases/route";
import { quotaRoutes } from "./quota/route";

export type AppEnv<B extends Env = Env> = {
  Bindings: B;
  Variables: { requestId: string; account?: AccountSession; device?: DeviceAuth };
};

/** Body caps: 16 KB, and 64 KB for `POST /v1/devices` (a device-list entry with signatures). */
export const MAX_BODY_BYTES = 16 * 1024;
export const MAX_LIST_BODY_BYTES = 64 * 1024;

/** The `/v1` app shared by every environment: request IDs, the body cap, errors and the routes. */
export function createApp<B extends Env = Env>(): Hono<AppEnv<B>> {
  const app = new Hono<AppEnv<B>>();

  app.use("*", async (c, next) => {
    const requestId = newId();
    c.set("requestId", requestId);
    await next();
    if (c.res.status === 101) {
      return;
    }
    // Every answer is JSON or empty; nosniff keeps a browser from reading one as anything else (an external security scanner asked for it).
    try {
      c.res.headers.set("X-Request-Id", requestId);
      c.res.headers.set("X-Content-Type-Options", "nosniff");
    } catch {
      const copy = new Response(c.res.body, c.res);
      copy.headers.set("X-Request-Id", requestId);
      copy.headers.set("X-Content-Type-Options", "nosniff");
      c.res = copy;
    }
  });

  const tooLarge = bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => errorResponse("too_large", c.get("requestId")) });
  const listTooLarge = bodyLimit({ maxSize: MAX_LIST_BODY_BYTES, onError: (c) => errorResponse("too_large", c.get("requestId")) });
  app.use("/v1/*", (c, next) => (c.req.method === "POST" && c.req.path === "/v1/devices" ? listTooLarge : tooLarge)(c, next));
  app.use("/v1/account/*", webPage);
  app.use("/v1/account", webPage);
  app.use("*", maintenance);

  healthRoutes(app);
  app.route("/", controlPlane());

  app.notFound((c) => errorResponse("not_found", c.get("requestId")));

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return errorResponse(err.code, c.get("requestId"), err.retryAfterMs);
    }
    logEvent("internal_error", { route: c.req.routePath, method: c.req.method });
    return errorResponse("internal", c.get("requestId"));
  });

  return app;
}

/**
 * CORS for the web deletion page: `POST /v1/account/session`, `GET /v1/account/export` and `DELETE /v1/account` answer the configured public-pages origin only, never
 * a wildcard; no cookies are involved (the bearer is in `Authorization`). Without `WEB_ORIGIN` no origin is allowed.
 */
const webPage = cors({
  origin: (origin, c) => {
    const allowed = (c.env as Env).WEB_ORIGIN ?? "";
    return allowed.length > 0 && origin === allowed ? origin : null;
  },
  allowMethods: ["GET", "POST", "DELETE"],
  allowHeaders: ["Authorization", "Content-Type"],
  maxAge: 600,
});

/**
 * Maintenance mode: with `MAINTENANCE` "1" every request answers 503
 * with plain words, before any route runs (sessions of devices, rooms and their WebSocket upgrades, relays, shares,
 * wakes, purchase verification), except the health check and what the Play account-deletion rule keeps open: a
 * sign-in session (`POST /v1/account/session`, needed by both), the data export (`GET /v1/account/export`) and account deletion (`DELETE /v1/account`), with the web
 * page's CORS preflight, and the ops quota route for the alert workflow. The code is `capacity`, which every shipped app (1.0.9, 1.1.0) already reads as "the service
 * is busy, try again later"; the message names maintenance. The Cron keeps running (deletion jobs must finish).
 */
export const MAINTENANCE_OPEN: readonly (readonly [method: string, path: string])[] = [
  ["GET", "/v1/health"],
  ["POST", "/v1/account/session"],
  ["GET", "/v1/account/export"],
  ["DELETE", "/v1/account"],
  // The read-only quota route (its OPS_TOKEN bearer as always) keeps the alert workflow working.
  ["GET", "/v1/ops/quota"],
];

/** How long a client is asked to wait in maintenance mode before it tries again. */
export const MAINTENANCE_RETRY_MS = 15 * 60_000;
export const MAINTENANCE_MESSAGE = "AI Code is down for maintenance. Your data is safe. Try again later.";

function maintenanceOpen(method: string, path: string): boolean {
  return MAINTENANCE_OPEN.some(([m, p]) => p === path && (m === method || method === "OPTIONS" || (m === "GET" && method === "HEAD")));
}

const maintenance: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.env.MAINTENANCE !== "1" || maintenanceOpen(c.req.method, c.req.path)) {
    await next();
    return;
  }
  return errorResponse("capacity", c.get("requestId"), MAINTENANCE_RETRY_MS, MAINTENANCE_MESSAGE);
};

/** The routes (milestones) on the base bindings; mounted into every environment's app. */
function controlPlane(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  accountRoutes(routes);
  exportRoutes(routes);
  deviceRoutes(routes);
  quotaRoutes(routes);
  purchaseRoutes(routes);
  founderRoutes(routes);
  milestoneRoutes(routes);
  return routes;
}
