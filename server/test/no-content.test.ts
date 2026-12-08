import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { REDACTED, logEvent, redact } from "../src/log/redact";
import { api, captureLogs } from "./client";

const MARKER = "TOP-SECRET-CANARY";

describe("log redaction", () => {
  it("keeps numbers, booleans and code-shaped strings under code keys", () => {
    expect(redact({ bytes: 12, ok: true, code: "not_found", reason: "idle", route: "/v1/relay/:ticket", method: "GET" })).toEqual({
      bytes: 12,
      ok: true,
      code: "not_found",
      reason: "idle",
      route: "/v1/relay/:ticket",
      method: "GET",
    });
  });

  it("redacts free text, content-like keys, objects and non-finite numbers", () => {
    const out = redact({
      reason: `closed by ${MARKER}`,
      code: MARKER,
      route: `/v1/x?q=${MARKER}`,
      method: MARKER,
      prompt: "hello",
      body: { ct: MARKER },
      list: [MARKER],
      ratio: Number.NaN,
      [`${MARKER}`]: 1,
      "bad key": 2,
      event: "spoofed",
    });
    expect(out).toEqual({
      reason: REDACTED,
      code: REDACTED,
      route: REDACTED,
      method: REDACTED,
      prompt: REDACTED,
      body: REDACTED,
      list: REDACTED,
      ratio: REDACTED,
    });
    expect(JSON.stringify(out)).not.toContain(MARKER);
  });

  it("writes one JSON line and redacts a content-shaped event name", async () => {
    const lines = await captureLogs(async () => {
      logEvent("relay_closed", { bytes: 3 });
      logEvent(MARKER, { note: MARKER });
    });
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      { event: "relay_closed", bytes: 3 },
      { event: REDACTED, note: REDACTED },
    ]);
  });
});

describe("requests carrying content", () => {
  it("never put the content into a log line or an answer", async () => {
    const answers: string[] = [];
    const lines = await captureLogs(async () => {
      const app = createApp();
      app.post("/v1/explode", async (c) => {
        throw new Error(`failed on ${await c.req.text()}`);
      });
      const requests: [string, RequestInit][] = [
        [`/v1/${MARKER}`, {}],
        [`/v1/health?q=${MARKER}`, { headers: { "X-Note": MARKER, Authorization: `Bearer ${MARKER}` } }],
        ["/v1/health", { method: "POST", body: MARKER.repeat(2000) }],
        ["/v1/explode", { method: "POST", body: MARKER }],
      ];
      for (const [path, init] of requests) {
        const res = path === "/v1/explode" ? await app.request(path, init, env) : await api(path, init);
        answers.push(await res.text());
      }
    });
    for (const text of [...answers, ...lines]) {
      expect(text).not.toContain(MARKER);
    }
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      { event: "internal_error", route: "/v1/explode", method: "POST" },
    ]);
  });
});
