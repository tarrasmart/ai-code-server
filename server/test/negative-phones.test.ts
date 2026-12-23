// Scenario 1: the 3 Pro phone places under retries, guests that never used a token, and devices that must not
// count (`POST /v1/devices/register`, `GET /v1/account/phones` and `DELETE /v1/account/phones/:deviceId`; a 4th phone gets `phone_limit`).
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { GUEST_IDLE_MS, PHONE_LIMIT, phoneHolders } from "../src/devices/phones";
import { clearStatementCache } from "../src/purchases/statement";
import { deviceToken, newDevice, register, registerBody, signIn } from "./accounts";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { account, addDevice, errorCode, type TestAccount, type TestLinkDevice } from "./link";
import { openStatement } from "./play";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  clearStatementCache();
  serveGoogle(google);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function entitlement(token: string): Promise<Record<string, unknown>> {
  const res = await api("/v1/entitlement", { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return openStatement((await res.json()) as { statement: string; sig: string; kid: string });
}

/** Fixes a device's place in the queue, so devices made in the same millisecond still have a known order. */
async function addedAt(deviceId: string, at: number): Promise<void> {
  await env.DB.prepare("UPDATE devices SET added_at = ?, last_used_at = ? WHERE device_id = ?").bind(at, at, deviceId).run();
}

/** `n` guest phones with a device token, oldest first, added one after the other (one pairing attempt each). */
async function guests(acc: TestAccount, n: number): Promise<TestLinkDevice[]> {
  const out: TestLinkDevice[] = [];
  const base = Date.now() - 100_000;
  for (let i = 0; i < n; i++) {
    const p = await addDevice(acc, false);
    await addedAt(p.deviceId, base + i);
    out.push(p);
  }
  return out;
}

/** `n` phones with a token, `listed[i]` marking the listed ones, oldest first. */
async function queue(acc: TestAccount, listed: boolean[]): Promise<TestLinkDevice[]> {
  const out: TestLinkDevice[] = [];
  const base = Date.now() - 100_000;
  for (const [i, l] of listed.entries()) {
    const p = await addDevice(acc, l);
    await addedAt(p.deviceId, base + i);
    out.push(p);
  }
  return out;
}

/** A device row registered through `POST /v1/devices/register` only: it never asked for a token. */
async function registerOnly(session: string, overrides: Record<string, unknown> = {}, client: "app" | "connector" = "app"): Promise<string> {
  const device = await newDevice();
  const res = await register(session, { ...(await registerBody(device, client)), ...overrides });
  expect(res.status).toBe(201);
  return device.deviceId;
}

async function holders(acc: TestAccount): Promise<string[]> {
  return phoneHolders(env.DB, acc.accountId, Date.now());
}

describe("phone places under retries", () => {
  it("answers Pro to the 3 oldest of 6 guest phones and Free with phone_limit to the 4th, 5th and 6th", async () => {
    const acc = await account(google, "pro");
    const phones = await guests(acc, 6);
    const answers = [];
    for (const p of phones) {
      const s = await entitlement(p.token);
      answers.push([s.plan, s.reason]);
    }
    expect(answers).toEqual([
      ["pro", undefined],
      ["pro", undefined],
      ["pro", undefined],
      ["free", "phone_limit"],
      ["free", "phone_limit"],
      ["free", "phone_limit"],
    ]);
    expect(await holders(acc)).toEqual(phones.slice(0, PHONE_LIMIT).map((p) => p.deviceId));
  });

  it("holds one place for one device however often it registers again, once its token was used", async () => {
    const acc = await account(google, "pro");
    const device = await newDevice();
    const body = await registerBody(device);
    for (let i = 0; i < 6; i++) {
      expect((await register(acc.session, body)).status).toBe(201);
    }
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE account_id = ?").bind(acc.accountId).first<{ n: number }>();
    expect(rows?.n).toBe(1);
    expect(await holders(acc)).toEqual([]);
    const token = (await deviceToken(device)).body.deviceToken as string;
    expect((await entitlement(token)).plan).toBe("pro");
    expect(await holders(acc)).toEqual([device.deviceId]);
  });

  it("lets the real phone keep its place when the retry guests are removed with DELETE /v1/account/phones/:deviceId", async () => {
    const acc = await account(google, "pro");
    const [a, b, c, d] = await guests(acc, 4);
    expect((await entitlement(d!.token)).reason).toBe("phone_limit");
    for (const p of [a!, b!, c!]) {
      const res = await api(`/v1/account/phones/${p.deviceId}`, { method: "DELETE", headers: { Authorization: `Bearer ${acc.session}` } });
      expect(res.status).toBe(204);
    }
    expect(await entitlement(d!.token)).toMatchObject({ plan: "pro" });
    expect(await holders(acc)).toEqual([d!.deviceId]);
  });

  // A phone that registered and never used a device token holds no place.
  it("gives guests that registered and never used a token no place, so the real phone keeps Pro", async () => {
    const acc = await account(google, "pro");
    const silent: string[] = [];
    for (let i = 0; i < 6; i++) {
      silent.push(await registerOnly(acc.session));
    }
    const real = await addDevice(acc, false);
    expect(await entitlement(real.token)).toMatchObject({ plan: "pro" });
    expect(await holders(acc)).toEqual([real.deviceId]);
    const row = await env.DB.prepare("SELECT last_used_at FROM devices WHERE device_id = ?").bind(silent[0]!).first<{ last_used_at: number | null }>();
    expect(row?.last_used_at).toBeNull();
  });

  it("gives a silent guest its place at its first token use, behind the phones that used theirs earlier", async () => {
    const acc = await account(google, "pro");
    const early = await queue(acc, [false, false, false]);
    for (const p of early) {
      expect((await entitlement(p.token)).plan).toBe("pro");
    }
    const late = await addDevice(acc, false);
    expect(await entitlement(late.token)).toMatchObject({ plan: "free", reason: "phone_limit" });
    expect(await holders(acc)).toEqual(early.map((p) => p.deviceId));
  });

  it("frees the places of silent guests after 30 days without a token", async () => {
    const acc = await account(google, "pro");
    const base = Date.now() - 100_000;
    const silent: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = await registerOnly(acc.session);
      await env.DB.prepare("UPDATE devices SET added_at = ?, last_used_at = ? WHERE device_id = ?").bind(base + i, base + i - GUEST_IDLE_MS, id).run();
      silent.push(id);
    }
    const real = await addDevice(acc, false);
    expect(await entitlement(real.token)).toMatchObject({ plan: "pro" });
    expect(await holders(acc)).toEqual([real.deviceId]);
  });
});

describe("what never counts towards the 3 places", () => {
  it("ignores removed phones, computers and other accounts' phones", async () => {
    const pro = await account(google, "pro");
    const removed = await addDevice(pro, false);
    await env.DB.prepare("UPDATE devices SET status = 'removed', removed_at = ? WHERE device_id = ?").bind(Date.now(), removed.deviceId).run();
    const computer = await registerOnly(pro.session, {}, "app");
    await env.DB.prepare("UPDATE devices SET kind = 'computer', added_at = ? WHERE device_id = ?").bind(Date.now() - 200_000, computer).run();
    const foreign = await guests(await account(google, "pro"), 3);
    expect(foreign).toHaveLength(3);
    const phones = await guests(pro, 3);
    expect(await holders(pro)).toEqual(phones.map((p) => p.deviceId));
    for (const p of phones) {
      expect((await entitlement(p.token)).plan).toBe("pro");
    }
  });

  it("lets a connector register only as a computer and an app only as a phone or tablet", async () => {
    const sub = `phones-conn-${crypto.randomUUID()}`;
    const first = await signIn(google, sub);
    const connectorSession = (await signIn(google, sub, true)).session;
    for (const kind of ["phone", "tablet"]) {
      const res = await register(connectorSession, { ...(await registerBody(await newDevice(), "connector")), kind });
      expect([res.status, await errorCode(res)], `connector as ${kind}`).toEqual([400, "bad_request"]);
    }
    const asComputer = await register(first.session, { ...(await registerBody(await newDevice())), kind: "computer" });
    expect([asComputer.status, await errorCode(asComputer)]).toEqual([400, "bad_request"]);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE account_id = ?").bind(first.accountId).first<{ n: number }>();
    expect(rows?.n).toBe(0);
    // A connector computer registers, and never takes a place from the 3 phones.
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO purchases (token_hash, token_sealed, product_id, base_plan, offer, plan, source, play_state, period_end, checked_at, next_check_at, account_id, state_since, created_at) " +
        "VALUES (?, x'00', 'code_pro', 'monthly', NULL, 'pro', 'subscription', 'active', ?, ?, ?, ?, ?, ?)",
    )
      .bind(`hash-${first.accountId}`, now + 86_400_000, now, now, first.accountId, now, now)
      .run();
    const acc: TestAccount = { accountId: first.accountId, session: first.session };
    const real = await guests(acc, 3);
    const computer = await newDevice();
    expect((await register(connectorSession, await registerBody(computer, "connector"))).status).toBe(201);
    const token = (await deviceToken(computer)).body.deviceToken as string;
    // Its device token carries the account's plan (Link); `GET /v1/entitlement` signs statements for the app only.
    const res = await api("/v1/entitlement", { headers: { Authorization: `Bearer ${token}` } });
    expect([res.status, await errorCode(res)]).toEqual([403, "not_member"]);
    expect(await holders(acc)).toEqual(real.map((p) => p.deviceId));
  });

  it("keeps the kind of the first registration when a repeat names another kind", async () => {
    const acc = await account(google, "free");
    const device = await newDevice();
    expect((await register(acc.session, await registerBody(device))).status).toBe(201);
    const again = await register(acc.session, { ...(await registerBody(device)), kind: "tablet" });
    expect(again.status).toBe(201);
    const row = await env.DB.prepare("SELECT kind FROM devices WHERE device_id = ?").bind(device.deviceId).first<{ kind: string }>();
    expect(row?.kind).toBe("phone");
  });

  // A listed phone that is gone (reinstalled, lost) frees its place by itself.
  it("frees the place of a listed phone whose token went unused for 30 days, and puts it at the back when it returns", async () => {
    const acc = await account(google, "pro");
    const phones = await queue(acc, [true, true, true, false]);
    expect((await entitlement(phones[3]!.token)).reason).toBe("phone_limit");
    const idle = Date.now() - GUEST_IDLE_MS - 60_000;
    await env.DB.prepare("UPDATE devices SET last_used_at = ? WHERE device_id = ?").bind(idle, phones[0]!.deviceId).run();
    expect(await entitlement(phones[3]!.token)).toMatchObject({ plan: "pro" });
    expect(await holders(acc)).toEqual([phones[1]!.deviceId, phones[2]!.deviceId, phones[3]!.deviceId]);
    expect(await entitlement(phones[0]!.token)).toMatchObject({ plan: "free", reason: "phone_limit" });
    expect((await entitlement(phones[3]!.token)).plan).toBe("pro");
  });

  it("counts a tablet like a phone", async () => {
    const acc = await account(google, "pro");
    const base = Date.now() - 100_000;
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const device = await newDevice();
      expect((await register(acc.session, { ...(await registerBody(device)), kind: "tablet" })).status).toBe(201);
      await addedAt(device.deviceId, base + i);
      ids.push(device.deviceId);
    }
    expect(await holders(acc)).toEqual(ids.slice(0, 3));
  });

  it("orders phones added in the same millisecond by device ID, so the answer never flips between calls", async () => {
    const acc = await account(google, "pro");
    const four = await guests(acc, 4);
    const at = Date.now() - 50_000;
    for (const p of four) {
      await addedAt(p.deviceId, at);
    }
    const expected = four.map((p) => p.deviceId).sort().slice(0, 3);
    expect(await holders(acc)).toEqual(expected);
    expect(await holders(acc)).toEqual(expected);
  });

  it("answers Free without a reason, never phone_limit, to every phone of a Free account", async () => {
    const acc = await account(google, "free");
    for (const p of await guests(acc, 5)) {
      const s = await entitlement(p.token);
      expect(s.plan).toBe("free");
      expect(s).not.toHaveProperty("reason");
    }
  });

  it("refuses a removed guest at register and at token, and gives it no place back", async () => {
    const acc = await account(google, "pro");
    const [a] = await guests(acc, 1);
    const del = await api(`/v1/account/phones/${a!.deviceId}`, { method: "DELETE", headers: { Authorization: `Bearer ${acc.session}` } });
    expect(del.status).toBe(204);
    const again = await register(acc.session, { ...(await registerBody(a!.device)) });
    expect([again.status, await errorCode(again)]).toEqual([403, "device_removed"]);
    expect((await deviceToken(a!.device)).status).toBe(403);
    expect(await holders(acc)).toEqual([]);
  });
});
