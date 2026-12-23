import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { PHONE_LIMIT } from "../src/devices/phones";
import { clearStatementCache } from "../src/purchases/statement";
import { signIn } from "./accounts";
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

type Phone = { deviceId: string; kind: string; status: string; addedAt: number; lastUsedAt: number; holdsPlace: boolean };

async function phones(session: string): Promise<{ limit: number; phones: Phone[] }> {
  const res = await api("/v1/account/phones", { headers: { Authorization: `Bearer ${session}` } });
  expect(res.status).toBe(200);
  return (await res.json()) as { limit: number; phones: Phone[] };
}

function remove(session: string, deviceId: string): Promise<Response> {
  return api(`/v1/account/phones/${deviceId}`, { method: "DELETE", headers: { Authorization: `Bearer ${session}` } });
}

async function plan(token: string): Promise<Record<string, unknown>> {
  const res = await api("/v1/entitlement", { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return openStatement((await res.json()) as { statement: string; sig: string; kid: string });
}

async function queue(acc: TestAccount, listed: boolean[]): Promise<TestLinkDevice[]> {
  const out = [];
  const base = Date.now() - 10_000;
  for (const [i, l] of listed.entries()) {
    const p = await addDevice(acc, l);
    await env.DB.prepare("UPDATE devices SET added_at = ?, last_used_at = ? WHERE device_id = ?").bind(base + i, base + i, p.deviceId).run();
    out.push(p);
  }
  return out;
}

describe("the account's phones (GET /v1/account/phones and DELETE /v1/account/phones/:deviceId)", () => {
  it("lists guest and listed phones oldest first, with the 3 that hold a place", async () => {
    const acc = await account(google, "pro");
    const list = await queue(acc, [false, true, false, false]);
    const answer = await phones(acc.session);
    expect(answer.limit).toBe(PHONE_LIMIT);
    expect(answer.phones.map((p) => [p.deviceId, p.status, p.holdsPlace])).toEqual([
      [list[0]!.deviceId, "guest", true],
      [list[1]!.deviceId, "listed", true],
      [list[2]!.deviceId, "guest", true],
      [list[3]!.deviceId, "guest", false],
    ]);
    expect(answer.phones.every((p) => p.kind === "phone" && p.lastUsedAt >= p.addedAt)).toBe(true);
  });

  it("removing a guest frees its place at once and refuses its token", async () => {
    const acc = await account(google, "pro");
    const list = await queue(acc, [false, false, false, false]);
    expect(await plan(list[3]!.token)).toMatchObject({ plan: "free", reason: "phone_limit" });
    const res = await remove(acc.session, list[0]!.deviceId);
    expect(res.status).toBe(204);
    const after = await plan(list[3]!.token);
    expect(after.plan).toBe("pro");
    expect(after).not.toHaveProperty("reason");
    const gone = await api("/v1/entitlement", { headers: { Authorization: `Bearer ${list[0]!.token}` } });
    expect([gone.status, await errorCode(gone)]).toEqual([403, "device_removed"]);
    expect((await phones(acc.session)).phones.map((p) => p.deviceId)).not.toContain(list[0]!.deviceId);
    // A second removal is done already, never "Not found".
    const again = await remove(acc.session, list[0]!.deviceId);
    expect(again.status).toBe(204);
    expect((await phones(acc.session)).phones.map((p) => p.deviceId)).not.toContain(list[0]!.deviceId);
  });

  it("leaves a listed phone to the signed list, and another account's phone alone", async () => {
    const acc = await account(google, "pro");
    const [listed] = await queue(acc, [true]);
    const res = await remove(acc.session, listed!.deviceId);
    expect([res.status, await errorCode(res)]).toEqual([409, "conflict"]);
    const other = await account(google, "pro");
    const [theirs] = await queue(other, [false]);
    const foreign = await remove(acc.session, theirs!.deviceId);
    expect([foreign.status, await errorCode(foreign)]).toEqual([404, "not_found"]);
    const row = await env.DB.prepare("SELECT status FROM devices WHERE device_id = ?").bind(theirs!.deviceId).first<{ status: string }>();
    expect(row?.status).toBe("guest");
  });

  it("refuses the connector's session and a malformed device ID", async () => {
    const sub = `phones-cli-${crypto.randomUUID()}`;
    await signIn(google, sub);
    const { session } = await signIn(google, sub, true);
    const res = await api("/v1/account/phones", { headers: { Authorization: `Bearer ${session}` } });
    expect([res.status, await errorCode(res)]).toEqual([401, "unauthenticated"]);
    const acc = await account(google, "free");
    const bad = await remove(acc.session, "not-an-id");
    expect([bad.status, await errorCode(bad)]).toEqual([400, "bad_request"]);
  });
});
