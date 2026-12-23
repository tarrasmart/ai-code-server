// The 3-phone rule of holds on the server, not only in `GET /v1/entitlement`'s
// statement; a phone outside the places gets a Free device token, so no Link, TURN, pairing room, share or device-list
// add; computers and connectors never count. A phone's first token use joins the end of the queue.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { phoneHolders } from "../src/devices/phones";
import { clearStatementCache } from "../src/purchases/statement";
import { deviceToken, newDevice, register, registerBody, signIn } from "./accounts";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { account, addDevice, errorCode, type TestAccount } from "./link";
import { Chain } from "./chain";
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

function claimOf(token: string): string {
  return (JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { plan: string }).plan;
}

async function usedPhone(acc: TestAccount): Promise<{ deviceId: string; token: string }> {
  const p = await addDevice(acc, false);
  await entitlement(p.token);
  return { deviceId: p.deviceId, token: p.token };
}

/** A fresh device token for a device already registered (`POST /v1/device/token` again). */
async function retoken(acc: TestAccount, deviceId: string, device: Awaited<ReturnType<typeof newDevice>>): Promise<string> {
  expect(deviceId).toBe(device.deviceId);
  const t = await deviceToken(device);
  expect(t.status).toBe(200);
  return t.body.deviceToken as string;
}

describe("3 phones on the server", () => {
  it("signs a Free device token for a 4th phone, which TURN refuses, while the 3 holders keep Pro", async () => {
    const acc = await account(google, "pro");
    const holders = [await usedPhone(acc), await usedPhone(acc), await usedPhone(acc)];
    for (const h of holders) {
      expect(claimOf(h.token)).toBe("pro");
    }
    const device = await newDevice();
    expect((await register(acc.session, await registerBody(device))).status).toBe(201);
    const token = (await deviceToken(device)).body as { deviceToken: string; plan: string };
    expect(token.plan).toBe("free");
    expect(claimOf(token.deviceToken)).toBe("free");
    const turn = await api("/v1/turn", { method: "POST", headers: { Authorization: `Bearer ${token.deviceToken}` } });
    expect([turn.status, await errorCode(turn)]).toEqual([403, "plan_required"]);
    const holderTurn = await api("/v1/turn", { method: "POST", headers: { Authorization: `Bearer ${holders[0]!.token}` } });
    expect(await errorCode(holderTurn)).toBe("not_found");

    // A holder freed its place (`DELETE /v1/account/phones/:deviceId`): the 4th phone's next token is Pro.
    const res = await api(`/v1/account/phones/${holders[0]!.deviceId}`, { method: "DELETE", headers: { Authorization: `Bearer ${acc.session}` } });
    expect(res.status).toBe(204);
    expect(claimOf(await retoken(acc, device.deviceId, device))).toBe("pro");
  });

  it("refuses Link's genesis signed by a phone outside the places", async () => {
    const acc = await account(google, "pro");
    for (let i = 0; i < 3; i++) {
      await usedPhone(acc);
    }
    const fourth = await addDevice(acc, false);
    expect(claimOf(fourth.token)).toBe("free");
    expect(await errorCode(await new Chain(acc).genesis(fourth))).toBe("plan_required");
  });

  it("never counts computers and connectors: a connector beside 3 phones gets a Pro token", async () => {
    const sub = `f1-conn-${crypto.randomUUID()}`;
    const first = await signIn(google, sub);
    const connectorSession = (await signIn(google, sub, true)).session;
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO purchases (token_hash, token_sealed, product_id, base_plan, offer, plan, source, play_state, period_end, checked_at, next_check_at, account_id, state_since, created_at) " +
        "VALUES (?, x'00', 'code_pro', 'monthly', NULL, 'pro', 'subscription', 'active', ?, ?, ?, ?, ?, ?)",
    )
      .bind(`hash-${first.accountId}`, now + 86_400_000, now, now, first.accountId, now, now)
      .run();
    const acc: TestAccount = { accountId: first.accountId, session: first.session };
    for (let i = 0; i < 3; i++) {
      await usedPhone(acc);
    }
    const computer = await newDevice();
    expect((await register(connectorSession, await registerBody(computer, "connector"))).status).toBe(201);
    expect(claimOf((await deviceToken(computer)).body.deviceToken as string)).toBe("pro");
  });

  it("gives a Free account's phones a Free token whatever their place", async () => {
    const acc = await account(google, "free");
    const p = await addDevice(acc, false);
    expect(claimOf(p.token)).toBe("free");
  });
});

describe("phone queue", () => {
  it("puts a phone that registered early but asked for its token late at the end of the queue", async () => {
    const acc = await account(google, "pro");
    // D registers first and is shelved before asking for a token.
    const d = await newDevice();
    expect((await register(acc.session, await registerBody(d))).status).toBe(201);
    const others = [await usedPhone(acc), await usedPhone(acc), await usedPhone(acc)];
    expect(await phoneHolders(env.DB, acc.accountId, Date.now())).toEqual(others.map((o) => o.deviceId));
    // D's first token: it joins the end and does not take C's place.
    const token = (await deviceToken(d)).body as { deviceToken: string; plan: string };
    expect(token.plan).toBe("free");
    expect(await entitlement(token.deviceToken)).toMatchObject({ plan: "free", reason: "phone_limit" });
    expect(await phoneHolders(env.DB, acc.accountId, Date.now())).toEqual(others.map((o) => o.deviceId));
    expect((await entitlement(others[2]!.token)).plan).toBe("pro");
  });

  // A Pro token reserves the place at once, so a phone shelved after its token keeps it.
  it("keeps the place of a phone that got its Pro token and was shelved before using it", async () => {
    const acc = await account(google, "pro");
    const d = await addDevice(acc, false);
    expect(claimOf(d.token)).toBe("pro");
    const others = [await usedPhone(acc), await usedPhone(acc), await usedPhone(acc)];
    expect(claimOf(others[2]!.token)).toBe("free");
    expect(await phoneHolders(env.DB, acc.accountId, Date.now())).toEqual([d.deviceId, others[0]!.deviceId, others[1]!.deviceId]);
    expect((await entitlement(d.token)).plan).toBe("pro");
  });
});
