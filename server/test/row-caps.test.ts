// One account can no longer grow its device rows, its device-list chain or the
// milestone table without bound, so no account spends the shared D1 allowances for every user.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { EXPORT_ROWS } from "../src/account/export";
import { MAX_CHAIN_ENTRIES } from "../src/devices/list";
import { pruneRemovedDevices } from "../src/devices/phones";
import { MAX_TOMBSTONES, REMOVED_PRUNE_MS } from "../src/devices/tombstone";
import { MAX_ACCOUNT_ROWS } from "../src/devices/route";
import { ACCOUNT_READ_MIN, SCOPES } from "../src/limits/limits";
import { binding, deviceToken, newDevice, register, registerBody, signIn, spend, testId } from "./accounts";
import { Chain, hashOf, sealed, sign } from "./chain";
import { api } from "./client";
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

afterEach(() => {
  vi.restoreAllMocks();
});

/** Writes `n` device rows of `status` straight into D1, as earlier registrations and removals would have left them. */
async function rows(accountId: string, n: number, status: "removed" | "guest", removedAt = Date.now()): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = testId();
    ids.push(id);
    await env.DB.prepare(
      "INSERT INTO devices (device_id, account_id, kind, client, status, identity_key, noise_key, noise_key_sig, noise_not_after, " +
        "proto_major, proto_minor, added_at, last_used_at, removed_at) VALUES (?, ?, 'computer', 'connector', ?, randomblob(32), " +
        "randomblob(32), randomblob(64), 0, 1, 0, ?, NULL, ?)",
    )
      .bind(id, accountId, status, removedAt - 1000, status === "removed" ? removedAt : null)
      .run();
  }
  return ids;
}

async function count(accountId: string): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE account_id = ?").bind(accountId).first<{ n: number }>())?.n ?? 0;
}

describe("device rows of any status are capped", () => {
  it(`refuses a new device with 429 device_rows once the account holds ${MAX_ACCOUNT_ROWS} rows, removed ones included`, async () => {
    const sub = `sv1-${crypto.randomUUID()}`;
    const app = await signIn(google, sub);
    const connector = await signIn(google, sub, true);
    await rows(app.accountId, MAX_ACCOUNT_ROWS - 5, "removed");
    const guests = await rows(app.accountId, 5, "guest");
    // Removed rows count toward the cap, so this computer evicts no guest and inserts no row.
    const res = await register(connector.session, await registerBody(await newDevice(), "connector"));
    expect([res.status, await errorCode(res)]).toEqual([429, "device_rows"]);
    expect(await count(app.accountId)).toBe(MAX_ACCOUNT_ROWS);
    for (const id of guests) {
      const row = await env.DB.prepare("SELECT status FROM devices WHERE device_id = ?").bind(id).first<{ status: string }>();
      expect(row?.status).toBe("guest");
    }
    const phone = await register(app.session, await registerBody(await newDevice()));
    expect([phone.status, await errorCode(phone)]).toEqual([429, "device_rows"]);
  });

  it(`allows ${SCOPES.register.limit} new devices a UTC day per account, then 429 rate_limited`, async () => {
    const sub = `sv1b-${crypto.randomUUID()}`;
    await signIn(google, sub);
    const connector = await signIn(google, sub, true);
    await spend("register", connector.accountId, SCOPES.register.limit - 1);
    expect((await register(connector.session, await registerBody(await newDevice(), "connector"))).status).toBe(201);
    const res = await register(connector.session, await registerBody(await newDevice(), "connector"));
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
  });

  it("lets a repeat registration of a known device through without spending the bucket (negative)", async () => {
    const sub = `sv1c-${crypto.randomUUID()}`;
    await signIn(google, sub);
    const connector = await signIn(google, sub, true);
    const d = await newDevice();
    expect((await register(connector.session, await registerBody(d, "connector"))).status).toBe(201);
    await spend("register", connector.accountId, SCOPES.register.limit - 1);
    expect((await register(connector.session, await registerBody(d, "connector"))).status).toBe(201);
  });

  it(`keeps the newest ${MAX_TOMBSTONES} removed rows past 30 days as tombstones, deletes older ones, never one that holds a share`, async () => {
    const acc = await signIn(google, `sv1d-${crypto.randomUUID()}`);
    const now = Date.now();
    const [oldest] = await rows(acc.accountId, 1, "removed", now - REMOVED_PRUNE_MS - 10 * 3_600_000);
    const [sharer] = await rows(acc.accountId, 1, "removed", now - REMOVED_PRUNE_MS - 20 * 3_600_000);
    const tombstones = await rows(acc.accountId, MAX_TOMBSTONES - 1, "removed", now - REMOVED_PRUNE_MS - 60_000);
    const [recent] = await rows(acc.accountId, 1, "removed", now - REMOVED_PRUNE_MS + 60_000);
    const [guest] = await rows(acc.accountId, 1, "guest", now - REMOVED_PRUNE_MS - 60_000);
    await env.DB.prepare(
      "INSERT INTO shares (share_id, owner_account_id, owner_device_id, role, state, created_at, expires_at, extended) VALUES (?, ?, ?, 'view', 'open', ?, ?, 0)",
    )
      .bind(testId(), acc.accountId, sharer, now, now + 3_600_000)
      .run();
    // Another account's tombstones never push this account's out.
    const other = await signIn(google, `sv1d2-${crypto.randomUUID()}`);
    await rows(other.accountId, 3, "removed", now - REMOVED_PRUNE_MS - 60_000);
    await pruneRemovedDevices(env, now);
    const left = await env.DB.prepare("SELECT device_id FROM devices WHERE account_id = ?").bind(acc.accountId).all<{ device_id: string }>();
    // The 50 newest past 30 days are the 49 tombstones and the oldest; the sharer is older still but holds a share.
    expect(left.results.map((r) => r.device_id).sort()).toEqual([...tombstones, oldest, sharer, recent, guest].sort());
    const [extra] = await rows(acc.accountId, 1, "removed", now - REMOVED_PRUNE_MS - 30_000);
    await pruneRemovedDevices(env, now);
    const after = (await env.DB.prepare("SELECT device_id FROM devices WHERE account_id = ?").bind(acc.accountId).all<{ device_id: string }>()).results.map((r) => r.device_id);
    expect(after).toContain(extra);
    expect(after).not.toContain(oldest);
    expect(after).toContain(sharer);
    expect(await count(other.accountId)).toBe(3);
  });

  it("answers device_removed on POST /v1/device/token and POST /v1/devices/register for a computer removed more than 30 days ago, so its connector pairs again with new keys", async () => {
    const sub = `sv1t-${crypto.randomUUID()}`;
    await signIn(google, sub);
    const connector = await signIn(google, sub, true);
    const d = await newDevice();
    const body = await registerBody(d, "connector");
    expect((await register(connector.session, body)).status).toBe(201);
    const now = Date.now();
    await env.DB.prepare("UPDATE devices SET status = 'removed', removed_at = ? WHERE device_id = ?").bind(now - REMOVED_PRUNE_MS - 60_000, d.deviceId).run();
    await pruneRemovedDevices(env, now);
    // tarra-link `internal/app/pair.go`: `POST /v1/device/token` `device_removed` makes new keys and pairs; without the
    // tombstone the row is gone, `POST /v1/device/token` says `unauthenticated` and the connector registers the refused old ID again.
    const token = await deviceToken(d);
    expect([token.status, (token.body.error as { code: string } | undefined)?.code]).toEqual([403, "device_removed"]);
    const again = await register(connector.session, body);
    expect([again.status, await errorCode(again)]).toEqual([403, "device_removed"]);
  });

  it(`counts no tombstone among the ${MAX_ACCOUNT_ROWS} rows of POST /v1/devices/register`, async () => {
    const sub = `sv1u-${crypto.randomUUID()}`;
    const app = await signIn(google, sub);
    const now = Date.now();
    await rows(app.accountId, MAX_TOMBSTONES, "removed", now - REMOVED_PRUNE_MS - 60_000);
    await rows(app.accountId, MAX_ACCOUNT_ROWS - 1, "removed", now);
    expect((await register(app.session, await registerBody(await newDevice()))).status).toBe(201);
    const res = await register(app.session, await registerBody(await newDevice()));
    expect([res.status, await errorCode(res)]).toEqual([429, "device_rows"]);
  });

  it(`reads at most ${EXPORT_ROWS} device rows into one export`, async () => {
    const acc = await signIn(google, `sv1e-${crypto.randomUUID()}`);
    await rows(acc.accountId, EXPORT_ROWS + 10, "removed");
    const res = await api("/v1/account/export", { headers: { Authorization: `Bearer ${acc.session}` } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { devices: unknown[] }).devices).toHaveLength(EXPORT_ROWS);
  });
});

/** A Pro account whose phone turned Link on. */
async function linked(): Promise<{ acc: TestAccount; chain: Chain; a: TestLinkDevice }> {
  const acc = await account(google);
  const a = await addDevice(acc, false);
  const chain = new Chain(acc);
  expect((await chain.genesis(a)).status).toBe(201);
  return { acc, chain, a };
}

describe("device-list entries have a known shape and a chain has a length cap", () => {
  it("refuses an entry padded with a member its op does not have (400 bad_request)", async () => {
    const { chain, a } = await linked();
    const padded = await chain.entry(a, "rename", { deviceId: a.deviceId, nameSealed: sealed([a.deviceId]), pad: "x".repeat(3000) });
    const res = await chain.post(a, padded);
    expect([res.status, await errorCode(res)]).toEqual([400, "bad_request"]);
    const plain = await chain.entry(a, "rename", { deviceId: a.deviceId, nameSealed: sealed([a.deviceId]) });
    expect((await chain.post(a, plain)).status).toBe(201);
  });

  it("refuses a binding with a member outside (400 bad_request)", async () => {
    const { chain, a } = await linked();
    const b = await binding(a.device, { pad: "y".repeat(2000) });
    const res = await chain.post(a, await chain.entry(a, "rebind", { deviceId: a.deviceId, binding: b }));
    expect([res.status, await errorCode(res)]).toEqual([400, "bad_request"]);
  });

  it(`refuses an append past ${MAX_CHAIN_ENTRIES} entries with 413 too_large (final), but a removal still goes through`, async () => {
    const { acc, chain, a } = await linked();
    const b = await addDevice(acc, false);
    expect((await chain.add(a, b, [a.deviceId])).status).toBe(201);
    // The chain's head moved to the cap, as 998 more renames would have left it.
    const filler = await sign(a, {
      v: 1,
      accountId: acc.accountId,
      version: MAX_CHAIN_ENTRIES,
      op: "rename",
      createdAt: Date.now(),
      signer: a.deviceId,
      deviceId: a.deviceId,
      nameSealed: sealed([a.deviceId, b.deviceId]),
      prev: await hashOf(chain.last as Record<string, unknown>),
    });
    const text = new TextEncoder().encode(JSON.stringify(filler));
    const chainNo = (await env.DB.prepare("SELECT list_chain FROM accounts WHERE account_id = ?").bind(acc.accountId).first<{ list_chain: number }>())!.list_chain;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO device_lists (account_id, chain, version, op, signer, entry, entry_hash, created_at) VALUES (?, ?, ?, 'rename', ?, ?, ?, ?)").bind(
        acc.accountId,
        chainNo,
        MAX_CHAIN_ENTRIES,
        a.deviceId,
        text,
        Buffer.from(await hashOf(filler), "base64url"),
        Date.now(),
      ),
      env.DB.prepare("UPDATE accounts SET list_head = ? WHERE account_id = ?").bind(MAX_CHAIN_ENTRIES, acc.accountId),
    ]);
    chain.head = MAX_CHAIN_ENTRIES;
    chain.last = filler;
    const rename = await chain.post(a, await chain.entry(a, "rename", { deviceId: a.deviceId, nameSealed: sealed([a.deviceId, b.deviceId]) }));
    expect([rename.status, await errorCode(rename)]).toEqual([413, "too_large"]);
    const removal = await chain.remove(a, b.deviceId);
    expect(removal.status).toBe(201);
    const list = await api("/v1/devices?from=0", { headers: { Authorization: `Bearer ${a.token}` } });
    const body = (await list.json()) as { head: number; entries: { version: number }[] };
    expect(body.head).toBe(MAX_CHAIN_ENTRIES + 1);
    expect(body.entries.at(-1)?.version).toBe(MAX_CHAIN_ENTRIES + 1);
  });
});

/** Spends `cost` of an account's stored bucket at once, as earlier calls would have. */
async function spendCost(scope: keyof typeof SCOPES, subject: string, cost: number): Promise<void> {
  const rule = SCOPES[scope];
  const hit = await env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`${scope}:${subject}`)).hit(scope, rule.limit, rule.windowMs, rule.persist, cost);
  expect(hit.ok).toBe(true);
}

describe("per-account day budgets on D1 reads and writes", () => {
  it(`meters GET /v1/devices by the entries a read can return, ${SCOPES.accountReads.limit} a UTC day; a read at the head costs nothing`, async () => {
    const { acc, a } = await linked();
    const read = (from: number): Promise<Response> => api(`/v1/devices?from=${from}`, { headers: { Authorization: `Bearer ${a.token}` } });
    // Every metered read spends at least ACCOUNT_READ_MIN, so the last one fits only with that much left.
    await spendCost("accountReads", acc.accountId, SCOPES.accountReads.limit - ACCOUNT_READ_MIN);
    expect((await read(0)).status).toBe(200);
    const res = await read(0);
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    // A device that holds the head asks for nothing new and is never refused.
    const atHead = await read(1);
    expect(atHead.status).toBe(200);
    expect(((await atHead.json()) as { entries: unknown[] }).entries).toEqual([]);
  });

  it(`allows ${SCOPES.export.limit} exports a UTC day per account, then 429 rate_limited`, async () => {
    const acc = await signIn(google, `c12e-${crypto.randomUUID()}`);
    const exp = (): Promise<Response> => api("/v1/account/export", { headers: { Authorization: `Bearer ${acc.session}` } });
    for (let i = 0; i < SCOPES.export.limit; i++) {
      expect((await exp()).status).toBe(200);
    }
    const res = await exp();
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
    expect(res.headers.get("Retry-After")).not.toBeNull();
  });

  it(`allows ${SCOPES.listAppends.limit} device-list appends a UTC day per account, any chain; a removal still goes through`, async () => {
    const { acc, chain, a } = await linked();
    const b = await addDevice(acc, false);
    expect((await chain.add(a, b, [a.deviceId])).status).toBe(201);
    await spend("listAppends", acc.accountId, SCOPES.listAppends.limit - 2);
    const rename = await chain.post(a, await chain.entry(a, "rename", { deviceId: a.deviceId, nameSealed: sealed([a.deviceId, b.deviceId]) }));
    expect([rename.status, await errorCode(rename)]).toEqual([429, "rate_limited"]);
    expect((await chain.remove(a, b.deviceId)).status).toBe(201);
  });
});

describe("POST /v1/milestones takes a plain version and a bounded number of rows a day", () => {
  function post(appVersion: string, ip = `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`): Promise<Response> {
    return api("/v1/milestones", {
      method: "POST",
      headers: { "CF-Connecting-IP": ip },
      body: JSON.stringify({ milestone: "workspace_ready", app_version: appVersion }),
    });
  }

  it("refuses a version with a suffix (400 bad_request) and takes 1.1.0", async () => {
    const res = await post("1.1.0-a8f3k2");
    expect([res.status, await errorCode(res)]).toEqual([400, "bad_request"]);
    expect((await post("1.1.0")).status).toBe(204);
  });

  it("refuses a made-up version outside 1.1.0 to 1.9.9, so the day always has room for every real pair", async () => {
    for (const v of ["9.9.9", "7.7.7", "1.10.0", "1.0.9", "2.0.0", "1.1.10"]) {
      const res = await post(v);
      expect([v, res.status]).toEqual([v, 400]);
    }
    expect((await post("1.9.9")).status).toBe(204);
    const { MILESTONE_DAY_ROWS, MILESTONES } = await import("../src/milestones/route");
    // Every (milestone, version) pair of the range fits the day's rows.
    expect(MILESTONE_DAY_ROWS).toBe(MILESTONES.length * 9 * 10);
  });

  it("adds no new version row once the day holds the cap, but still counts a known one", async () => {
    const day = new Date().toISOString().slice(0, 10);
    const known = "1.7.7";
    expect((await post(known)).status).toBe(204);
    const { MILESTONE_DAY_ROWS } = await import("../src/milestones/route");
    const have = (await env.DB.prepare("SELECT COUNT(*) AS n FROM milestones_daily WHERE day = ?").bind(day).first<{ n: number }>())?.n ?? 0;
    // Rows from before the range (the guard in the insert still holds the day's count).
    for (let i = have; i < MILESTONE_DAY_ROWS; i++) {
      await env.DB.prepare("INSERT INTO milestones_daily (day, milestone, app_version, count) VALUES (?, 'agent_session_within_24h', ?, 1)")
        .bind(day, `9.${i}.0`)
        .run();
    }
    expect((await post("1.8.8")).status).toBe(204);
    const fresh = await env.DB.prepare("SELECT 1 AS present FROM milestones_daily WHERE day = ? AND app_version = '1.8.8'").bind(day).first();
    expect(fresh).toBeNull();
    expect((await post(known)).status).toBe(204);
    const row = await env.DB.prepare("SELECT count FROM milestones_daily WHERE day = ? AND app_version = ? AND milestone = 'workspace_ready'")
      .bind(day, known)
      .first<{ count: number }>();
    expect(row?.count).toBe(2);
  });
});
