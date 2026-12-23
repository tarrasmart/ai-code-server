// "A purchase made on the phone's own Google account is not counted
// against the 3", holds for the server's features too. `POST /v1/purchases/verify` records which phone of the account verified a purchase
// that grants; that phone gets a Pro device token and `GET /v1/entitlement`'s Pro outside the 3 places, and nobody else does.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { phoneHolders } from "../src/devices/phones";
import { clearStatementCache } from "../src/purchases/statement";
import { deviceToken, nextIp, signIn } from "./accounts";
import { api } from "./client";
import { appCheckToken, type Google, newGoogle, serveGoogle } from "./google";
import { account, addDevice, errorCode, type TestAccount, type TestLinkDevice } from "./link";
import { openStatement, type PlayMock, purchaseToken, servePlay, subscription } from "./play";

let google: Google;
let play: PlayMock;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  clearStatementCache();
  serveGoogle(google);
  play = servePlay(google);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * `POST /v1/purchases/verify` as the app sends it: a phone of the test (`TestLinkDevice`) sends its own device ID and proves it with its
 * device token; a bare string is a body `deviceId` without any proof.
 */
async function verifyFrom(session: string | undefined, token: string, phone: TestLinkDevice | unknown, proof?: string): Promise<Response> {
  const headers: Record<string, string> = {
    "CF-Connecting-IP": nextIp(),
    "X-Firebase-AppCheck": await appCheckToken(google.appCheck[0]!),
  };
  if (session !== undefined) {
    headers.Authorization = `Bearer ${session}`;
  }
  const isPhone = typeof phone === "object" && phone !== null && "deviceId" in phone && "token" in phone;
  const deviceId = isPhone ? (phone as TestLinkDevice).deviceId : phone;
  const deviceToken = proof ?? (isPhone ? await retoken(phone as TestLinkDevice) : undefined);
  if (deviceToken !== undefined) {
    headers["X-Device-Token"] = deviceToken;
  }
  return api("/v1/purchases/verify", {
    method: "POST",
    headers,
    body: JSON.stringify({
      packageName: "com.tarrasmart.code",
      productId: "code_pro",
      purchaseToken: token,
      installHash: `install${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
      ...(deviceId === undefined ? {} : { deviceId }),
    }),
  });
}

async function entitlement(token: string): Promise<Record<string, unknown>> {
  const res = await api("/v1/entitlement", { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return openStatement((await res.json()) as { statement: string; sig: string; kid: string });
}

function claimOf(token: string): string {
  return (JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { plan: string }).plan;
}

async function retoken(d: TestLinkDevice): Promise<string> {
  const t = await deviceToken(d.device);
  expect(t.status).toBe(200);
  return t.body.deviceToken as string;
}

async function usedPhone(acc: TestAccount): Promise<TestLinkDevice> {
  const p = await addDevice(acc, false);
  await entitlement(p.token);
  return p;
}

/** A Pro account with its 3 places taken and a 4th phone that holds none. */
async function fullAccount(): Promise<{ acc: TestAccount; holders: TestLinkDevice[]; fourth: TestLinkDevice }> {
  const acc = await account(google, "pro");
  const holders = [await usedPhone(acc), await usedPhone(acc), await usedPhone(acc)];
  const fourth = await addDevice(acc, false);
  expect(claimOf(fourth.token)).toBe("free");
  expect(await entitlement(fourth.token)).toMatchObject({ plan: "free", reason: "phone_limit" });
  return { acc, holders, fourth };
}

describe("a 4th phone whose own Google account pays", () => {
  it("gets a Pro device token and GET /v1/entitlement's Pro, outside the 3 places", async () => {
    const { acc, holders, fourth } = await fullAccount();
    const token = purchaseToken();
    play.answers.set(token, subscription());
    expect((await verifyFrom(acc.session, token, fourth)).status).toBe(200);

    const fresh = await retoken(fourth);
    expect(claimOf(fresh)).toBe("pro");
    const statement = await entitlement(fresh);
    expect(statement.plan).toBe("pro");
    expect(statement.reason).toBeUndefined();
    // Link's server side admits it: TURN answers past the plan check.
    const turn = await api("/v1/turn", { method: "POST", headers: { Authorization: `Bearer ${fresh}` } });
    expect(await errorCode(turn)).not.toBe("plan_required");
    // It takes no place from the 3, which keep Pro.
    expect(await phoneHolders(env.DB, acc.accountId, Date.now())).toEqual(holders.map((h) => h.deviceId));
    for (const h of holders) {
      expect(claimOf(await retoken(h))).toBe("pro");
    }
    // Account > Devices shows it as holding Pro.
    const phones = await api("/v1/account/phones", { headers: { Authorization: `Bearer ${acc.session}` } });
    const listed = ((await phones.json()) as { phones: { deviceId: string; holdsPlace: boolean }[] }).phones;
    expect(listed.find((p) => p.deviceId === fourth.deviceId)?.holdsPlace).toBe(true);
  });

  it("refuses a 4th phone that did not pay, beside one that did", async () => {
    const { acc, fourth } = await fullAccount();
    const token = purchaseToken();
    play.answers.set(token, subscription());
    expect((await verifyFrom(acc.session, token, fourth)).status).toBe(200);
    const fifth = await addDevice(acc, false);
    expect(claimOf(fifth.token)).toBe("free");
    expect(await entitlement(fifth.token)).toMatchObject({ plan: "free", reason: "phone_limit" });
  });

  it("ends with the purchase: an expired or held purchase exempts nobody", async () => {
    for (const state of ["SUBSCRIPTION_STATE_EXPIRED", "SUBSCRIPTION_STATE_ON_HOLD"]) {
      const { acc, fourth } = await fullAccount();
      const token = purchaseToken();
      play.answers.set(token, subscription());
      expect((await verifyFrom(acc.session, token, fourth)).status).toBe(200);
      expect(claimOf(await retoken(fourth))).toBe("pro");
      play.answers.set(token, subscription({ state }));
      expect((await verifyFrom(acc.session, token, fourth)).status).toBe(200);
      expect(claimOf(await retoken(fourth))).toBe("free");
    }
  });

  it("records nothing without the account, for another account's phone, or for a purchase of another account", async () => {
    const { acc, fourth } = await fullAccount();
    const token = purchaseToken();
    play.answers.set(token, subscription());
    // No session: the purchase is not linked and names no phone.
    expect((await verifyFrom(undefined, token, fourth)).status).toBe(200);
    expect(claimOf(await retoken(fourth))).toBe("free");

    // Another account's session naming this account's phone: the device is not the caller's.
    const other = await account(google, "free");
    const otherToken = purchaseToken();
    play.answers.set(otherToken, subscription());
    expect((await verifyFrom(other.session, otherToken, fourth)).status).toBe(200);
    expect(claimOf(await retoken(fourth))).toBe("free");

    // This account verifying the other account's purchase (linked there): not this account's, so no exemption.
    expect((await verifyFrom(acc.session, otherToken, fourth)).status).toBe(200);
    expect(claimOf(await retoken(fourth))).toBe("free");

    // A device ID that is not one: 400, nothing written.
    const bad = await verifyFrom(acc.session, token, "not an id");
    expect(bad.status).toBe(400);
    const row = await env.DB.prepare("SELECT paid_token_hash FROM devices WHERE device_id = ?")
      .bind(fourth.deviceId)
      .first<{ paid_token_hash: string | null }>();
    expect(row?.paid_token_hash ?? null).toBeNull();
  });

  it("never records a removed phone", async () => {
    const sub = `paid-${crypto.randomUUID()}`;
    const first = await signIn(google, sub);
    const acc: TestAccount = { accountId: first.accountId, session: first.session };
    const token = purchaseToken();
    play.answers.set(token, subscription());
    const phone = await addDevice(acc, false);
    await env.DB.prepare("UPDATE devices SET status = 'removed', removed_at = ? WHERE device_id = ?")
      .bind(Date.now(), phone.deviceId)
      .run();
    expect((await verifyFrom(acc.session, token, phone.deviceId, phone.token)).status).toBe(200);
    const row = await env.DB.prepare("SELECT paid_token_hash FROM devices WHERE device_id = ?")
      .bind(phone.deviceId)
      .first<{ paid_token_hash: string | null }>();
    expect(row?.paid_token_hash ?? null).toBeNull();
  });
});

async function paidHash(deviceId: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT paid_token_hash FROM devices WHERE device_id = ?").bind(deviceId).first<{ paid_token_hash: string | null }>();
  return row?.paid_token_hash ?? null;
}

describe("one exempt phone per purchase, proven by its device token", () => {
  it("keeps only the last phone that verified the purchase exempt", async () => {
    const { acc, holders, fourth } = await fullAccount();
    const fifth = await addDevice(acc, false);
    const token = purchaseToken();
    play.answers.set(token, subscription());
    expect((await verifyFrom(acc.session, token, fourth)).status).toBe(200);
    expect(claimOf(await retoken(fourth))).toBe("pro");
    expect((await verifyFrom(acc.session, token, fifth)).status).toBe(200);
    expect(claimOf(await retoken(fifth))).toBe("pro");
    expect(claimOf(await retoken(fourth))).toBe("free");
    expect(await entitlement(await retoken(fourth))).toMatchObject({ plan: "free", reason: "phone_limit" });
    expect([await paidHash(fourth.deviceId), await paidHash(fifth.deviceId)]).toEqual([null, expect.any(String)]);
    expect(await phoneHolders(env.DB, acc.accountId, Date.now())).toEqual(holders.map((h) => h.deviceId));
    // The fourth verifying again takes the exemption back; still one.
    expect((await verifyFrom(acc.session, token, fourth)).status).toBe(200);
    expect([claimOf(await retoken(fourth)), claimOf(await retoken(fifth))]).toEqual(["pro", "free"]);
  });

  it("records nothing for a body deviceId without its device token, or with another device's token", async () => {
    const { acc, fourth } = await fullAccount();
    const fifth = await addDevice(acc, false);
    const token = purchaseToken();
    play.answers.set(token, subscription());
    // Forged: the 4th phone's ID in the body, no proof.
    expect((await verifyFrom(acc.session, token, fourth.deviceId)).status).toBe(200);
    // Forged: the 4th phone's ID with the 5th phone's token.
    expect((await verifyFrom(acc.session, token, fourth.deviceId, await retoken(fifth))).status).toBe(200);
    // Forged: a token of another account's phone.
    const other = await account(google, "free");
    const otherPhone = await addDevice(other, false);
    expect((await verifyFrom(acc.session, token, otherPhone)).status).toBe(200);
    // Garbage in the header: the purchase is still verified, nothing recorded.
    expect((await verifyFrom(acc.session, token, undefined, "not.a.token")).status).toBe(200);
    for (const d of [fourth, fifth, otherPhone]) {
      expect(await paidHash(d.deviceId)).toBeNull();
    }
    // The 4th phone did not pay as far as the Worker can prove: it stays refused.
    expect(claimOf(await retoken(fourth))).toBe("free");
    expect(await entitlement(await retoken(fourth))).toMatchObject({ plan: "free", reason: "phone_limit" });
  });

  it("records a phone proven by its device token alone, without a body deviceId", async () => {
    const { acc, fourth } = await fullAccount();
    const token = purchaseToken();
    play.answers.set(token, subscription());
    expect((await verifyFrom(acc.session, token, undefined, await retoken(fourth))).status).toBe(200);
    expect(claimOf(await retoken(fourth))).toBe("pro");
  });
});
