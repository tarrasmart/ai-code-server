import { env } from "cloudflare:workers";
import { decodeJwt, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fuidHash } from "../src/account/route";
import { clearJwksCache } from "../src/auth/jwks";
import { SCOPES } from "../src/limits/limits";
import { ipKey, nextIp, spend } from "./accounts";
import { api } from "./client";
import {
  APP_CHECK_JWKS,
  appCheckToken,
  FIREBASE_JWKS,
  type Google,
  idToken,
  newGoogle,
  PROJECT_ID,
  rsaKey,
  serveGoogle,
} from "./google";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  google.calls.clear();
  google.cacheControl = "public, max-age=3600";
  serveGoogle(google);
});

async function session(id: string | null, appCheck: string | null, body?: unknown, ip = nextIp()): Promise<Response> {
  const headers: Record<string, string> = { "CF-Connecting-IP": ip };
  if (id !== null) {
    headers.Authorization = `Bearer ${id}`;
  }
  if (appCheck !== null) {
    headers["X-Firebase-AppCheck"] = appCheck;
  }
  return api("/v1/account/session", {
    method: "POST",
    headers,
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

async function codeOf(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

const appCheck = (): Promise<string> => appCheckToken(google.appCheck[0]!);
const id = (claims = {}, header = {}): Promise<string> => idToken(google.firebase[0]!, claims, header);
const nowS = (): number => Math.floor(Date.now() / 1000);

describe("POST /v1/account/session", () => {
  it("creates the account on first use and reuses it after", async () => {
    const token = await id({ sub: "user-create" });
    const first = await session(token, await appCheck(), { installHash: "q3Zb6p0yXk1f5sJw2VtR8w" });
    expect(first.status).toBe(200);
    expect(first.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    const a = (await first.json()) as Record<string, unknown>;
    expect(a.created).toBe(true);
    expect(a.deletionPending).toBe(false);
    expect(a.expiresAt).toBeGreaterThan(Date.now() + 3_500_000);
    const second = (await (await session(token, await appCheck())).json()) as Record<string, unknown>;
    expect(second.created).toBe(false);
    expect(second.accountId).toBe(a.accountId);
    const claims = decodeJwt(a.accountSession as string);
    expect(claims).toMatchObject({ typ: "acct", sub: a.accountId, email: "person@example.com", name: "Canary Person" });
    expect(claims.cli).toBeUndefined();
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(3600);
    const row = await env.DB.prepare("SELECT * FROM accounts WHERE account_id = ?").bind(a.accountId).first();
    expect(Object.keys(row ?? {}).sort()).toEqual([
      "account_id",
      "created_day",
      "fuid_hash",
      "fuid_sealed",
      "last_seen_day",
      "list_chain",
      "list_head",
      "reset_at",
    ]);
    const text = JSON.stringify(row) + new TextDecoder().decode(new Uint8Array(row?.fuid_sealed as number[]));
    for (const canary of ["user-create", "person@example.com", "Canary Person"]) {
      expect(text).not.toContain(canary);
    }
  });

  it("caches Google's keys as Cache-Control allows and refetches on an unknown kid", async () => {
    const token = await id({ sub: "user-cache" });
    expect((await session(token, await appCheck())).status).toBe(200);
    expect((await session(token, await appCheck())).status).toBe(200);
    expect(google.calls.get(FIREBASE_JWKS)).toBe(1);
    expect(google.calls.get(APP_CHECK_JWKS)).toBe(1);

    clearJwksCache();
    google.calls.clear();
    const rotated = await rsaKey("fb2");
    google.firebase.push(rotated);
    try {
      expect((await session(token, await appCheck())).status).toBe(200);
      const fresh = await idToken(rotated, { sub: "user-cache" });
      expect((await session(fresh, await appCheck())).status).toBe(200);
      expect(google.calls.get(FIREBASE_JWKS)).toBe(1);
    } finally {
      google.firebase.pop();
    }
  });

  it("refetches the keys when max-age has passed and stays inside the cooldown for unknown kids", async () => {
    google.cacheControl = "public, max-age=0";
    const token = await id({ sub: "user-maxage" });
    expect((await session(token, await appCheck())).status).toBe(200);
    expect((await session(token, await appCheck())).status).toBe(200);
    expect(google.calls.get(FIREBASE_JWKS)).toBe(2);

    google.cacheControl = "public, max-age=3600";
    clearJwksCache();
    google.calls.clear();
    const stranger = await rsaKey("unknown");
    expect((await session(token, await appCheck())).status).toBe(200);
    for (let i = 0; i < 3; i++) {
      const res = await session(await idToken(stranger, { sub: "user-maxage" }), await appCheck());
      expect(res.status).toBe(401);
    }
    expect(google.calls.get(FIREBASE_JWKS)).toBe(1);
  });

  it("refuses forged, expired, wrong-audience and wrong-issuer ID tokens", async () => {
    const forger = await rsaKey("fb1");
    const t = nowS();
    const cases = [
      await idToken(forger),
      await id({ exp: t - 1, iat: t - 3700 }),
      await id({ aud: "another-project" }),
      await id({ iss: "https://securetoken.google.com/another-project" }),
      await id({ sub: "" }),
      await id({ iat: t + 600 }),
      await id({ auth_time: t + 600 }),
      await id({ auth_time: undefined }),
      await new SignJWT({ iss: `https://securetoken.google.com/${PROJECT_ID}`, aud: PROJECT_ID, sub: "u", auth_time: t })
        .setProtectedHeader({ alg: "HS256", kid: "fb1" })
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(new Uint8Array(32)),
      `${(await id()).split(".").slice(0, 2).join(".")}.`,
      "not-a-jwt",
    ];
    for (const token of cases) {
      const res = await session(token, await appCheck());
      expect(res.status).toBe(401);
      expect(await codeOf(res)).toBe("unauthenticated");
    }
    expect((await session(null, await appCheck())).status).toBe(401);
  });

  it("requires a valid App Check token from the app", async () => {
    const token = await id({ sub: "user-appcheck" });
    const forger = await rsaKey("ac1");
    const t = nowS();
    const cases: (string | null)[] = [
      null,
      "",
      await appCheckToken(forger),
      await appCheckToken(google.appCheck[0]!, { exp: t - 1 }),
      await appCheckToken(google.appCheck[0]!, { aud: ["projects/999999999999"] }),
      await appCheckToken(google.appCheck[0]!, { iss: "https://firebaseappcheck.googleapis.com/999999999999" }),
      await idToken(google.firebase[0]!),
      // Another app of the same Firebase project (a web app, a debug app) is not the environment's app.
      await appCheckToken(google.appCheck[0]!, { sub: "1:123456789012:web:0a1b2c3d4e5f" }),
      await appCheckToken(google.appCheck[0]!, { sub: "1:123456789012:android:ffffffffffff" }),
      await appCheckToken(google.appCheck[0]!, { sub: undefined }),
    ];
    for (const ac of cases) {
      const res = await session(token, ac);
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe("app_check_failed");
    }
  });

  it("gives the connector a session without App Check that only device registration accepts", async () => {
    expect((await session(await id({ sub: "user-connector" }), await appCheck())).status).toBe(200);
    const res = await session(await id({ sub: "user-connector" }), null, { client: "connector" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { accountSession: string; created: boolean };
    expect(body.created).toBe(false);
    expect(decodeJwt(body.accountSession).cli).toBe("connector");
  });

  it("never creates an account for the connector, which has no App Check", async () => {
    const res = await session(await id({ sub: "user-connector-first" }), null, { client: "connector" });
    expect(res.status).toBe(404);
    expect(await codeOf(res)).toBe("not_found");
    const fuid = await fuidHash("user-connector-first");
    expect(await env.DB.prepare("SELECT 1 FROM accounts WHERE fuid_hash = ?").bind(fuid).first()).toBeNull();
  });

  it("accepts only Google sign-ins, whatever other provider the Firebase project allows", async () => {
    const google = { sign_in_provider: "google.com", identities: { "google.com": ["109876543210"] } };
    const others = [
      { firebase: { sign_in_provider: "password", identities: { email: ["person@example.com"] } } },
      { firebase: { sign_in_provider: "anonymous", identities: {} } },
      { firebase: { sign_in_provider: "custom", identities: {} } },
      { firebase: { identities: google.identities } },
      { firebase: "google.com" },
      { firebase: undefined },
    ];
    for (const [i, claims] of others.entries()) {
      for (const [appCheckToken, body] of [[await appCheck(), undefined], [null, { client: "connector" }], [null, { client: "web" }]] as const) {
        const res = await session(await id({ sub: `user-provider-${i}`, ...claims }), appCheckToken, body);
        expect(res.status).toBe(401);
        expect(await codeOf(res)).toBe("unauthenticated");
      }
      const fuid = await fuidHash(`user-provider-${i}`);
      expect(await env.DB.prepare("SELECT 1 FROM accounts WHERE fuid_hash = ?").bind(fuid).first()).toBeNull();
    }
    expect((await session(await id({ sub: "user-provider-google", firebase: google }), await appCheck())).status).toBe(200);
  });

  it("validates the body and never echoes it", async () => {
    const token = await id();
    for (const body of ["{", "[]", { installHash: "short" }, { installHash: 7 }, { client: "browser" }]) {
      const res = await session(token, await appCheck(), body);
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).not.toContain("browser");
      expect(text).not.toContain("short");
    }
  });

  it("answers 410 account_deleted while a deletion job for the user runs", async () => {
    const token = await id({ sub: "user-deleted" });
    const first = (await (await session(token, await appCheck())).json()) as { accountId: string };
    const row = await env.DB.prepare("SELECT fuid_hash, fuid_sealed FROM accounts WHERE account_id = ?")
      .bind(first.accountId)
      .first<{ fuid_hash: string; fuid_sealed: ArrayBuffer }>();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO deletions (job_id, fuid_hash, fuid_sealed, requested_at) VALUES (?, ?, ?, ?)").bind(
        "0job00000000000000000000aa",
        row!.fuid_hash,
        row!.fuid_sealed,
        Date.now(),
      ),
      env.DB.prepare("DELETE FROM accounts WHERE account_id = ?").bind(first.accountId),
    ]);
    const res = await session(token, await appCheck());
    expect(res.status).toBe(410);
    expect(await codeOf(res)).toBe("account_deleted");
  });

  it(`limits each IP to ${SCOPES.session.limit} an hour, and the connector to ${SCOPES.sessionConnector.limit}`, async () => {
    const ip = nextIp();
    const token = await id({ sub: "user-rate" });
    await spend("session", await ipKey(ip), SCOPES.session.limit - 1);
    expect((await session(token, await appCheck(), undefined, ip)).status).toBe(200);
    const limited = await session(token, await appCheck(), undefined, ip);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    const body = (await limited.json()) as { error: { code: string; retryAfterMs: number } };
    expect(body.error.code).toBe("rate_limited");
    expect(body.error.retryAfterMs).toBeLessThanOrEqual(3_600_000);
    expect((await session(token, await appCheck(), undefined, nextIp())).status).toBe(200);

    const connectorIp = nextIp();
    await spend("sessionConnector", await ipKey(connectorIp), SCOPES.sessionConnector.limit - 1);
    expect((await session(token, null, { client: "connector" }, connectorIp)).status).toBe(200);
    expect((await session(token, null, { client: "connector" }, connectorIp)).status).toBe(429);
  });

  it("fails closed when the App Check app ID is missing or belongs to another project", async () => {
    const saved = env.FIREBASE_APP_ID;
    try {
      for (const value of [undefined, "", "1:999999999999:android:0a1b2c3d4e5f", "not-an-app-id"]) {
        (env as { FIREBASE_APP_ID?: string }).FIREBASE_APP_ID = value;
        const res = await session(await id(), await appCheck());
        expect(res.status).toBe(500);
        expect(await codeOf(res)).toBe("internal");
      }
    } finally {
      (env as { FIREBASE_APP_ID?: string }).FIREBASE_APP_ID = saved;
    }
  });

  it("fails closed when the Firebase project is not configured", async () => {
    const saved = env.FIREBASE_PROJECT_ID;
    (env as { FIREBASE_PROJECT_ID?: string }).FIREBASE_PROJECT_ID = undefined;
    try {
      const res = await session(await id(), await appCheck());
      expect(res.status).toBe(500);
      expect(await codeOf(res)).toBe("internal");
    } finally {
      (env as { FIREBASE_PROJECT_ID?: string }).FIREBASE_PROJECT_ID = saved;
    }
  });
});
