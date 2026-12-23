import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MAINTENANCE_MESSAGE, MAINTENANCE_RETRY_MS } from "../src/app";
import { clearJwksCache } from "../src/auth/jwks";
import type { LinkEnv } from "../src/env";
import worker from "../src/index";
import { nextIp } from "./accounts";
import { BASE, ID_PATTERN } from "./client";
import { type Google, appCheckToken, idToken, newGoogle, serveGoogle } from "./google";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  serveGoogle(google);
});

/** The real entry module (`src/index.ts`) with `MAINTENANCE` set as `wrangler.toml` or the dashboard would set it. */
async function call(path: string, init: RequestInit = {}, maintenance = "1", bindings: Partial<LinkEnv> = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch!(
    new Request(`${BASE}${path}`, init) as Request<unknown, IncomingRequestCfProperties>,
    { ...(env as unknown as LinkEnv), MAINTENANCE: maintenance, ...bindings },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

/** A D1 binding that fails the test the moment anything reads or writes it. */
const untouchedDb = new Proxy(env.DB, {
  get() {
    throw new Error("a closed route touched D1 in maintenance mode");
  },
}) as D1Database;

/** Every route of that maintenance closes, with a body each would otherwise read. */
const CLOSED: readonly [method: string, path: string][] = [
  ["POST", "/v1/device/challenge"],
  ["POST", "/v1/device/token"],
  ["POST", "/v1/devices/register"],
  ["GET", "/v1/devices"],
  ["POST", "/v1/devices"],
  ["POST", "/v1/devices/revoke"],
  ["PUT", "/v1/devices/push"],
  ["POST", "/v1/devices/reset"],
  ["DELETE", "/v1/devices/reset"],
  ["GET", "/v1/account/phones"],
  ["DELETE", "/v1/account/phones/01hzzzzzzzzzzzzzzzzzzzzzzz"],
  ["GET", "/v1/signal"],
  ["POST", "/v1/wake"],
  ["POST", "/v1/turn"],
  ["POST", "/v1/relay"],
  ["GET", "/v1/relay/some-ticket"],
  ["POST", "/v1/shares"],
  ["GET", "/v1/shares"],
  ["POST", "/v1/shares/01hzzzzzzzzzzzzzzzzzzzzzzz/join"],
  ["POST", "/v1/shares/01hzzzzzzzzzzzzzzzzzzzzzzz/approve"],
  ["POST", "/v1/shares/01hzzzzzzzzzzzzzzzzzzzzzzz/extend"],
  ["POST", "/v1/shares/01hzzzzzzzzzzzzzzzzzzzzzzz/revoke"],
  ["POST", "/v1/purchases/verify"],
  ["GET", "/v1/entitlement"],
  ["GET", "/v1/founder"],
  ["POST", "/v1/milestones"],
  ["GET", "/v1/no-such-route"],
];

async function expectMaintenance(res: Response): Promise<void> {
  expect(res.status).toBe(503);
  expect(res.headers.get("Retry-After")).toBe(String(MAINTENANCE_RETRY_MS / 1000));
  expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
  expect(res.headers.get("X-Request-Id")).toMatch(ID_PATTERN);
  const body = (await res.json()) as { error: Record<string, unknown> };
  // `capacity` is the code the shipped apps (1.0.9, 1.1.0) already read as busy: they show "try again later".
  expect(body).toEqual({
    error: { code: "capacity", message: MAINTENANCE_MESSAGE, retryAfterMs: MAINTENANCE_RETRY_MS, requestId: body.error.requestId },
  });
  expect(body.error.requestId).toMatch(ID_PATTERN);
}

async function appSession(sub: string, maintenance: string, client?: "web"): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${await idToken(google.firebase[0]!, { sub })}`,
    "CF-Connecting-IP": nextIp(),
  };
  if (client === undefined) {
    headers["X-Firebase-AppCheck"] = await appCheckToken(google.appCheck[0]!);
  }
  return call("/v1/account/session", { method: "POST", headers, body: JSON.stringify(client === undefined ? {} : { client }) }, maintenance);
}

describe("maintenance mode (MAINTENANCE = 1)", () => {
  it("answers 503 with plain words on every closed route before the route runs, reading nothing from D1", async () => {
    for (const [method, path] of CLOSED) {
      const res = await call(
        path,
        {
          method,
          headers: { Authorization: "Bearer forged-or-real", "Content-Type": "application/json", "CF-Connecting-IP": nextIp() },
          body: method === "GET" ? undefined : "{}",
        },
        "1",
        { DB: untouchedDb },
      );
      await expectMaintenance(res).catch((e: unknown) => {
        throw new Error(`${method} ${path}: ${String(e)}`);
      });
    }
  });

  it("refuses a WebSocket upgrade to the signalling room and a relay with 503, never 101", async () => {
    for (const path of ["/v1/signal?room=account", "/v1/relay/some-ticket"]) {
      const res = await call(path, { headers: { Upgrade: "websocket", Authorization: "Bearer x" } }, "1", { DB: untouchedDb });
      expect(res.webSocket ?? null).toBeNull();
      await expectMaintenance(res);
    }
  });

  it("keeps health open and says ok false", async () => {
    const res = await call("/v1/health", {}, "1", { DB: untouchedDb });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false });
  });

  it("keeps sign-in, export and account deletion open (Play account-deletion rule), with the web page's preflight", async () => {
    const sub = `maint-${crypto.randomUUID()}`;
    // The account exists from before the incident.
    const made = await appSession(sub, "0");
    expect(made.status).toBe(200);
    const { accountId } = (await made.json()) as { accountId: string };

    const web = await appSession(sub, "1", "web");
    expect(web.status).toBe(200);
    const session = ((await web.json()) as { accountSession: string }).accountSession;

    const preflight = await call("/v1/account", {
      method: "OPTIONS",
      headers: { Origin: env.WEB_ORIGIN!, "Access-Control-Request-Method": "DELETE", "Access-Control-Request-Headers": "authorization" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(env.WEB_ORIGIN);

    const exported = await call("/v1/account/export", { headers: { Authorization: `Bearer ${session}`, Origin: env.WEB_ORIGIN! } });
    expect(exported.status).toBe(200);
    expect(exported.headers.get("Access-Control-Allow-Origin")).toBe(env.WEB_ORIGIN);

    const deleted = await call("/v1/account", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    expect(deleted.status).toBe(204);
    expect(await env.DB.prepare("SELECT 1 FROM accounts WHERE account_id = ?").bind(accountId).first()).toBeNull();
  });

  it("keeps the ops quota route open for the alert workflow, with its own bearer check", async () => {
    const refused = await call("/v1/ops/quota", { headers: { Authorization: "Bearer not-the-ops-token" } });
    expect(refused.status).toBe(401);
    const res = await call("/v1/ops/quota", { headers: { Authorization: `Bearer ${env.OPS_TOKEN}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("alerts");
  });

  it("still checks the session on the open routes: a forged bearer is refused, not served", async () => {
    const res = await call("/v1/account/export", { headers: { Authorization: "Bearer forged" } });
    expect(res.status).toBe(401);
    const del = await call("/v1/account", { method: "DELETE", headers: { Authorization: "Bearer forged" }, body: JSON.stringify({ confirm: "DELETE" }) });
    expect(del.status).toBe(401);
  });

  it("is off for any other value: 0, empty, or a typo never closes the service", async () => {
    for (const value of ["0", "", "true", " 1"]) {
      const res = await call("/v1/device/challenge", { method: "POST", headers: { "CF-Connecting-IP": nextIp() }, body: "{}" }, value);
      expect(res.status, `MAINTENANCE=${JSON.stringify(value)}`).not.toBe(503);
    }
  });

  it("keeps the CORS answer on a closed /v1/account route, so the web page reads the plain message", async () => {
    const res = await call("/v1/account/phones", { headers: { Origin: env.WEB_ORIGIN!, Authorization: "Bearer x" } }, "1", { DB: untouchedDb });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(env.WEB_ORIGIN);
    await expectMaintenance(res);
  });
});
