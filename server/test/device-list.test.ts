import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { clearStatementCache } from "../src/purchases/statement";
import { canonicalJson } from "../src/crypto/jcs";
import { type TestDevice, b64url, binding, deviceToken, signWith } from "./accounts";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { type TestAccount, type TestLinkDevice, account, addDevice, errorCode, everyRow, join, setPushToken } from "./link";
import { Chain, encoder, hashOf, sealed, sign } from "./chain";
import { openStatement } from "./play";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  serveGoogle(google);
});

async function status(id: string): Promise<string | undefined> {
  const row = await env.DB.prepare("SELECT status FROM devices WHERE device_id = ?").bind(id).first<{ status: string }>();
  return row?.status;
}

async function entitlement(d: TestLinkDevice): Promise<Record<string, unknown>> {
  const res = await api("/v1/entitlement", { headers: { Authorization: `Bearer ${d.token}` } });
  expect(res.status).toBe(200);
  return openStatement((await res.json()) as { statement: string; sig: string; kid: string });
}

function readList(d: TestLinkDevice, from?: number): Promise<Response> {
  return api(`/v1/devices${from === undefined ? "" : `?from=${from}`}`, { headers: { Authorization: `Bearer ${d.token}` } });
}

/** A Pro account whose first device turned Link on, and a second registered device not yet in the list. */
async function started(): Promise<{ acc: TestAccount; chain: Chain; a: TestLinkDevice; n: TestLinkDevice }> {
  const acc = await account(google);
  const a = await addDevice(acc, false);
  const n = await addDevice(acc, false);
  const chain = new Chain(acc);
  expect((await chain.genesis(a)).status).toBe(201);
  return { acc, chain, a, n };
}

describe("POST /v1/devices", () => {
  it("starts the chain with genesis and adds a paired device, which the account room hears", async () => {
    const { acc, chain, a, n } = await started();
    expect(await status(a.deviceId)).toBe("listed");
    const { client } = await join(a, "account");
    const res = await chain.add(a, n, [a.deviceId]);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ head: 2 });
    expect(await client.nextOfType("list_changed")).toEqual({ type: "list_changed", head: 2 });
    expect(await status(n.deviceId)).toBe("listed");

    const list = (await (await readList(n)).json()) as { accountId: string; head: number; entries: Record<string, unknown>[] };
    expect(list.accountId).toBe(acc.accountId);
    expect(list.head).toBe(2);
    expect(list.entries.map((e) => e.op)).toEqual(["genesis", "add"]);
    expect(list.entries[1]).toEqual(chain.last);
    const incremental = (await (await readList(n, 1)).json()) as { entries: unknown[] };
    expect(incremental.entries).toHaveLength(1);
    client.ws.close();
  });

  it("stores only public keys and sealed names", async () => {
    const { chain, a, n } = await started();
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    const rows = await everyRow();
    const stored = await env.DB.prepare("SELECT entry FROM device_lists WHERE signer = ? AND op = 'add'").bind(a.deviceId).first<{ entry: number[] }>();
    const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(stored!.entry))) as { device: Record<string, unknown> };
    expect(Object.keys(doc.device).sort()).toEqual(["binding", "deviceId", "identityKey", "kind", "nameSealed"]);
    expect(rows).not.toMatch(/PRIVATE|private_key/);
  });

  it("refuses a stale version, a wrong link, a bad signature and a foreign signer", async () => {
    const { chain, a, n } = await started();
    const entry = await chain.entry(a, "add", { device: await chain.device(n, [a.deviceId, n.deviceId]) });
    expect(await errorCode(await chain.post(a, entry, "/v1/devices", 0))).toBe("list_conflict");
    expect(await errorCode(await chain.post(a, await sign(a, { ...entry, prev: b64url(new Uint8Array(32)) })))).toBe("list_conflict");
    expect(await errorCode(await chain.post(a, { ...entry, createdAt: 1 }))).toBe("bad_signature");
    // The new device cannot add itself: it is not listed yet.
    const own = await chain.entry(n, "add", { device: await chain.device(n, [a.deviceId, n.deviceId]) });
    expect(await errorCode(await chain.post(n, own))).toBe("not_member");
    // The signer must be the calling device.
    expect((await chain.post(n, entry)).status).toBe(400);
    expect(await status(n.deviceId)).toBe("guest");
  });

  it("adds only a device registered under the same account, once, with its own keys", async () => {
    const { chain, a } = await started();
    const other = await addDevice(await account(google), false);
    expect(await errorCode(await chain.add(a, other, [a.deviceId]))).toBe("not_member");
    const n = await addDevice(chain.acc, false);
    const swapped = await chain.device(n, [a.deviceId, n.deviceId]);
    swapped.identityKey = b64url(other.device.identityKey);
    expect(await errorCode(await chain.post(a, await chain.entry(a, "add", { device: swapped })))).toBe("not_member");
    // The sealed name must reach every listed device and the new one.
    const narrow = await chain.device(n, [n.deviceId]);
    expect((await chain.post(a, await chain.entry(a, "add", { device: narrow }))).status).toBe(400);
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    expect(await errorCode(await chain.add(a, n, [a.deviceId, n.deviceId]))).toBe("conflict");
  });

  it("holds at most 10 devices", async () => {
    const { chain, a } = await started();
    const listed = [a.deviceId];
    for (let i = 0; i < 9; i++) {
      const d = await addDevice(chain.acc, false);
      expect((await chain.add(a, d, listed)).status).toBe(201);
      listed.push(d.deviceId);
    }
    const eleventh = await addDevice(chain.acc, false);
    const res = await chain.add(a, eleventh, listed);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("device_limit");
  });

  it("needs Pro to turn Link on or add a device; renames stay free", async () => {
    const free = await account(google, "free");
    const a = await addDevice(free, false);
    const chain = new Chain(free);
    expect(await errorCode(await chain.genesis(a))).toBe("plan_required");

    const { chain: pro, a: pa, n } = await started();
    expect((await pro.add(pa, n, [pa.deviceId])).status).toBe(201);
    await env.DB.prepare("DELETE FROM purchases WHERE account_id = ?").bind(pro.acc.accountId).run();
    const late = await addDevice(pro.acc, false);
    expect(await errorCode(await pro.add(pa, late, [pa.deviceId, n.deviceId]))).toBe("plan_required");
    const rename = await pro.entry(pa, "rename", { deviceId: n.deviceId, nameSealed: sealed([pa.deviceId, n.deviceId]) });
    expect((await pro.post(pa, rename)).status).toBe(201);
  });

  it("renames with a name sealed to every listed device, and rebinds a device's own Noise key", async () => {
    const { chain, a, n } = await started();
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    const wrong = await chain.entry(n, "rename", { deviceId: a.deviceId, nameSealed: sealed([n.deviceId]) });
    expect((await chain.post(n, wrong)).status).toBe(400);
    const unknown = await chain.entry(n, "rename", { deviceId: chain.acc.accountId, nameSealed: sealed([a.deviceId, n.deviceId]) });
    expect(await errorCode(await chain.post(n, unknown))).toBe("not_found");
    const rename = await chain.entry(n, "rename", { deviceId: a.deviceId, nameSealed: sealed([a.deviceId, n.deviceId], 176) });
    expect((await chain.post(n, rename)).status).toBe(201);

    const fresh = await binding(n.device);
    expect((await chain.post(n, await chain.entry(n, "rebind", { deviceId: n.deviceId, binding: fresh }))).status).toBe(201);
    const row = await env.DB.prepare("SELECT noise_key FROM devices WHERE device_id = ?").bind(n.deviceId).first<{ noise_key: number[] }>();
    expect(b64url(new Uint8Array(row!.noise_key))).toBe(fresh.noiseKey);
    const foreign = await chain.entry(n, "rebind", { deviceId: a.deviceId, binding: await binding(a.device) });
    expect((await chain.post(n, foreign)).status).toBe(400);
  });

  it("takes removals only on POST /v1/devices/revoke, and checkpoints wait for list compaction", async () => {
    const { chain, a, n } = await started();
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    const remove = await chain.entry(a, "remove", { deviceId: n.deviceId, reason: "removed" });
    expect((await chain.post(a, remove)).status).toBe(400);
    expect((await chain.post(a, await chain.entry(a, "checkpoint", { devices: [] }))).status).toBe(400);
    const add = await chain.entry(a, "rename", { deviceId: n.deviceId, nameSealed: sealed([a.deviceId, n.deviceId]) });
    expect((await chain.post(a, add, "/v1/devices/revoke")).status).toBe(400);
  });

  it("accepts a list body over 16 KB on POST /v1/devices only", async () => {
    const { a } = await started();
    const big = JSON.stringify({ expectedVersion: 1, entry: { pad: "x" }, pad: "x".repeat(20_000) });
    const res = await api("/v1/devices", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: big });
    expect(res.status).toBe(400);
    const elsewhere = await api("/v1/devices/revoke", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: big });
    expect(elsewhere.status).toBe(413);
  });
});

describe("POST /v1/devices/revoke", () => {
  it("cuts a removed device off at once: sockets, tokens and push token", async () => {
    const { chain, a, n } = await started();
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    await setPushToken(n, "fcm-token-of-n");
    const { client: aRoom } = await join(a, "account");
    const { client: nRoom } = await join(n, "account");
    const t0 = Date.now();
    const res = await chain.remove(a, n.deviceId);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ head: 3 });
    expect((await nRoom.closed).code).toBe(4403);
    expect(await aRoom.nextOfType("device_removed")).toEqual({ type: "device_removed", deviceId: n.deviceId });
    expect(await aRoom.nextOfType("list_changed")).toEqual({ type: "list_changed", head: 3 });
    expect(Date.now() - t0).toBeLessThan(60_000);
    expect(await status(n.deviceId)).toBe("removed");
    expect(await env.DB.prepare("SELECT 1 FROM push_tokens WHERE device_id = ?").bind(n.deviceId).first()).toBeNull();
    const refused = await readList(n);
    expect(refused.status).toBe(403);
    expect(await errorCode(refused)).toBe("device_removed");
    const again = await api("/v1/signal?room=account", { headers: { Upgrade: "websocket", Authorization: `Bearer ${n.token}` } });
    expect(again.status).toBe(403);
    aRoom.ws.close();
  });

  it("frees a removed listed phone's place at once: the 4th phone gets Pro on its next entitlement read", async () => {
    const { chain, a, n } = await started();
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    const g1 = await addDevice(chain.acc, false);
    const g2 = await addDevice(chain.acc, false);
    const base = Date.now() - 10_000;
    for (const [i, d] of [a, n, g1, g2].entries()) {
      await env.DB.prepare("UPDATE devices SET added_at = ?, last_used_at = ? WHERE device_id = ?").bind(base + i, base + i, d.deviceId).run();
    }
    clearStatementCache();
    expect(await entitlement(g2)).toMatchObject({ plan: "free", reason: "phone_limit" });
    expect((await chain.remove(a, n.deviceId)).status).toBe(201);
    const after = await entitlement(g2);
    expect(after.plan).toBe("pro");
    expect(after).not.toHaveProperty("reason");
  });

  it("closes the removed device's share-room sockets too", async () => {
    const { chain, a, n } = await started();
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    const shareId = "01jd8xa1b2c3d4e5f6g7h8j9k0";
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO shares (share_id, owner_account_id, owner_device_id, role, state, created_at, expires_at) VALUES (?, ?, ?, 'view', 'active', ?, ?)",
    )
      .bind(shareId, chain.acc.accountId, n.deviceId, now, now + 3_600_000)
      .run();
    const { client } = await join(n, `share:${shareId}`);
    expect((await chain.remove(a, n.deviceId)).status).toBe(201);
    expect((await client.closed).code).toBe(4403);
  });

  it("lets a device leave, and the last one leaving turns Link off for a new chain", async () => {
    const { chain, a, n } = await started();
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    expect((await chain.remove(n, n.deviceId, "left")).status).toBe(201);
    expect(await status(n.deviceId)).toBe("removed");
    const last = await chain.remove(a, a.deviceId, "left");
    expect(last.status).toBe(201);
    expect(await last.json()).toEqual({ head: 0 });
    const acc = await env.DB.prepare("SELECT list_chain, list_head FROM accounts WHERE account_id = ?")
      .bind(chain.acc.accountId)
      .first<{ list_chain: number; list_head: number }>();
    expect(acc).toEqual({ list_chain: 1, list_head: 0 });
    const next = await addDevice(chain.acc, false);
    const fresh = new Chain(chain.acc);
    expect((await fresh.genesis(next)).status).toBe(201);
  });

  it("refuses a removal of a device that is not listed, or by a device that is not", async () => {
    const { chain, a, n } = await started();
    expect(await errorCode(await chain.remove(a, n.deviceId))).toBe("not_found");
    const byGuest = await chain.entry(n, "remove", { deviceId: a.deviceId, reason: "removed" });
    expect(await errorCode(await chain.post(n, byGuest, "/v1/devices/revoke"))).toBe("not_member");
    const badReason = await chain.entry(a, "remove", { deviceId: a.deviceId, reason: "stolen" });
    expect((await chain.post(a, badReason, "/v1/devices/revoke")).status).toBe(400);
  });
});

/** The new identity key of a rotate: same device ID, a fresh Ed25519 pair. */
async function renewed(d: TestDevice): Promise<TestDevice> {
  const identity = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const identityKey = new Uint8Array((await crypto.subtle.exportKey("raw", identity.publicKey)) as ArrayBuffer);
  return { deviceId: d.deviceId, identity, identityKey };
}

/** A `rotate` entry: the new key in `sig`, the old one in `oldSig`, both over the entry without either. */
async function rotateEntry(chain: Chain, d: TestLinkDevice, next: TestDevice, oldKey = d.device.identity.privateKey): Promise<Record<string, unknown>> {
  const e: Record<string, unknown> = {
    v: 1,
    accountId: chain.acc.accountId,
    version: chain.head + 1,
    op: "rotate",
    createdAt: Date.now(),
    signer: d.deviceId,
    prev: await hashOf(chain.last!),
    deviceId: d.deviceId,
    identityKey: b64url(next.identityKey),
    binding: await binding(next),
  };
  const bytes = encoder.encode(canonicalJson(e)!);
  const sig = await signWith(next.identity.privateKey, "tarra-link/device-list/v1", bytes);
  const oldSig = await signWith(oldKey, "tarra-link/device-list/v1", bytes);
  return { ...e, sig: b64url(sig), oldSig: b64url(oldSig) };
}

async function recoveryPair(): Promise<{ key: CryptoKeyPair; publicKey: string }> {
  const key = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { key, publicKey: b64url(new Uint8Array((await crypto.subtle.exportKey("raw", key.publicKey)) as ArrayBuffer)) };
}

/** A `recover` entry signed by [recovery] for the guest [n], removing [remove]. */
async function recoverEntry(
  chain: Chain,
  recovery: CryptoKey,
  n: TestLinkDevice,
  remove: string[],
  recipients: string[],
  next: string,
): Promise<Record<string, unknown>> {
  const e: Record<string, unknown> = {
    v: 1,
    accountId: chain.acc.accountId,
    version: chain.head + 1,
    op: "recover",
    createdAt: Date.now(),
    signer: "recovery",
    prev: await hashOf(chain.last!),
    device: await chain.device(n, recipients),
    remove,
    recoveryKey: next,
    codeId: b64url(crypto.getRandomValues(new Uint8Array(8))),
  };
  const sig = await signWith(recovery, "tarra-link/device-list/v1", encoder.encode(canonicalJson(e)!));
  return { ...e, sig: b64url(sig) };
}

describe("Key rotation and recovery on POST /v1/devices", () => {
  it("renews a device's keys only with both signatures; tokens then follow the new key and others are woken", async () => {
    const { chain, a, n } = await started();
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    const next = await renewed(n.device);
    const forged = await rotateEntry(chain, n, next, (await renewed(n.device)).identity.privateKey);
    expect(await errorCode(await chain.post(n, forged))).toBe("bad_signature");
    const same = await rotateEntry(chain, n, n.device);
    expect((await chain.post(n, same)).status).toBe(400);
    const { client: aRoom } = await join(a, "account");

    expect((await chain.post(n, await rotateEntry(chain, n, next))).status).toBe(201);

    expect(await aRoom.nextOfType("list_changed")).toEqual({ type: "list_changed", head: 3 });
    const row = await env.DB.prepare("SELECT identity_key FROM devices WHERE device_id = ?").bind(n.deviceId).first<{ identity_key: number[] }>();
    expect(b64url(new Uint8Array(row!.identity_key))).toBe(b64url(next.identityKey));
    expect((await deviceToken(n.device)).body.error).toMatchObject({ code: "bad_signature" });
    expect((await deviceToken(next)).status).toBe(200);
    expect(await status(n.deviceId)).toBe("listed");
    aRoom.ws.close();
  });

  it("lets a guest of the account recover with the recovery key: it joins, the lost devices are cut off", async () => {
    const acc = await account(google);
    const a = await addDevice(acc, false);
    const b = await addDevice(acc, false);
    const n = await addDevice(acc, false);
    const first = await recoveryPair();
    const chain = new Chain(acc);
    const genesis = await chain.entry(a, "genesis", {
      device: await chain.device(a, [a.deviceId]),
      recovery: { recoveryKey: first.publicKey, codeId: b64url(crypto.getRandomValues(new Uint8Array(8))) },
    });
    expect((await chain.post(a, genesis)).status).toBe(201);
    expect((await chain.add(a, b, [a.deviceId])).status).toBe(201);
    const second = await recoveryPair();
    const replace = await chain.entry(a, "recovery", { recoveryKey: second.publicKey, codeId: b64url(crypto.getRandomValues(new Uint8Array(8))) });
    expect((await chain.post(a, replace)).status).toBe(201);
    const { client: bRoom } = await join(b, "account");
    const third = await recoveryPair();

    const replaced = await recoverEntry(chain, first.key.privateKey, n, [a.deviceId, b.deviceId], [n.deviceId], third.publicKey);
    expect(await errorCode(await chain.post(n, replaced))).toBe("bad_signature");
    const byListed = await recoverEntry(chain, second.key.privateKey, n, [b.deviceId], [a.deviceId, n.deviceId], third.publicKey);
    expect(await errorCode(await chain.post(a, byListed))).toBe("not_member");

    const recover = await recoverEntry(chain, second.key.privateKey, n, [a.deviceId, b.deviceId], [n.deviceId], third.publicKey);
    const res = await chain.post(n, recover);

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ head: 4 });
    expect((await bRoom.closed).code).toBe(4403);
    expect(await status(a.deviceId)).toBe("removed");
    expect(await status(b.deviceId)).toBe("removed");
    expect(await status(n.deviceId)).toBe("listed");
    const list = (await (await readList(n)).json()) as { head: number; entries: Record<string, unknown>[] };
    expect(list.head).toBe(4);
    expect(list.entries.map((e) => e.op)).toEqual(["genesis", "add", "recovery", "recover"]);
  });
});
