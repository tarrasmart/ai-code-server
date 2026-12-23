import type { Hono } from "hono";
import type { AppEnv } from "../app";
import { ApiError } from "../http/errors";
import { json } from "../http/json";

/** `GET /v1/health`: version and the lowest app served; reads nothing from D1 or a Durable Object. */
export function healthRoutes<E extends AppEnv>(app: Hono<E>): void {
  app.get("/v1/health", (c) => {
    const minApp = Number(c.env.MIN_APP);
    const version = c.env.SERVER_VERSION;
    if (!Number.isSafeInteger(minApp) || minApp < 0 || version.length === 0 || version.length > 32) {
      throw new ApiError("internal");
    }
    return json(
      { ok: c.env.MAINTENANCE !== "1", version, minApp },
      200,
      { "Cache-Control": "public, max-age=10" },
    );
  });
}
