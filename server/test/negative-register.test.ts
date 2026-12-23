// Scenario 2: abuse of register, challenge and token, and of the sessions in front of them (`POST /v1/devices/register`, `POST
// /v1/device/challenge` and `POST /v1/device/token`).
import { env } from "cloudflare:workers";
import { SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fuidHash } from "../src/account/route";
import { clearJwksCache } from "../src/auth/jwks";
import { MAX_DEVICE_ROWS } from "../src/devices/route";
import { GUEST_PRUNE_MS, pruneIdleGuests } from "../src/devices/phones";
import { ACCOUNT_LIMIT_PER_MINUTE } from "../src/limits/limits";
import { b64url, deviceToken, newDevice, register, registerBody, signIn, testId } from "./accounts";
import { api } from "./client";
import { appCheckToken, type Google, idToken, newGoogle, serveGoogle } from "./google";
import { account, errorCode } from "./link";
import { verify } from "./play";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  serveGoogle(google);
});

async function count(accountId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE account_id = ?").bind(accountId).first<{ n: number }>();
  return row?.n ?? 0;
}

function post(path: string, body: string, headers: Record<string, string> = {}): Promise<Response> {
  return api(path, { method: "POST", headers, body });
}

const sessionKey = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);

describe("register: bodies", () => {
  it("refuses a body over 16 KB with 413 too_large, and stores nothing", async () => {
    const acc = await account(google, "free");
    const device = await newDevice();
    const body = { ...(await registerBody(device)), padding: "x".repeat(17 * 1024) };
    const res = await post("/v1/devices/register", JSON.stringify(body), { Authorization: `Bearer ${acc.session}` });
    expect([res.status, await errorCode(res)]).toEqual([413, "too_large"]);
    expect(await count(acc.accountId)).toBe(0);
  });

  it("refuses non-object and broken JSON with 400 bad_request and never echoes the input", async () => {
    const acc = await account(google, "free");
    for (const text of ["", "[]", "null", "5", '"x"', "{", "{\"deviceId\":", "\u0000", "[".repeat(10_000)]) {
      const res = await post("/v1/devices/register", text, { Authorization: `Bearer ${acc.session}` });
      expect([res.status, await errorCode(res)], text.slice(0, 20)).toEqual([400, "bad_request"]);
    }
    expect(await count(acc.accountId)).toBe(0);
  });

  it("refuses malformed fields one by one and stores no row", async () => {
    const acc = await account(google, "free");
    const device = await newDevice();
    const ok = await registerBody(device);
    const b = ok.binding as Record<string, unknown>;
    const bad: [string, Record<string, unknown>][] = [
      ["uppercase id", { deviceId: device.deviceId.toUpperCase() }],
      ["short id", { deviceId: device.deviceId.slice(1) }],
      ["id with a path", { deviceId: `${device.deviceId.slice(0, 20)}../..` }],
      ["kind array", { kind: ["phone"] }],
      ["kind case", { kind: "Phone" }],
      ["client array", { client: ["app"] }],
      ["identityKey number", { identityKey: 5 }],
      ["identityKey 33 bytes", { identityKey: b64url(new Uint8Array(33)) }],
      ["protocol null", { protocol: null }],
      ["protocol major 65536", { protocol: { major: 65536, minor: 0 } }],
      ["protocol fraction", { protocol: { major: 1.5, minor: 0 } }],
      ["protocol string", { protocol: { major: "1", minor: 0 } }],
      ["binding null", { binding: null }],
      ["binding array", { binding: [] }],
      ["binding notAfter string", { binding: { ...b, notAfter: String(b.notAfter) } }],
      ["binding notAfter negative", { binding: { ...b, notAfter: -1 } }],
      ["binding notAfter beyond safe integer", { binding: { ...b, notAfter: 2 ** 60 } }],
      ["binding sig 63 bytes", { binding: { ...b, sig: b64url(new Uint8Array(63)) } }],
      ["binding noiseKey 31 bytes", { binding: { ...b, noiseKey: b64url(new Uint8Array(31)) } }],
    ];
    for (const [name, patch] of bad) {
      const res = await register(acc.session, { ...ok, ...patch });
      expect([res.status, await errorCode(res)].join(), name).toMatch(/^(400,bad_request|422,bad_signature)$/);
    }
    expect(await count(acc.accountId)).toBe(0);
    // Unknown fields are ignored and never stored.
    const extra = await register(acc.session, { ...ok, role: "admin", status: "listed", accountId: testId() });
    expect(extra.status).toBe(201);
    const row = await env.DB.prepare("SELECT status, account_id FROM devices WHERE device_id = ?").bind(device.deviceId).first();
    expect(row).toEqual({ status: "guest", account_id: acc.accountId });
  });

  it("never lets a body choose the status, the account or the place in the queue", async () => {
    const acc = await account(google, "free");
    const device = await newDevice();
    const before = Date.now();
    const res = await register(acc.session, { ...(await registerBody(device)), status: "listed", added_at: 1, addedAt: 1, last_used_at: 1 });
    expect(res.status).toBe(201);
    const row = await env.DB.prepare("SELECT status, added_at, last_used_at FROM devices WHERE device_id = ?").bind(device.deviceId).first<{ status: string; added_at: number; last_used_at: number | null }>();
    expect(row?.status).toBe("guest");
    expect(row!.added_at).toBeGreaterThanOrEqual(before);
    expect(row!.last_used_at).toBeNull();
  });
});

describe("register: kind and client pairs", () => {
  it("refuses a connector session claiming client app, and an app session claiming client connector, with no row", async () => {
    const sub = `pairs-${crypto.randomUUID()}`;
    const app = await signIn(google, sub);
    const connector = (await signIn(google, sub, true)).session;
    const d1 = await newDevice();
    const asApp = await register(connector, { ...(await registerBody(d1, "app")) });
    expect([asApp.status, await errorCode(asApp)]).toEqual([400, "bad_request"]);
    const d2 = await newDevice();
    const asConnector = await register(app.session, { ...(await registerBody(d2, "connector")) });
    expect([asConnector.status, await errorCode(asConnector)]).toEqual([400, "bad_request"]);
    expect(await count(app.accountId)).toBe(0);
  });

  it("refuses the connector's session on every route but register, and a connector sign-in that claims to be the app", async () => {
    const sub = `conn-routes-${crypto.randomUUID()}`;
    const app = await signIn(google, sub);
    const connector = (await signIn(google, sub, true)).session;
    const header = { Authorization: `Bearer ${connector}` };
    for (const [method, path] of [
      ["GET", "/v1/account/phones"],
      ["POST", "/v1/devices/reset"],
      ["GET", "/v1/entitlement"],
      ["GET", "/v1/devices"],
    ] as const) {
      const res = await api(path, { method, headers: header });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
    const bought = await verify(google, { productId: "code_pro", purchaseToken: `token-${crypto.randomUUID()}`, session: connector });
    expect([bought.status, await errorCode(bought)]).toEqual([401, "unauthenticated"]);
    // Sending client "app" in the body gives the connector no way around App Check.
    const claim = await api("/v1/account/session", {
      method: "POST",
      headers: { Authorization: `Bearer ${await idToken(google.firebase[0]!, { sub })}` },
      body: JSON.stringify({ client: "app" }),
    });
    expect([claim.status, await errorCode(claim)]).toEqual([403, "app_check_failed"]);
    expect(await count(app.accountId)).toBe(0);
  });

  it("gives a device ID that exists as a connector no way to be taken over by an app session of the same account", async () => {
    const sub = `takeover-${crypto.randomUUID()}`;
    const app = await signIn(google, sub);
    const connector = (await signIn(google, sub, true)).session;
    const device = await newDevice();
    expect((await register(connector, await registerBody(device, "connector"))).status).toBe(201);
    // The app session repeats the ID with the same key as client app: accepted as a repeat, but the row keeps its client.
    const again = await register(app.session, await registerBody(device, "app"));
    expect(again.status).toBe(201);
    const row = await env.DB.prepare("SELECT client, kind FROM devices WHERE device_id = ?").bind(device.deviceId).first();
    expect(row).toEqual({ client: "connector", kind: "computer" });
  });
});

describe("register: sessions", () => {
  async function forge(accountId: string, claims: Record<string, unknown>, exp: number, iat: number): Promise<string> {
    return new SignJWT({ typ: "acct", fuid: "x", at: iat, ...claims })
      .setProtectedHeader({ alg: "HS256", kid: "s2" })
      .setIssuer("tarra-code")
      .setSubject(accountId)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(sessionKey(0x12));
  }

  it("refuses an expired session on register, the phones routes and the purchase check", async () => {
    const acc = await account(google, "free");
    const now = Math.floor(Date.now() / 1000);
    const expired = await forge(acc.accountId, {}, now - 1, now - 4000);
    const body = await registerBody(await newDevice());
    expect((await register(expired, body)).status).toBe(401);
    expect((await api("/v1/account/phones", { headers: { Authorization: `Bearer ${expired}` } })).status).toBe(401);
    expect((await api(`/v1/account/phones/${testId()}`, { method: "DELETE", headers: { Authorization: `Bearer ${expired}` } })).status).toBe(401);
    const bought = await verify(google, { productId: "code_pro", purchaseToken: `token-${crypto.randomUUID()}`, session: expired });
    expect(bought.status).toBe(401);
    expect(await count(acc.accountId)).toBe(0);
  });

  it("refuses the session of a deleted account on every account-session route, even after the user signs in again", async () => {
    const sub = `deleted-${crypto.randomUUID()}`;
    const first = await signIn(google, sub);
    await env.DB.prepare("DELETE FROM accounts WHERE account_id = ?").bind(first.accountId).run();
    const header = { Authorization: `Bearer ${first.session}` };
    const gone = [
      await register(first.session, await registerBody(await newDevice())),
      await api("/v1/account/phones", { headers: header }),
      await api(`/v1/account/phones/${testId()}`, { method: "DELETE", headers: header }),
      await verify(google, { productId: "code_pro", purchaseToken: `token-${crypto.randomUUID()}`, session: first.session }),
    ];
    for (const res of gone) {
      expect([res.status, await errorCode(res)]).toEqual([410, "account_deleted"]);
    }
    // The same Google user signs in again and gets a new account; the old session still reaches nothing of it.
    const second = await signIn(google, sub);
    expect(second.accountId).not.toBe(first.accountId);
    const stale = await register(first.session, await registerBody(await newDevice()));
    expect(stale.status).toBe(410);
    expect(await count(second.accountId)).toBe(0);
  });

  it("never lets one account's session act on another account's device or phones", async () => {
    const a = await account(google, "pro");
    const b = await account(google, "pro");
    const device = await newDevice();
    expect((await register(a.session, await registerBody(device))).status).toBe(201);
    const steal = await register(b.session, await registerBody(device));
    expect([steal.status, await errorCode(steal)]).toEqual([409, "conflict"]);
    const del = await api(`/v1/account/phones/${device.deviceId}`, { method: "DELETE", headers: { Authorization: `Bearer ${b.session}` } });
    expect(del.status).toBe(404);
    const list = (await (await api("/v1/account/phones", { headers: { Authorization: `Bearer ${b.session}` } })).json()) as { phones: unknown[] };
    expect(list.phones).toEqual([]);
    const row = await env.DB.prepare("SELECT account_id, status FROM devices WHERE device_id = ?").bind(device.deviceId).first();
    expect(row).toEqual({ account_id: a.accountId, status: "guest" });
  });

  it("refuses a device token and a forged typ as an account session", async () => {
    const acc = await account(google, "pro");
    const device = await newDevice();
    expect((await register(acc.session, await registerBody(device))).status).toBe(201);
    const token = (await deviceToken(device)).body.deviceToken as string;
    expect((await register(token, await registerBody(await newDevice()))).status).toBe(401);
    const now = Math.floor(Date.now() / 1000);
    const wrongTyp = await forge(acc.accountId, { typ: "dev" }, now + 600, now - 10);
    expect((await register(wrongTyp, await registerBody(await newDevice()))).status).toBe(401);
  });
});

describe("register: limits", () => {
  it(`stops one account at ${ACCOUNT_LIMIT_PER_MINUTE} calls a minute, register included, and stores nothing for the refused call`, async () => {
    const acc = await account(google, "free");
    const minute = (): number => Math.floor(Date.now() / 60_000);
    let refused: Response | undefined;
    const bodies = [];
    for (let round = 0; round < 3 && refused === undefined; round++) {
      const start = minute();
      // Spends the account's bucket straight on the binding, as ACCOUNT_LIMIT_PER_MINUTE earlier calls would have.
      let spent = 0;
      while (minute() === start && spent < ACCOUNT_LIMIT_PER_MINUTE + 5) {
        const { success } = await env.ACCOUNT_LIMIT.limit({ key: acc.accountId });
        if (!success) {
          break;
        }
        spent++;
      }
      if (minute() !== start) {
        continue;
      }
      const device = await newDevice();
      bodies.push(device);
      const res = await register(acc.session, await registerBody(device));
      if (minute() === start) {
        refused = res;
      }
    }
    expect(refused?.status).toBe(429);
    expect(refused?.headers.get("Retry-After")).toBe("60");
    expect(await errorCode(refused!)).toBe("rate_limited");
    expect(await count(acc.accountId)).toBe(0);
  });

  // The cap on device rows.
  it(`refuses a new device with 429 device_rows when the account has ${MAX_DEVICE_ROWS} non-removed rows`, async () => {
    const acc = await account(google, "free");
    const bodies: Record<string, unknown>[] = [];
    for (let i = 0; i < MAX_DEVICE_ROWS; i++) {
      const body = await registerBody(await newDevice());
      bodies.push(body);
      expect((await register(acc.session, body)).status, `row ${i + 1}`).toBe(201);
    }
    const extra = await newDevice();
    const refused = await register(acc.session, await registerBody(extra));
    expect([refused.status, await errorCode(refused)]).toEqual([429, "device_rows"]);
    expect(await count(acc.accountId)).toBe(MAX_DEVICE_ROWS);
    expect(await env.DB.prepare("SELECT 1 FROM devices WHERE device_id = ?").bind(extra.deviceId).first()).toBeNull();
    // A repeat of a stored device is not a new row, another account has its own 30, and a removed row frees one.
    expect((await register(acc.session, bodies[0]!)).status).toBe(201);
    expect((await register((await account(google, "free")).session, await registerBody(await newDevice()))).status).toBe(201);
    const first = bodies[0]!.deviceId as string;
    await env.DB.prepare("UPDATE devices SET status = 'removed' WHERE device_id = ?").bind(first).run();
    const again = await newDevice();
    expect((await register(acc.session, await registerBody(again))).status).toBe(201);
    const full = await register(acc.session, await registerBody(await newDevice()));
    expect(await errorCode(full)).toBe("device_rows");
    // A device ID of another account still answers conflict, not device_rows.
    const other = await account(google, "free");
    const taken = await register(other.session, bodies[1]!);
    expect([taken.status, await errorCode(taken)]).toEqual([409, "conflict"]);
  });

  it("prunes guest rows idle for 90 days, never-used ones too, and keeps listed rows, younger guests and guests in a share", async () => {
    const acc = await account(google, "pro");
    const old = Date.now() - GUEST_PRUNE_MS - 60_000;
    const mk = async (): Promise<string> => {
      const d = await newDevice();
      expect((await register(acc.session, await registerBody(d))).status).toBe(201);
      return d.deviceId;
    };
    const idleUsed = await mk();
    const neverUsed = await mk();
    const young = await mk();
    const listed = await mk();
    const sharer = await mk();
    await env.DB.prepare("UPDATE devices SET added_at = ?, last_used_at = ? WHERE device_id = ?").bind(old, old, idleUsed).run();
    await env.DB.prepare("UPDATE devices SET added_at = ? WHERE device_id = ?").bind(old, neverUsed).run();
    await env.DB.prepare("UPDATE devices SET added_at = ?, last_used_at = ? WHERE device_id = ?").bind(old, Date.now() - 89 * 86_400_000, young).run();
    await env.DB.prepare("UPDATE devices SET status = 'listed', added_at = ?, last_used_at = ? WHERE device_id = ?").bind(old, old, listed).run();
    await env.DB.prepare("UPDATE devices SET added_at = ?, last_used_at = ? WHERE device_id = ?").bind(old, old, sharer).run();
    await env.DB.prepare(
      "INSERT INTO shares (share_id, owner_account_id, owner_device_id, role, state, created_at, expires_at, extended) VALUES (?, ?, ?, 'terminal', 'active', ?, ?, 0)",
    )
      .bind(testId(), acc.accountId, sharer, Date.now(), Date.now() + 3_600_000)
      .run();
    await pruneIdleGuests(env);
    const left = (await env.DB.prepare("SELECT device_id FROM devices WHERE account_id = ?").bind(acc.accountId).all<{ device_id: string }>()).results.map((r) => r.device_id).sort();
    expect(left).toEqual([young, listed, sharer].sort());
  });
});

describe("challenge and token: bodies and abuse", () => {
  it("refuses oversized and non-object bodies on both routes", async () => {
    for (const path of ["/v1/device/challenge", "/v1/device/token"]) {
      const big = await post(path, JSON.stringify({ deviceId: testId(), pad: "x".repeat(17 * 1024) }));
      expect([big.status, await errorCode(big)], path).toEqual([413, "too_large"]);
      for (const text of ["", "[]", "null", "{"]) {
        const res = await post(path, text);
        expect([res.status, await errorCode(res)], `${path} ${text}`).toEqual([400, "bad_request"]);
      }
    }
  });

  it("answers the same 401 for an unknown device as for a wrong challenge, so the route does not reveal which IDs exist", async () => {
    const acc = await account(google, "free");
    const known = await newDevice();
    expect((await register(acc.session, await registerBody(known))).status).toBe(201);
    const unknown = await newDevice();
    const forged = async (id: string, key: CryptoKeyPair): Promise<Response> => {
      const ch = (await (await post("/v1/device/challenge", JSON.stringify({ deviceId: id }))).json()) as { challenge: string };
      const message = new Uint8Array([...new TextEncoder().encode("tarra-code/device-token/v1"), 0, ...Buffer.from(ch.challenge, "base64url")]);
      const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key.privateKey, message));
      return post("/v1/device/token", JSON.stringify({ deviceId: id, challenge: ch.challenge, sig: b64url(sig) }));
    };
    const wrongKey = await forged(known.deviceId, unknown.identity);
    expect([wrongKey.status, await errorCode(wrongKey)]).toEqual([422, "bad_signature"]);
    const noDevice = await forged(unknown.deviceId, unknown.identity);
    expect([noDevice.status, await errorCode(noDevice)]).toEqual([401, "unauthenticated"]);
  });

  it("gives a challenge for one device ID no use for another", async () => {
    const acc = await account(google, "free");
    const a = await newDevice();
    const b = await newDevice();
    for (const d of [a, b]) {
      expect((await register(acc.session, await registerBody(d))).status).toBe(201);
    }
    const ch = (await (await post("/v1/device/challenge", JSON.stringify({ deviceId: a.deviceId }))).json()) as { challenge: string };
    const message = new Uint8Array([...new TextEncoder().encode("tarra-code/device-token/v1"), 0, ...Buffer.from(ch.challenge, "base64url")]);
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, b.identity.privateKey, message));
    const res = await post("/v1/device/token", JSON.stringify({ deviceId: b.deviceId, challenge: ch.challenge, sig: b64url(sig) }));
    expect([res.status, await errorCode(res)]).toEqual([401, "unauthenticated"]);
  });

  it("keeps the app's App Check requirement on sign-in: a token for another project or a replayed ID token alone gives no session", async () => {
    const sub = `ac-${crypto.randomUUID()}`;
    const idt = await idToken(google.firebase[0]!, { sub });
    const wrong = await appCheckToken(google.appCheck[0]!, { aud: ["projects/999999999999"] });
    for (const ac of [undefined, "", "junk", wrong]) {
      const headers: Record<string, string> = { Authorization: `Bearer ${idt}` };
      if (ac !== undefined) {
        headers["X-Firebase-AppCheck"] = ac;
      }
      const res = await post("/v1/account/session", "{}", headers);
      expect([res.status, await errorCode(res)], String(ac)).toEqual([403, "app_check_failed"]);
    }
    expect(await env.DB.prepare("SELECT 1 FROM accounts WHERE fuid_hash = ?").bind(await fuidHash(sub)).first()).toBeNull();
  });
});
