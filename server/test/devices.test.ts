import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { decodeJwt, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { SCOPES } from "../src/limits/limits";
import type { RateLimiter } from "../src/limits/rate-limiter";
import { RENEWAL_GRACE_MS } from "../src/devices/plan";
import {
  b64url,
  binding,
  deviceToken,
  newDevice,
  readyDevice,
  register,
  registerBody,
  signIn,
  signWith,
  spendMany,
  testId,
} from "./accounts";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  serveGoogle(google);
});

/**
 * Drops a Durable Object from memory. workerd also frees an idle object by itself (the test pool prevents that only for
 * its own runner object), and a loaded machine can do so before this call; then `evictDurableObject` throws "not
 * currently running", which means the object is already out of memory, the state the caller wants.
 */
async function evictIfRunning(stub: DurableObjectStub): Promise<void> {
  try {
    await evictDurableObject(stub);
  } catch (e) {
    if (!String(e).includes("not currently running")) {
      throw e;
    }
  }
}

async function codeOf(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

function authed(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return api(path, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` } });
}

const sessionKey = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);

describe("POST /v1/devices/register", () => {
  it("stores the public keys as a guest device, and a repeat from the same key holder is accepted", async () => {
    const { session, accountId } = await signIn(google, "reg-ok");
    const device = await newDevice();
    const body = await registerBody(device);
    const res = await register(session, body);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ deviceId: device.deviceId, status: "guest" });
    const row = await env.DB.prepare("SELECT * FROM devices WHERE device_id = ?").bind(device.deviceId).first();
    expect(row).toMatchObject({ account_id: accountId, kind: "phone", client: "app", status: "guest", proto_major: 1 });
    expect(new Uint8Array(row?.identity_key as number[])).toEqual(device.identityKey);
    expect((await register(session, { ...body, protocol: { major: 1, minor: 2 } })).status).toBe(201);
    const again = await env.DB.prepare("SELECT proto_minor FROM devices WHERE device_id = ?").bind(device.deviceId).first();
    expect(again?.proto_minor).toBe(2);
  });

  it("refuses a binding not signed by the identity key, or for another device", async () => {
    const { session } = await signIn(google, "reg-badsig");
    const device = await newDevice();
    const other = await newDevice();
    const body = await registerBody(device);
    const forged = { ...body, binding: { ...(await binding(other)), deviceId: device.deviceId } };
    const res = await register(session, forged);
    expect(res.status).toBe(422);
    expect(await codeOf(res)).toBe("bad_signature");
    const tampered = { ...body, binding: { ...(body.binding as object), notAfter: Date.now() + 40 * 86_400_000 } };
    expect((await register(session, tampered)).status).toBe(422);
    expect((await register(session, { ...body, binding: await binding(other) })).status).toBe(400);
    const stale = { ...body, binding: await binding(device, { notAfter: Date.now() - 1 }) };
    expect(await codeOf(await register(session, stale))).toBe("expired");
  });

  it("validates every field", async () => {
    const { session } = await signIn(google, "reg-validate");
    const device = await newDevice();
    const body = await registerBody(device);
    const bad = [
      { ...body, deviceId: "not-an-id" },
      { ...body, kind: "watch" },
      { ...body, identityKey: b64url(new Uint8Array(31)) },
      { ...body, identityKey: "+/+/" },
      { ...body, protocol: { major: -1, minor: 0 } },
      { ...body, protocol: "1.0" },
      { ...body, binding: { ...(body.binding as object), v: 2 } },
      { ...body, client: "connector" },
      { ...body, client: undefined },
    ];
    for (const b of bad) {
      expect((await register(session, b)).status).toBe(400);
    }
  });

  it("never links one device ID to two accounts", async () => {
    const a = await signIn(google, "reg-conflict-a");
    const b = await signIn(google, "reg-conflict-b");
    const device = await newDevice();
    const body = await registerBody(device);
    expect((await register(a.session, body)).status).toBe(201);
    const res = await register(b.session, body);
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe("conflict");
    const thief = await newDevice();
    const sameId = { ...(await registerBody({ ...thief, deviceId: device.deviceId })) };
    expect((await register(a.session, sameId)).status).toBe(409);
  });

  it("accepts the connector's session with client connector, and only here", async () => {
    await signIn(google, "reg-connector");
    const { session } = await signIn(google, "reg-connector", true);
    const device = await newDevice();
    expect((await register(session, await registerBody(device, "app"))).status).toBe(400);
    expect((await register(session, await registerBody(device, "connector"))).status).toBe(201);
    const row = await env.DB.prepare("SELECT client, kind FROM devices WHERE device_id = ?").bind(device.deviceId).first();
    expect(row).toEqual({ client: "connector", kind: "computer" });
  });

  it("refuses missing, forged, expired and wrong-kind tokens, and deleted accounts", async () => {
    const { session, accountId } = await signIn(google, "reg-tokens");
    const body = await registerBody(await newDevice());
    const now = Math.floor(Date.now() / 1000);
    const forge = (key: Uint8Array, kid: string, claims: Record<string, unknown>, exp = now + 600): Promise<string> =>
      new SignJWT({ typ: "acct", fuid: "x", at: now, ...claims })
        .setProtectedHeader({ alg: "HS256", kid })
        .setIssuer("tarra-code")
        .setSubject(accountId)
        .setIssuedAt(now - 10)
        .setExpirationTime(exp)
        .sign(key);
    const bad = [
      "",
      "garbage",
      await forge(sessionKey(0x99), "s2", {}),
      await forge(sessionKey(0x12), "s9", {}),
      await forge(sessionKey(0x12), "s2", {}, now - 1),
      await forge(sessionKey(0x12), "s2", { typ: "dev", dev: testId(), plan: "pro", listed: true }),
    ];
    for (const token of bad) {
      const res = await register(token, body);
      expect(res.status).toBe(401);
    }
    expect((await api("/v1/devices/register", { method: "POST", body: JSON.stringify(body) })).status).toBe(401);
    expect((await register(await forge(sessionKey(0x11), "s1", {}), body)).status).toBe(201);
    await env.DB.prepare("DELETE FROM accounts WHERE account_id = ?").bind(accountId).run();
    const gone = await register(session, await registerBody(await newDevice()));
    expect(gone.status).toBe(410);
    expect(await codeOf(gone)).toBe("account_deleted");
  });
});

describe("device tokens (POST /v1/device/challenge and POST /v1/device/token)", () => {
  it("answers a challenge signed by the identity key with a 1 h device token", async () => {
    const { device, accountId } = await readyDevice(google, "tok-ok");
    const res = await deviceToken(device);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ plan: "free", listed: false });
    const claims = decodeJwt(res.body.deviceToken as string);
    expect(claims).toMatchObject({ typ: "dev", sub: accountId, dev: device.deviceId, plan: "free", listed: false });
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(3600);
  });

  it("puts the plan and the listed state in the token", async () => {
    const { device, accountId } = await readyDevice(google, "tok-plan");
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare("UPDATE devices SET status = 'listed' WHERE device_id = ?").bind(device.deviceId),
      env.DB.prepare(
        "INSERT INTO purchases (token_hash, token_sealed, product_id, base_plan, plan, source, play_state, period_end, " +
          "checked_at, next_check_at, account_id, state_since, created_at) " +
          "VALUES (?, x'00', 'code_pro', 'yearly', 'pro', 'subscription', 'active', ?, ?, ?, ?, ?, ?)",
      ).bind(`hash-${device.deviceId}`, now + 86_400_000, now, now, accountId, now, now),
    ]);
    const res = await deviceToken(device);
    expect(res.body).toMatchObject({ plan: "pro", listed: true });
    // Just past the period end an active subscription is inside its renewal grace; after the grace it is Free.
    await env.DB.prepare("UPDATE purchases SET period_end = ? WHERE account_id = ?").bind(now - 1, accountId).run();
    expect((await deviceToken(device)).body.plan).toBe("pro");
    await env.DB.prepare("UPDATE purchases SET period_end = ? WHERE account_id = ?").bind(now - RENEWAL_GRACE_MS - 1, accountId).run();
    expect((await deviceToken(device)).body.plan).toBe("free");
  });

  it("refuses a wrong signature, a tampered, foreign or expired challenge, an unknown and a removed device", async () => {
    const { device } = await readyDevice(google, "tok-bad");
    const other = await newDevice();
    const challengeFor = async (deviceId: string): Promise<string> => {
      const res = await api("/v1/device/challenge", { method: "POST", body: JSON.stringify({ deviceId }) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { challenge: string; expiresAt: number };
      expect(body.expiresAt - Date.now()).toBeLessThanOrEqual(120_000);
      return body.challenge;
    };
    const token = async (deviceId: string, challenge: string, key: CryptoKey): Promise<Response> => {
      const sig = await signWith(key, "tarra-code/device-token/v1", Buffer.from(challenge, "base64url"));
      return api("/v1/device/token", { method: "POST", body: JSON.stringify({ deviceId, challenge, sig: b64url(sig) }) });
    };

    const wrongKey = await token(device.deviceId, await challengeFor(device.deviceId), other.identity.privateKey);
    expect(wrongKey.status).toBe(422);
    expect(await codeOf(wrongKey)).toBe("bad_signature");

    const challenge = Buffer.from(await challengeFor(device.deviceId), "base64url");
    challenge[30] = (challenge[30] ?? 0) ^ 1;
    expect((await token(device.deviceId, b64url(challenge), device.identity.privateKey)).status).toBe(401);
    expect((await token(device.deviceId, await challengeFor(other.deviceId), device.identity.privateKey)).status).toBe(401);

    const ts = new Uint8Array(8);
    new DataView(ts.buffer).setBigUint64(0, BigInt(Date.now() - 121_000));
    const head = new Uint8Array([...ts, ...crypto.getRandomValues(new Uint8Array(16))]);
    const macKey = await crypto.subtle.importKey("raw", new Uint8Array(32).fill(0x22), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const tag = new Uint8Array(await crypto.subtle.sign("HMAC", macKey, new Uint8Array([...head, ...new TextEncoder().encode(device.deviceId)])));
    const old = b64url(new Uint8Array([...head, ...tag.subarray(0, 16)]));
    const expired = await token(device.deviceId, old, device.identity.privateKey);
    expect(expired.status).toBe(410);
    expect(await codeOf(expired)).toBe("expired");

    expect((await token(other.deviceId, await challengeFor(other.deviceId), other.identity.privateKey)).status).toBe(401);

    await env.DB.prepare("UPDATE devices SET status = 'removed', removed_at = ? WHERE device_id = ?").bind(Date.now(), device.deviceId).run();
    const removed = await token(device.deviceId, await challengeFor(device.deviceId), device.identity.privateKey);
    expect(removed.status).toBe(403);
    expect(await codeOf(removed)).toBe("device_removed");
  });

  it("validates the bodies", async () => {
    const id = testId();
    for (const body of [{}, { deviceId: "x" }, { deviceId: 5 }]) {
      expect((await api("/v1/device/challenge", { method: "POST", body: JSON.stringify(body) })).status).toBe(400);
    }
    for (const body of [{ deviceId: id }, { deviceId: id, challenge: "AA", sig: b64url(new Uint8Array(64)) }, { deviceId: id, challenge: b64url(new Uint8Array(40)), sig: "AA" }]) {
      expect((await api("/v1/device/token", { method: "POST", body: JSON.stringify(body) })).status).toBe(400);
    }
  });

  it("limits challenges to 60 an hour per IP and device ID, and tokens to 60 per device, kept across eviction", async () => {
    const deviceId = testId();
    for (let i = 0; i < 60; i++) {
      const res = await api("/v1/device/challenge", { method: "POST", body: JSON.stringify({ deviceId }) });
      expect(res.status).toBe(200);
    }
    const limited = await api("/v1/device/challenge", { method: "POST", body: JSON.stringify({ deviceId }) });
    expect(limited.status).toBe(429);
    expect(await codeOf(limited)).toBe("rate_limited");
    const other = await api("/v1/device/challenge", { method: "POST", body: JSON.stringify({ deviceId: testId() }) });
    expect(other.status).toBe(200);

    // The per-device token bucket counts only signed requests and is stored, so an eviction keeps it.
    const { device, accountId } = await readyDevice(google, "tok-limit");
    // The device's hour is kept with its account's day, in one object of the account.
    await spendMany(`deviceToken:${accountId}`, [{ scope: "deviceToken", key: `d:${device.deviceId}` }], 59);
    const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`deviceToken:${accountId}`));
    await runInDurableObject(stub, (o: RateLimiter) => o.flush());
    const day = Math.floor(Date.now() / 86_400_000);
    const hour = Math.floor(Date.now() / SCOPES.deviceToken.windowMs);
    expect(await runInDurableObject(stub, async (_o, state) => (await state.storage.get<Record<string, number>>(`rate:deviceToken:${day}`))?.[`d:${device.deviceId}@${hour}`])).toBe(60);
    await evictIfRunning(stub);
    expect((await deviceToken(device)).status).toBe(429);
  });
});

describe("device-token routes (GET /v1/devices and PUT /v1/devices/push)", () => {
  it("reads the current chain after a version", async () => {
    const { token, accountId, device } = await readyDevice(google, "list-ok");
    const entry = (version: number): Uint8Array =>
      new TextEncoder().encode(JSON.stringify({ v: 1, accountId, version, op: version === 1 ? "genesis" : "rename", sig: "x" }));
    await env.DB.batch([
      ...[1, 2, 3].map((v) =>
        env.DB.prepare(
          "INSERT INTO device_lists (account_id, chain, version, op, signer, entry, entry_hash, created_at) VALUES (?, 0, ?, ?, ?, ?, ?, ?)",
        ).bind(accountId, v, v === 1 ? "genesis" : "rename", device.deviceId, entry(v), new Uint8Array(32), Date.now()),
      ),
      env.DB.prepare("INSERT INTO device_lists (account_id, chain, version, op, signer, entry, entry_hash, created_at) VALUES (?, 1, 1, 'genesis', ?, ?, ?, ?)").bind(
        accountId,
        device.deviceId,
        entry(99),
        new Uint8Array(32),
        Date.now(),
      ),
      env.DB.prepare("UPDATE accounts SET list_head = 3 WHERE account_id = ?").bind(accountId),
    ]);
    const all = (await (await authed(token, "/v1/devices")).json()) as { head: number; entries: { version: number }[]; resetPending: unknown; accountId: string };
    expect(all).toMatchObject({ accountId, chain: 0, head: 3, resetPending: null });
    expect(all.entries.map((e) => e.version)).toEqual([1, 2, 3]);
    const after = (await (await authed(token, "/v1/devices?from=2")).json()) as { entries: { version: number }[] };
    expect(after.entries.map((e) => e.version)).toEqual([3]);
    expect((await authed(token, "/v1/devices?from=-1")).status).toBe(400);
    expect((await authed(token, "/v1/devices?from=abc")).status).toBe(400);
  });

  it("stores and replaces the push token", async () => {
    const { token, device, accountId } = await readyDevice(google, "push-ok");
    const put = (fcmToken: unknown): Promise<Response> =>
      authed(token, "/v1/devices/push", { method: "PUT", body: JSON.stringify({ fcmToken }) });
    expect((await put("eA1b:APA91bFirst")).status).toBe(204);
    expect((await put("eA1b:APA91bSecond")).status).toBe(204);
    const rows = await env.DB.prepare("SELECT * FROM push_tokens WHERE device_id = ?").bind(device.deviceId).all();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]).toMatchObject({ account_id: accountId, fcm_token: "eA1b:APA91bSecond" });
    for (const bad of ["", "has space", 7, "x".repeat(4097)]) {
      expect((await put(bad)).status).toBe(400);
    }
  });

  it("refuses a removed device at once, before its token expires", async () => {
    const { token, device } = await readyDevice(google, "removed-now");
    expect((await authed(token, "/v1/devices")).status).toBe(200);
    await env.DB.prepare("UPDATE devices SET status = 'removed', removed_at = ? WHERE device_id = ?").bind(Date.now(), device.deviceId).run();
    const res = await authed(token, "/v1/devices");
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe("device_removed");
    expect((await authed(token, "/v1/devices/push", { method: "PUT", body: JSON.stringify({ fcmToken: "a:b" }) })).status).toBe(403);
  });

  it("refuses account sessions, forged and expired device tokens, and tokens of deleted accounts", async () => {
    const { token, session, accountId, device } = await readyDevice(google, "devtok-bad");
    expect((await authed(session, "/v1/devices")).status).toBe(401);
    const now = Math.floor(Date.now() / 1000);
    const forge = (key: Uint8Array, exp: number): Promise<string> =>
      new SignJWT({ typ: "dev", dev: device.deviceId, plan: "pro", listed: true })
        .setProtectedHeader({ alg: "HS256", kid: "s2" })
        .setIssuer("tarra-code")
        .setSubject(accountId)
        .setIssuedAt(now - 10)
        .setExpirationTime(exp)
        .sign(key);
    expect((await authed(await forge(sessionKey(0x77), now + 600), "/v1/devices")).status).toBe(401);
    expect((await authed(await forge(sessionKey(0x12), now - 1), "/v1/devices")).status).toBe(401);
    const [h, p] = token.split(".");
    expect((await authed(`${h}.${p}.`, "/v1/devices")).status).toBe(401);
    const none = `${btoa(JSON.stringify({ alg: "none" })).replace(/=+$/, "")}.${p}.`;
    expect((await authed(none, "/v1/devices")).status).toBe(401);
    await env.DB.prepare("DELETE FROM accounts WHERE account_id = ?").bind(accountId).run();
    const gone = await authed(token, "/v1/devices");
    expect(gone.status).toBe(410);
    expect(await codeOf(gone)).toBe("account_deleted");
  });

  it("limits each account to 120 calls a minute on authenticated routes", async () => {
    const { token } = await readyDevice(google, "devtok-rate");
    // The binding counts in windows aligned to the wall-clock minute (miniflare's ratelimit object), so a loop that
    // crosses a minute's end starts again from 0 and never meets the 429. A round that sees the minute change is not
    // counted and the next round runs inside the new minute (the loop takes about 1 s alone, up to 8 s under load).
    const minute = (): number => Math.floor(Date.now() / 60_000);
    let limited: Response | undefined;
    for (let round = 0; round < 3 && limited === undefined; round++) {
      const start = minute();
      for (let i = 0; i < 130 && limited === undefined && minute() === start; i++) {
        const res = await authed(token, "/v1/devices?from=0");
        if (res.status === 429) {
          limited = res;
        } else {
          expect(res.status).toBe(200);
        }
      }
    }
    expect(limited?.status).toBe(429);
    expect(limited?.headers.get("Retry-After")).toBe("60");
  });
});
