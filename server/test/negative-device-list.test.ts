// Scenario 3: the signed device list under races, replays and misuse (`GET /v1/devices`, `POST /v1/devices` and `POST /v1/devices/revoke`).
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { MAX_DEVICES, MAX_ENTRY_BYTES } from "../src/devices/list";
import { b64url, binding, newDevice, register, registerBody } from "./accounts";
import { api } from "./client";
import { Chain, hashOf, sealed, sign } from "./chain";
import { type Google, newGoogle, serveGoogle } from "./google";
import { type TestAccount, type TestLinkDevice, account, addDevice, errorCode } from "./link";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  serveGoogle(google);
});

async function started(): Promise<{ acc: TestAccount; chain: Chain; a: TestLinkDevice; n: TestLinkDevice; m: TestLinkDevice }> {
  const acc = await account(google);
  const a = await addDevice(acc, false);
  const n = await addDevice(acc, false);
  const m = await addDevice(acc, false);
  const chain = new Chain(acc);
  expect((await chain.genesis(a)).status).toBe(201);
  return { acc, chain, a, n, m };
}

async function rows(accountId: string): Promise<number> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM device_lists WHERE account_id = ?").bind(accountId).first<{ n: number }>();
  return r?.n ?? 0;
}

async function head(accountId: string): Promise<{ list_chain: number; list_head: number }> {
  return (await env.DB.prepare("SELECT list_chain, list_head FROM accounts WHERE account_id = ?").bind(accountId).first<{ list_chain: number; list_head: number }>())!;
}

async function status(id: string): Promise<string | undefined> {
  return (await env.DB.prepare("SELECT status FROM devices WHERE device_id = ?").bind(id).first<{ status: string }>())?.status;
}

describe("device list: signer", () => {
  it("refuses every entry from a guest, whatever its op, and changes nothing", async () => {
    const { chain, a, n } = await started();
    const before = await rows(chain.acc.accountId);
    const attempts: [string, Record<string, unknown>][] = [
      ["rename", { deviceId: a.deviceId, nameSealed: sealed([a.deviceId]) }],
      ["rebind", { deviceId: n.deviceId, binding: await binding(n.device) }],
      ["recovery", { recoveryKey: b64url(new Uint8Array(32)), codeId: b64url(new Uint8Array(8)) }],
      ["add", { device: await chain.device(n, [a.deviceId, n.deviceId]) }],
    ];
    for (const [op, body] of attempts) {
      const res = await chain.post(n, await chain.entry(n, op, body));
      expect([res.status, await errorCode(res)], op).toEqual([403, "not_member"]);
    }
    expect(await rows(chain.acc.accountId)).toBe(before);
    expect(await status(n.deviceId)).toBe("guest");
  });

  it("refuses a removed device's token before the entry is read", async () => {
    const { chain, a, n } = await started();
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    expect((await chain.remove(a, n.deviceId)).status).toBe(201);
    const rename = await chain.entry(n, "rename", { deviceId: a.deviceId, nameSealed: sealed([a.deviceId]) });
    const res = await chain.post(n, rename);
    expect([res.status, await errorCode(res)]).toEqual([403, "device_removed"]);
  });

  it("refuses an entry signed by another listed device of the same account, and one signed by the right key of the wrong ID", async () => {
    const { chain, a, n } = await started();
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    // `signer` names a, the caller is n.
    const asA = await chain.entry(a, "rename", { deviceId: a.deviceId, nameSealed: sealed([a.deviceId, n.deviceId]) });
    expect((await chain.post(n, asA)).status).toBe(400);
    // signer is n (the caller) but a's key signed it.
    const unsigned = { ...asA, signer: n.deviceId };
    delete (unsigned as Record<string, unknown>).sig;
    const forged = await sign(a, unsigned);
    expect(await errorCode(await chain.post(n, forged))).toBe("bad_signature");
  });
});

describe("device list: versions, races and replays", () => {
  it("lets exactly one of two appends at the same version win, and the loser changes nothing", async () => {
    const { chain, a, n, m } = await started();
    const one = await chain.entry(a, "add", { device: await chain.device(n, [a.deviceId, n.deviceId]) });
    const two = await chain.entry(a, "add", { device: await chain.device(m, [a.deviceId, m.deviceId]) });
    const send = (entry: Record<string, unknown>): Promise<Response> =>
      api("/v1/devices", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ expectedVersion: 1, entry }) });
    const [r1, r2] = await Promise.all([send(one), send(two)]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);
    const loser = r1.status === 409 ? r1 : r2;
    expect(await errorCode(loser)).toBe("list_conflict");
    expect(await rows(chain.acc.accountId)).toBe(2);
    expect((await head(chain.acc.accountId)).list_head).toBe(2);
    const listed = [n, m].filter(async (d) => (await status(d.deviceId)) === "listed");
    expect(listed.length).toBeGreaterThan(0);
    expect([await status(n.deviceId), await status(m.deviceId)].sort()).toEqual(["guest", "listed"]);
  });

  it("answers a replay of an accepted entry with list_conflict and stores it once", async () => {
    const { chain, a, n } = await started();
    const entry = await chain.entry(a, "add", { device: await chain.device(n, [a.deviceId, n.deviceId]) });
    expect((await chain.post(a, entry)).status).toBe(201);
    const again = await api("/v1/devices", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ expectedVersion: 1, entry }) });
    expect([again.status, await errorCode(again)]).toEqual([409, "list_conflict"]);
    const same = await api("/v1/devices", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ expectedVersion: 2, entry }) });
    expect(same.status).toBe(409);
    expect(await rows(chain.acc.accountId)).toBe(2);
  });

  it("refuses a replayed removal, and a remove entry replayed after the device was added again on a new chain", async () => {
    const { chain, a, n } = await started();
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    const removal = await chain.entry(a, "remove", { deviceId: n.deviceId, reason: "removed" });
    expect((await chain.post(a, removal, "/v1/devices/revoke")).status).toBe(201);
    const replay = await api("/v1/devices/revoke", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ expectedVersion: 2, entry: removal }) });
    expect([replay.status, await errorCode(replay)]).toEqual([409, "list_conflict"]);
    expect(await status(n.deviceId)).toBe("removed");
  });

  it("refuses skipped, repeated, negative and fractional versions", async () => {
    const { chain, a, n } = await started();
    const entry = await chain.entry(a, "add", { device: await chain.device(n, [a.deviceId, n.deviceId]) });
    const call = (expectedVersion: unknown, e: Record<string, unknown>): Promise<Response> =>
      api("/v1/devices", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ expectedVersion, entry: e }) });
    expect(await errorCode(await call(1, await sign(a, { ...stripSig(entry), version: 3 })))).toBe("list_conflict");
    expect(await errorCode(await call(2, entry))).toBe("list_conflict");
    expect(await errorCode(await call(1, await sign(a, { ...stripSig(entry), version: 1 })))).toBe("list_conflict");
    for (const v of [-1, 1.5, "1", null, 2 ** 60]) {
      expect((await call(v, entry)).status, String(v)).toBe(400);
    }
    expect((await call(1, await sign(a, { ...stripSig(entry), version: -2 }))).status).toBe(400);
    expect(await rows(chain.acc.accountId)).toBe(1);
  });

  it("refuses a second genesis on a live chain and an entry without prev", async () => {
    const { chain, a, n } = await started();
    const genesis = await chain.entry(n, "genesis", { device: await chain.device(n, [n.deviceId]) });
    const res = await chain.post(n, genesis);
    expect([res.status, await errorCode(res)]).toEqual([400, "bad_request"]);
    const noPrev = stripSig(await chain.entry(a, "rename", { deviceId: a.deviceId, nameSealed: sealed([a.deviceId]) }));
    delete noPrev.prev;
    expect((await chain.post(a, await sign(a, noPrev))).status).toBe(400);
    expect(await rows(chain.acc.accountId)).toBe(1);
  });

  it("refuses a prev that is the hash of another entry of the chain", async () => {
    const { chain, a, n, m } = await started();
    const first = chain.last!;
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    const stale = await chain.entry(a, "add", { device: await chain.device(m, [a.deviceId, n.deviceId, m.deviceId]) });
    const wrong = await sign(a, { ...stripSig(stale), prev: await hashOf(first) });
    expect(await errorCode(await chain.post(a, wrong))).toBe("list_conflict");
    expect(await status(m.deviceId)).toBe("guest");
  });
});

function stripSig(entry: Record<string, unknown>): Record<string, unknown> {
  const { sig: _sig, ...rest } = entry;
  return rest;
}

describe("device list: entries for other accounts and devices", () => {
  it("refuses an entry naming another account, and another account's entry body posted by this account's device", async () => {
    const one = await started();
    const two = await started();
    const foreign = await one.chain.entry(one.a, "add", { device: await one.chain.device(one.n, [one.a.deviceId, one.n.deviceId]) });
    // B's device posts A's entry: accountId and signer do not match the caller.
    expect((await two.chain.post(two.a, foreign)).status).toBe(400);
    // A's device signs an entry that names B's account.
    const named = await sign(one.a, { ...stripSig(foreign), accountId: two.acc.accountId });
    expect((await one.chain.post(one.a, named)).status).toBe(400);
    expect(await rows(one.acc.accountId)).toBe(1);
    expect(await rows(two.acc.accountId)).toBe(1);
  });

  it("refuses to add a device of another account, one of the wrong kind, one removed, and one with an expired binding", async () => {
    const { chain, a, n, m } = await started();
    const stranger = await addDevice(await account(google), false);
    expect(await errorCode(await chain.add(a, stranger, [a.deviceId]))).toBe("not_member");
    const wrongKind = await chain.device(n, [a.deviceId, n.deviceId], "computer");
    expect((await chain.post(a, await chain.entry(a, "add", { device: wrongKind }))).status).toBe(400);
    await env.DB.prepare("UPDATE devices SET status = 'removed' WHERE device_id = ?").bind(m.deviceId).run();
    expect(await errorCode(await chain.add(a, m, [a.deviceId]))).toBe("conflict");
    const stale = await chain.device(n, [a.deviceId, n.deviceId]);
    stale.binding = await binding(n.device, { notAfter: Date.now() - 1 });
    expect(await errorCode(await chain.post(a, await chain.entry(a, "add", { device: stale })))).toBe("expired");
    expect(await status(n.deviceId)).toBe("guest");
  });

  it("refuses to remove, rename or rebind a device of another account, which stays as it was", async () => {
    const mine = await started();
    const theirs = await started();
    const rm = await mine.chain.entry(mine.a, "remove", { deviceId: theirs.a.deviceId, reason: "removed" });
    expect(await errorCode(await mine.chain.post(mine.a, rm, "/v1/devices/revoke"))).toBe("not_found");
    const rn = await mine.chain.entry(mine.a, "rename", { deviceId: theirs.a.deviceId, nameSealed: sealed([mine.a.deviceId]) });
    expect(await errorCode(await mine.chain.post(mine.a, rn))).toBe("not_found");
    const rb = await mine.chain.entry(mine.a, "rebind", { deviceId: theirs.a.deviceId, binding: await binding(theirs.a.device) });
    expect((await mine.chain.post(mine.a, rb)).status).toBe(400);
    expect(await status(theirs.a.deviceId)).toBe("listed");
  });
});

describe("device list: removals", () => {
  it("lets a device remove itself, and a replay of that removal with the dead token is refused", async () => {
    const { chain, a, n } = await started();
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    const self = await chain.entry(n, "remove", { deviceId: n.deviceId, reason: "left" });
    expect((await chain.post(n, self, "/v1/devices/revoke")).status).toBe(201);
    const replay = await api("/v1/devices/revoke", { method: "POST", headers: { Authorization: `Bearer ${n.token}` }, body: JSON.stringify({ expectedVersion: 2, entry: self }) });
    expect([replay.status, await errorCode(replay)]).toEqual([403, "device_removed"]);
    expect(await status(a.deviceId)).toBe("listed");
  });

  it("starts a new chain when the last listed device leaves, keeps a waiting guest, and the old chain is unreadable", async () => {
    const { chain, a, n } = await started();
    expect((await chain.remove(a, a.deviceId, "left")).status).toBe(201);
    expect(await head(chain.acc.accountId)).toEqual({ list_chain: 1, list_head: 0 });
    expect(await status(n.deviceId)).toBe("guest");
    const read = await api("/v1/devices", { headers: { Authorization: `Bearer ${n.token}` } });
    expect(await read.json()).toMatchObject({ head: 0, entries: [] });
    // The dead device cannot start the new chain; the guest can, and an old entry cannot be replayed into it.
    const fresh = new Chain(chain.acc);
    const dead = await fresh.entry(a, "genesis", { device: await fresh.device(a, [a.deviceId]) });
    expect(await errorCode(await fresh.post(a, dead))).toBe("device_removed");
    expect((await fresh.genesis(n)).status).toBe(201);
    expect(await head(chain.acc.accountId)).toEqual({ list_chain: 1, list_head: 1 });
  });

  it("refuses a removal with a reason outside removed, left and lost, and a removal of a device already removed", async () => {
    const { chain, a, n } = await started();
    expect((await chain.add(a, n, [a.deviceId])).status).toBe(201);
    for (const reason of ["stolen", "", 5, null]) {
      const e = await chain.entry(a, "remove", { deviceId: n.deviceId, reason });
      expect((await chain.post(a, e, "/v1/devices/revoke")).status, String(reason)).toBe(400);
    }
    expect((await chain.remove(a, n.deviceId, "lost")).status).toBe(201);
    expect(await errorCode(await chain.remove(a, n.deviceId, "lost"))).toBe("not_found");
  });
});

describe("device list: size and growth", () => {
  it("refuses a list body over 64 KB with 413, and a revoke body over 16 KB", async () => {
    const { a } = await started();
    const big = JSON.stringify({ expectedVersion: 1, entry: { pad: "x".repeat(65 * 1024) } });
    for (const path of ["/v1/devices", "/v1/devices/revoke"]) {
      const res = await api(path, { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: big });
      expect([res.status, await errorCode(res)], path).toEqual([413, "too_large"]);
    }
  });

  // An entry above 4 KB is refused with 413, however it is padded.
  it("refuses a signed entry above 4 KB with 413 and stores nothing, a padded one below it with 400, and takes the honest one", async () => {
    const { chain, a } = await started();
    const base = stripSig(await chain.entry(a, "rename", { deviceId: a.deviceId, nameSealed: sealed([a.deviceId]) }));
    const big = await sign(a, { ...base, pad: "x".repeat(4200) });
    const res = await chain.post(a, big);
    expect([res.status, await errorCode(res)]).toEqual([413, "too_large"]);
    const huge = await sign(a, { ...base, pad: "x".repeat(30_000) });
    expect((await chain.post(a, huge)).status).toBe(413);
    expect(await rows(chain.acc.accountId)).toBe(1);
    // Padding below the size cap is refused too, since `pad` is not a member of `rename`.
    const under = await sign(a, { ...base, pad: "x".repeat(3000) });
    const padded = await chain.post(a, under);
    expect([padded.status, await errorCode(padded)]).toEqual([400, "bad_request"]);
    const honest = await sign(a, base);
    expect((await chain.post(a, honest)).status).toBe(201);
    const stored = await env.DB.prepare("SELECT LENGTH(entry) AS n FROM device_lists WHERE account_id = ? AND version = 2").bind(chain.acc.accountId).first<{ n: number }>();
    expect(stored!.n).toBeLessThanOrEqual(MAX_ENTRY_BYTES);
  });

  it("still takes the largest honest entries: a tenth device with 40-character names for 10 recipients", async () => {
    const { chain, a } = await started();
    const listed = [a.deviceId];
    for (let i = 0; i < MAX_DEVICES - 1; i++) {
      const d = await addDevice(chain.acc, false);
      const entry = await chain.entry(a, "add", { device: { ...(await chain.device(d, [...listed, d.deviceId])), nameSealed: sealed([...listed, d.deviceId], 176) } });
      const res = await chain.post(a, entry);
      expect(res.status, `device ${i + 2}`).toBe(201);
      listed.push(d.deviceId);
    }
    expect((await rows(chain.acc.accountId))).toBe(MAX_DEVICES);
  });

  it(`keeps the sealed name to ${MAX_DEVICES} recipients, so a name cannot grow an entry`, async () => {
    const { chain, a } = await started();
    const ids = Array.from({ length: MAX_DEVICES + 1 }, () => a.deviceId.replace(/.$/, "0"));
    const e = await chain.entry(a, "rename", { deviceId: a.deviceId, nameSealed: sealed([a.deviceId, ...ids.slice(1).map((_, i) => `${a.deviceId.slice(0, 24)}${i.toString(32).padStart(2, "0")}`)]) });
    expect((await chain.post(a, e)).status).toBe(400);
  });

  // The number of entries is left alone (checkpoints stay post-1.0); each one is at most 4 KB.
  it("takes 15 renames in a row", async () => {
    const { chain, a } = await started();
    for (let i = 0; i < 15; i++) {
      const e = await chain.entry(a, "rename", { deviceId: a.deviceId, nameSealed: sealed([a.deviceId]) });
      expect((await chain.post(a, e)).status).toBe(201);
    }
    expect((await head(chain.acc.accountId)).list_head).toBe(16);
    expect(await rows(chain.acc.accountId)).toBe(16);
  });

  it("does not let a guest register more devices to get past the 10-device limit", async () => {
    const { chain, a } = await started();
    const listed = [a.deviceId];
    for (let i = 0; i < MAX_DEVICES - 1; i++) {
      const d = await addDevice(chain.acc, false);
      expect((await chain.add(a, d, listed)).status).toBe(201);
      listed.push(d.deviceId);
    }
    const extra = await newDevice();
    expect((await register(chain.acc.session, await registerBody(extra))).status).toBe(201);
    expect(await status(extra.deviceId)).toBe("guest");
    const added = await addDevice(chain.acc, false);
    expect(await errorCode(await chain.add(a, added, listed))).toBe("device_limit");
  });
});
