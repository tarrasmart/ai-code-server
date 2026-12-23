import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { ID_PATTERN, api } from "./client";

describe("GET /v1/health", () => {
  it("answers ok, the version and the lowest app served, cacheable for 10 s", async () => {
    const res = await api("/v1/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=10");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(res.headers.get("X-Request-Id")).toMatch(ID_PATTERN);
    expect(await res.json()).toEqual({ ok: true, version: "server-v0", minApp: 0 });
  });

  it("answers ok false with 200 in maintenance mode", async () => {
    const res = await createApp().request("/v1/health", {}, { ...env, MAINTENANCE: "1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false });
  });

  it("reads nothing from D1", async () => {
    const db = new Proxy(env.DB, {
      get() {
        throw new Error("health touched D1");
      },
    });
    const res = await createApp().request("/v1/health", {}, { ...env, DB: db });
    expect(res.status).toBe(200);
  });

  it("answers internal on a broken MIN_APP instead of a wrong number", async () => {
    const res = await createApp().request("/v1/health", {}, { ...env, MIN_APP: "abc" });
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("internal");
  });
});
