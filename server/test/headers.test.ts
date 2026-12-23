import { describe, expect, it } from "vitest";
import { api } from "./client";

describe("X-Content-Type-Options", () => {
  it("is nosniff on a 200", async () => {
    const res = await api("/v1/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("is nosniff on a 401", async () => {
    const res = await api("/v1/shares");
    expect(res.status).toBe(401);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("is nosniff on a 404", async () => {
    const res = await api("/v1/no-such-route");
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});
