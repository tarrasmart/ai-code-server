// Regression tests of attacks on the Worker: each test proves one attack is refused.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { checkEntry, storeEntry } from "../src/devices/list";
import { runResets } from "../src/devices/reset";
import { ApiError } from "../src/http/errors";
import { SCOPES } from "../src/limits/limits";
import { clearPlayCache } from "../src/purchases/play";
import { clearStatementCache } from "../src/purchases/statement";
import { b64url, deviceToken, ipKey, newDevice, nextIp, register, registerBody, signIn, signWith, spend, spendMany, testId, type TestDevice } from "./accounts";
import { Chain } from "./chain";
import { api } from "./client";
import { appCheckToken, type Google, idToken, newGoogle, serveGoogle } from "./google";
import {
  type TestAccount,
  type TestLinkDevice,
  HOUR,
  account,
  addDevice,
  approveShare,
  createShare,
  errorCode,
  joinShare,
} from "./link";
import { purchaseToken, servePlay, subscription, verify } from "./play";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  clearPlayCache();
  clearStatementCache();
  serveGoogle(google);
});

function post(path: string, body: unknown, ip: string): Promise<Response> {
  return api(path, { method: "POST", headers: { "CF-Connecting-IP": ip }, body: JSON.stringify(body) });
}

/** `POST /v1/device/challenge` and `POST /v1/device/token` from one IP, signed by the device's identity key. */
async function tokenFrom(device: TestDevice, ip: string): Promise<Response> {
  const ch = await post("/v1/device/challenge", { deviceId: device.deviceId }, ip);
  expect(ch.status).toBe(200);
  const { challenge } = (await ch.json()) as { challenge: string };
  const sig = await signWith(device.identity.privateKey, "tarra-code/device-token/v1", Buffer.from(challenge, "base64url"));
  return post("/v1/device/token", { deviceId: device.deviceId, challenge, sig: b64url(sig) }, ip);
}

describe("Device-token limits count only what the device itself can spend", () => {
  it("60 junk token calls for a device from one IP leave its own token request from another IP working", async () => {
    const acc = await account(google);
    const victim = await addDevice(acc, false);
    const attacker = nextIp();
    for (let i = 0; i < 60; i++) {
      const junk = await post(
        "/v1/device/token",
        { deviceId: victim.deviceId, challenge: b64url(new Uint8Array(40)), sig: b64url(new Uint8Array(64)) },
        attacker,
      );
      expect(junk.status).not.toBe(200);
    }
    expect((await tokenFrom(victim.device, nextIp())).status).toBe(200);
  });

  it("60 challenge calls for a device from one IP leave its challenge from another IP working", async () => {
    const deviceId = testId();
    const attacker = nextIp();
    for (let i = 0; i < 60; i++) {
      expect((await post("/v1/device/challenge", { deviceId }, attacker)).status).toBe(200);
    }
    expect((await post("/v1/device/challenge", { deviceId }, attacker)).status).toBe(429);
    expect((await post("/v1/device/challenge", { deviceId }, nextIp())).status).toBe(200);
  });

  it("still limits the real key holder to 60 tokens an hour, counted after the signature", async () => {
    const acc = await account(google);
    const d = await addDevice(acc, false);
    // addDevice already took one token.
    await spendMany(`deviceToken:${acc.accountId}`, [{ scope: "deviceToken", key: `d:${d.deviceId}` }], 59);
    const res = await tokenFrom(d.device, nextIp());
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
  });
});

describe("Sign-in limits fit carrier NAT and bound each account", () => {
  async function session(sub: string, ip: string): Promise<Response> {
    return api("/v1/account/session", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await idToken(google.firebase[0]!, { sub })}`,
        "X-Firebase-AppCheck": await appCheckToken(google.appCheck[0]!),
        "CF-Connecting-IP": ip,
      },
      body: "{}",
    });
  }

  it("lets 11 people behind one address sign in within the hour", async () => {
    const ip = nextIp();
    for (let i = 0; i < 11; i++) {
      expect((await session(`cgnat-${i}-${crypto.randomUUID()}`, ip)).status).toBe(200);
    }
  });

  it(`still stops one address at ${SCOPES.session.limit} an hour`, async () => {
    const ip = nextIp();
    await spend("session", await ipKey(ip), SCOPES.session.limit);
    const res = await session(`cgnat-last-${crypto.randomUUID()}`, ip);
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
  });

  it(`stops one account at ${SCOPES.sessionAccount.limit} sign-ins an hour, whatever the address`, async () => {
    const sub = `busy-${crypto.randomUUID()}`;
    for (let i = 0; i < SCOPES.sessionAccount.limit; i++) {
      expect((await session(sub, nextIp())).status).toBe(200);
    }
    const res = await session(sub, nextIp());
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
    expect((await session(`other-${crypto.randomUUID()}`, nextIp())).status).toBe(200);
  });
});

describe("The purchase-check limit is never keyed by a caller-chosen value alone", () => {
  it(`stops one address at ${SCOPES.verifyIp.limit} checks an hour, whatever install hash it sends`, async () => {
    const play = servePlay(google);
    const ip = nextIp();
    await spend("verifyIp", await ipKey(ip), SCOPES.verifyIp.limit);
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    const res = await verify(google, { productId: "code_pro", purchaseToken: token, ip });
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
    expect(play.calls).toHaveLength(0);
    expect((await verify(google, { productId: "code_pro", purchaseToken: token, ip: nextIp() })).status).toBe(200);
  });
});

/** A Pro account whose app and connector sessions belong to the same Google user. */
async function proPair(): Promise<{ acc: TestAccount; connector: string }> {
  const sub = `pair-${crypto.randomUUID()}`;
  const app = await signIn(google, sub);
  const conn = await signIn(google, sub, true);
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO purchases (token_hash, token_sealed, product_id, base_plan, offer, plan, source, play_state, period_end, " +
      "checked_at, next_check_at, account_id, state_since, created_at) " +
      "VALUES (?, x'00', 'code_pro', 'monthly', NULL, 'pro', 'subscription', 'active', ?, ?, ?, ?, ?, ?)",
  )
    .bind(`hash-${app.accountId}`, now + 86_400_000, now, now, app.accountId, now, now)
    .run();
  return { acc: { accountId: app.accountId, session: app.session }, connector: conn.session };
}

/** A guest registered through the connector's session (client `connector`, kind computer). */
async function connectorGuest(session: string): Promise<TestLinkDevice> {
  const device = await newDevice();
  expect((await register(session, await registerBody(device, "connector"))).status).toBe(201);
  const token = await deviceToken(device);
  return { device, deviceId: device.deviceId, token: token.body.deviceToken as string };
}

async function status(id: string): Promise<string | undefined> {
  return (await env.DB.prepare("SELECT status FROM devices WHERE device_id = ?").bind(id).first<{ status: string }>())?.status;
}

describe("Genesis comes only from the app", () => {
  it("refuses genesis from a connector guest on an account that never had Link", async () => {
    const { acc, connector } = await proPair();
    const pc = await connectorGuest(connector);
    const chain = new Chain(acc);
    const res = await chain.post(pc, await chain.entry(pc, "genesis", { device: await chain.device(pc, [pc.deviceId], "computer") }));
    expect([res.status, await errorCode(res)]).toEqual([403, "not_member"]);
    expect(await status(pc.deviceId)).toBe("guest");
    const phone = await addDevice(acc, false);
    expect((await chain.genesis(phone)).status).toBe(201);
  });

  it("refuses genesis from a connector guest after Start over, and takes it from the app's guest", async () => {
    const { acc, connector } = await proPair();
    const a = await addDevice(acc, false);
    const first = new Chain(acc);
    expect((await first.genesis(a)).status).toBe(201);
    const pc = await connectorGuest(connector);
    const phone = await addDevice(acc, false);
    await env.DB.prepare("UPDATE accounts SET reset_at = ? WHERE account_id = ?").bind(Date.now() - 1, acc.accountId).run();
    await runResets(env);
    expect(await status(a.deviceId)).toBe("removed");
    const chain = new Chain(acc);
    const res = await chain.post(pc, await chain.entry(pc, "genesis", { device: await chain.device(pc, [pc.deviceId], "computer") }));
    expect([res.status, await errorCode(res)]).toEqual([403, "not_member"]);
    expect((await chain.genesis(phone)).status).toBe(201);
  });
});

describe("An append that loses to the Start over Cron changes nothing", () => {
  it("rolls the whole batch back when the head update finds the chain moved on", async () => {
    const acc = await account(google);
    const a = await addDevice(acc, false);
    const n = await addDevice(acc, false);
    const chain = new Chain(acc);
    expect((await chain.genesis(a)).status).toBe(201);
    const caller = { accountId: acc.accountId, deviceId: a.deviceId, plan: "pro", status: "listed", expiresAt: Date.now() + HOUR };
    const ctx = { env, get: (key: string) => (key === "device" ? caller : undefined) } as unknown as Parameters<typeof checkEntry>[0];
    const now = Date.now();
    const body = { expectedVersion: 1, entry: await chain.entry(a, "add", { device: await chain.device(n, [a.deviceId, n.deviceId]) }) };
    const checked = await checkEntry(ctx, body, "append", now);
    // The Cron commits between the check and the store.
    await env.DB.prepare("UPDATE accounts SET reset_at = ? WHERE account_id = ?").bind(now - 1, acc.accountId).run();
    await runResets(env);
    const err = await storeEntry(ctx, checked.entry, checked.version, checked.chain, checked.effects, now).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("list_conflict");
    expect(await status(n.deviceId)).toBe("guest");
    const stray = await env.DB.prepare("SELECT 1 AS present FROM device_lists WHERE account_id = ? AND chain = ? AND version = 2")
      .bind(acc.accountId, checked.chain)
      .first();
    expect(stray).toBeNull();
    // The new chain starts as usual.
    expect((await new Chain(acc).genesis(n)).status).toBe(201);
  });
});

/** A Pro account with a listed sharing device and an open share. */
async function sharing(): Promise<{ ownerDevice: TestLinkDevice; shareId: string }> {
  const owner = await account(google);
  const ownerDevice = await addDevice(owner);
  return { ownerDevice, shareId: await createShare(ownerDevice, "view", HOUR) };
}

async function guest(): Promise<{ acc: TestAccount; dev: TestLinkDevice }> {
  const acc = await account(google, "free");
  return { acc, dev: await addDevice(acc, false) };
}

function ticketFor(d: TestLinkDevice, peer: string, shareId: string): Promise<Response> {
  return api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${d.token}` }, body: JSON.stringify({ peer, room: `share:${shareId}` }) });
}

describe("An unapproved requester cannot spend the sharer's relay allowance", () => {
  it("refuses a requester's ticket and mints one once the request is allowed", async () => {
    const { ownerDevice, shareId } = await sharing();
    const req = await guest();
    expect((await joinShare(req.acc, shareId, req.dev.deviceId)).status).toBe(202);
    const refused = await ticketFor(req.dev, ownerDevice.deviceId, shareId);
    expect([refused.status, await errorCode(refused)]).toEqual([403, "not_member"]);
    expect((await approveShare(ownerDevice, shareId, { accountId: req.acc.accountId, deviceId: req.dev.deviceId, allow: true })).status).toBe(204);
    expect((await ticketFor(req.dev, ownerDevice.deviceId, shareId)).status).toBe(201);
  });
});

describe("Pending requests cannot keep a share full", () => {
  it("lets a sixth account ask while five requests are live, and still caps allowed members at five", async () => {
    const { ownerDevice, shareId } = await sharing();
    const askers: { acc: TestAccount; dev: TestLinkDevice }[] = [];
    for (let i = 0; i < 6; i++) {
      askers.push(await guest());
    }
    for (const g of askers) {
      expect((await joinShare(g.acc, shareId, g.dev.deviceId)).status).toBe(202);
    }
    for (const g of askers.slice(0, 5)) {
      expect((await approveShare(ownerDevice, shareId, { accountId: g.acc.accountId, deviceId: g.dev.deviceId, allow: true })).status).toBe(204);
    }
    const sixth = askers[5]!;
    const full = await approveShare(ownerDevice, shareId, { accountId: sixth.acc.accountId, deviceId: sixth.dev.deviceId, allow: true });
    expect([full.status, await errorCode(full)]).toEqual([409, "share_full"]);
    const late = await guest();
    const refused = await joinShare(late.acc, shareId, late.dev.deviceId);
    expect([refused.status, await errorCode(refused)]).toEqual([409, "share_full"]);
  });

  it("caps the live requests of one account across shares, and a lapsed one frees its place", async () => {
    const g = await guest();
    const shares: string[] = [];
    for (let i = 0; i < 4; i++) {
      shares.push((await sharing()).shareId);
    }
    for (const id of shares.slice(0, 3)) {
      expect((await joinShare(g.acc, id, g.dev.deviceId)).status).toBe(202);
    }
    const over = await joinShare(g.acc, shares[3]!, g.dev.deviceId);
    expect([over.status, await errorCode(over)]).toEqual([429, "rate_limited"]);
    // Asking again on a share it already asked counts once.
    expect((await joinShare(g.acc, shares[0]!, g.dev.deviceId)).status).toBe(202);
    await env.DB.prepare("UPDATE share_members SET lapses_at = ? WHERE share_id = ? AND account_id = ?")
      .bind(Date.now() - 1, shares[1], g.acc.accountId)
      .run();
    expect((await joinShare(g.acc, shares[3]!, g.dev.deviceId)).status).toBe(202);
  });
});

describe("The Worker stores and serves a recovery-key signature in an entry unchanged", () => {
  it("keeps a recoverySig field of a recovery entry byte for byte", async () => {
    const acc = await account(google);
    const a = await addDevice(acc, false);
    const chain = new Chain(acc);
    expect((await chain.genesis(a)).status).toBe(201);
    const recovery = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const recoveryKey = new Uint8Array((await crypto.subtle.exportKey("raw", recovery.publicKey)) as ArrayBuffer);
    const recoverySig = b64url(await signWith(recovery.privateKey, "tarra-link/device-list/v1", new Uint8Array([1, 2, 3])));
    const entry = await chain.entry(a, "recovery", { recoveryKey: b64url(recoveryKey), codeId: b64url(new Uint8Array(8)), recoverySig });
    expect((await chain.post(a, entry)).status).toBe(201);
    const read = await api("/v1/devices?from=1", { headers: { Authorization: `Bearer ${a.token}` } });
    const { entries } = (await read.json()) as { entries: Record<string, unknown>[] };
    expect(entries).toEqual([entry]);
  });
});
