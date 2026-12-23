// A guest phone that signed in to another AI Code account and comes back to this one within
// 30 days sends its old keys again (the app keeps them aside, `LinkKeyStore.swap`). The Worker takes the old entry back
// as it is: a repeat `POST /v1/devices/register` from the same key holder, then a device token. Same queue place, same paying-phone
// exemption, no second entry. After 30 idle days the old entry holds no place and the return queues at the end, as a
// new phone would. The shipped 1.1.0 (10100000) registers fresh keys instead; that path is unchanged.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { GUEST_IDLE_MS, paidPhones, phoneHolders, touchDevice } from "../src/devices/phones";
import { clearStatementCache } from "../src/purchases/statement";
import { deviceToken, register, registerBody } from "./accounts";
import { type Google, newGoogle, serveGoogle } from "./google";
import { account, addDevice, type TestAccount, type TestLinkDevice } from "./link";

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

const DAY = 24 * 3_600_000;

function claimOf(token: string): string {
  return (JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { plan: string }).plan;
}

/** Guest phones of [acc] in queue order, each last used [idle] ms ago (the first one), else just now. */
async function queue(acc: TestAccount, n: number, firstIdle: number): Promise<TestLinkDevice[]> {
  const out = [];
  const now = Date.now();
  for (let i = 0; i < n; i++) {
    const p = await addDevice(acc, false);
    const used = i === 0 ? now - firstIdle : now - 1_000;
    await env.DB.prepare("UPDATE devices SET added_at = ?, last_used_at = ? WHERE device_id = ?")
      .bind(now - 40 * DAY + i, used, p.deviceId)
      .run();
    out.push(p);
  }
  return out;
}

async function row(deviceId: string): Promise<{ added_at: number; status: string; paid_token_hash: string | null }> {
  const r = await env.DB.prepare("SELECT added_at, status, paid_token_hash FROM devices WHERE device_id = ?")
    .bind(deviceId)
    .first<{ added_at: number; status: string; paid_token_hash: string | null }>();
  return r!;
}

/** The app's return: `POST /v1/devices/register` again with the kept keys (a fresh binding), then `POST /v1/device/token`. */
async function comeBack(acc: TestAccount, p: TestLinkDevice): Promise<string> {
  const reg = await register(acc.session, await registerBody(p.device));
  expect(reg.status).toBe(201);
  expect(await reg.json()).toEqual({ deviceId: p.deviceId, status: "guest" });
  const token = await deviceToken(p.device);
  expect(token.status).toBe(200);
  return token.body.deviceToken as string;
}

async function rows(accountId: string): Promise<number> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE account_id = ?").bind(accountId).first<{ n: number }>();
  return r?.n ?? 0;
}

describe("a guest phone back on the account it left", () => {
  it("takes its old entry back within 30 days: same place, no new row, a 4th phone stays out", async () => {
    const acc = await account(google, "pro");
    const [back, second, third] = await queue(acc, 3, 10 * DAY);
    const fourth = await addDevice(acc, false);
    expect(claimOf(fourth.token)).toBe("free");
    const before = await row(back!.deviceId);
    const count = await rows(acc.accountId);

    expect(claimOf(await comeBack(acc, back!))).toBe("pro");
    expect((await row(back!.deviceId)).added_at).toBe(before.added_at);
    expect(await rows(acc.accountId)).toBe(count);
    expect(await phoneHolders(env.DB, acc.accountId, Date.now())).toEqual([back!.deviceId, second!.deviceId, third!.deviceId]);
    const again = await deviceToken(fourth.device);
    expect(claimOf(again.body.deviceToken as string)).toBe("free");
  });

  it("keeps its paying-phone exemption", async () => {
    const acc = await account(google, "pro");
    const [back] = await queue(acc, 4, 10 * DAY);
    await env.DB.prepare("UPDATE devices SET paid_token_hash = ? WHERE device_id = ?").bind(`hash-${acc.accountId}`, back!.deviceId).run();
    expect(await paidPhones(env.DB, acc.accountId, Date.now())).toEqual([back!.deviceId]);
    expect(claimOf(await comeBack(acc, back!))).toBe("pro");
    expect((await row(back!.deviceId)).paid_token_hash).toBe(`hash-${acc.accountId}`);
    expect(await paidPhones(env.DB, acc.accountId, Date.now())).toEqual([back!.deviceId]);
  });

  it("queues at the end after 30 idle days, as a new phone would", async () => {
    const acc = await account(google, "pro");
    const [back] = await queue(acc, 4, GUEST_IDLE_MS + DAY);
    const before = await row(back!.deviceId);
    expect(claimOf(await comeBack(acc, back!))).toBe("free");
    expect(await phoneHolders(env.DB, acc.accountId, Date.now())).not.toContain(back!.deviceId);
    // `POST /v1/device/token` gives no place; the phone's next use of its token (`requireDeviceToken` -> `touchDevice`) puts it at the
    // end of the queue, as a new phone's first use would.
    await touchDevice(env.DB, back!.deviceId, Date.now() - GUEST_IDLE_MS - DAY, Date.now());
    expect((await row(back!.deviceId)).added_at).toBeGreaterThan(before.added_at);
  });

  it("is refused once the account removed it in Account > Devices", async () => {
    const acc = await account(google, "pro");
    const [back] = await queue(acc, 1, 10 * DAY);
    await env.DB.prepare("UPDATE devices SET status = 'removed', removed_at = ? WHERE device_id = ?").bind(Date.now(), back!.deviceId).run();
    const reg = await register(acc.session, await registerBody(back!.device));
    expect(reg.status).toBe(403);
    const token = await deviceToken(back!.device);
    expect(token.status).toBe(403);
  });
});
