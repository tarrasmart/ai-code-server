import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { ApiError, ERRORS, errorResponse } from "../src/http/errors";
import { isId, newId } from "../src/http/ids";
import { ID_PATTERN, api } from "./client";

type ErrorBody = { error: { code: string; message: string; requestId: string; retryAfterMs?: number } };

describe("error format", () => {
  it("answers an unknown route with not_found and the request ID of the header", async () => {
    const res = await api("/v1/nothing-here");
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    const body = (await res.json()) as ErrorBody;
    expect(Object.keys(body)).toEqual(["error"]);
    expect(body.error.code).toBe("not_found");
    expect(body.error.message).toBe(ERRORS.not_found[1]);
    expect(body.error.requestId).toMatch(ID_PATTERN);
    expect(res.headers.get("X-Request-Id")).toBe(body.error.requestId);
  });

  it("answers paths outside /v1 with not_found", async () => {
    expect((await api("/health")).status).toBe(404);
    expect((await api("/v2/health")).status).toBe(404);
  });

  it("refuses a body over 16 KB with too_large", async () => {
    const res = await api("/v1/health", { method: "POST", body: "x".repeat(16 * 1024 + 1) });
    expect(res.status).toBe(413);
    expect(((await res.json()) as ErrorBody).error.code).toBe("too_large");
  });

  it("turns a thrown ApiError into its status, code and Retry-After", async () => {
    const app = createApp();
    app.get("/v1/limited", () => {
      throw new ApiError("rate_limited", 60_000);
    });
    const res = await app.request("/v1/limited", {}, env);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    const body = (await res.json()) as ErrorBody;
    expect(body.error).toMatchObject({ code: "rate_limited", retryAfterMs: 60_000 });
    expect(Object.keys(body.error)).toEqual(["code", "message", "retryAfterMs", "requestId"]);
  });

  it("answers any other exception with internal and a fixed message", async () => {
    const app = createApp();
    app.get("/v1/boom", () => {
      throw new Error("detail that must not leak");
    });
    const res = await app.request("/v1/boom", {}, env);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("detail that must not leak");
    expect((JSON.parse(text) as ErrorBody).error.code).toBe("internal");
  });

  it("maps every code of the API table to its status", () => {
    for (const [code, [status]] of Object.entries(ERRORS)) {
      expect(errorResponse(code as keyof typeof ERRORS, newId()).status).toBe(status);
    }
  });

  it("issues distinct 26-character Crockford IDs", () => {
    const ids = new Set(Array.from({ length: 500 }, () => newId()));
    expect(ids.size).toBe(500);
    for (const id of ids) {
      expect(isId(id)).toBe(true);
    }
    expect(isId("01JD8X9A3M5C0V1K2T3W4Y5ZQR")).toBe(false);
    expect(isId("81jd8x9a3m5c0v1k2t3w4y5zqr")).toBe(false);
  });
});
