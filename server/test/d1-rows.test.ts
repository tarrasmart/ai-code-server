// Read and write budgets: the routes whose reads grow with what an
// account holds spend its read bucket by the rows they read, a call past the account's limit reads no row, an unchanged
// push token writes nothing and an account writes at most 100 a day, and relay tickets and `answer` envelopes write no
// D1 row of their own (the hourly Cron copies the global budget's counts).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { ACCOUNT_LIMIT_PER_MINUTE, ACCOUNT_READ_MIN, SCOPES } from "../src/limits/limits";
import { type GlobalBudget, syncGlobalBudget } from "../src/link/global-budget";
import { spendMany, testId } from "./accounts";
import { api } from "./client";
import { d1Rows } from "./d1-meter";
import { flushLimiter } from "./limiter";
import { type Google, newGoogle, serveGoogle } from "./google";
import {
  type TestAccount,
  type TestLinkDevice,
  account,
  addDevice,
  createShare,
  envelopeText,
  errorCode,
  join,
  sendText,
  usage,
} from "./link";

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

const DAY = 86_400_000;

function bearer(token: string, init: RequestInit = {}): RequestInit {
  return { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } };
}

/** The account's read bucket today, as stored by its limiter object. */
async function readsSpent(accountId: string): Promise<number> {
  await flushLimiter(`accountReads:${accountId}`);
  const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`accountReads:${accountId}`));
  const key = `rate:accountReads:${Math.floor(Date.now() / DAY)}`;
  return runInDurableObject(stub, async (_o, state) => (await state.storage.get<number>(key)) ?? 0);
}

/** An account with phones beyond the 3 places and a few shares, so each listing reads tens of rows. */
async function filled(): Promise<{ acc: TestAccount; a: TestLinkDevice }> {
  const acc = await account(google);
  const a = await addDevice(acc);
  for (let i = 0; i < 20; i++) {
    await env.DB.prepare(
      "INSERT INTO devices (device_id, account_id, kind, client, status, identity_key, noise_key, noise_key_sig, noise_not_after, " +
        "proto_major, proto_minor, added_at, last_used_at, removed_at) VALUES (?, ?, 'phone', 'app', 'guest', randomblob(32), " +
        "randomblob(32), randomblob(64), 0, 1, 0, ?, ?, NULL)",
    )
      .bind(testId(), acc.accountId, Date.now() - 1000, Date.now())
      .run();
  }
  for (let i = 0; i < 3; i++) {
    await createShare(a);
  }
  return { acc, a };
}

const FCM = (tail: string): string => `${"f".repeat(40)}:APA91b${tail.repeat(100)}`;

describe("the read bucket covers GET /v1/shares, GET /v1/entitlement and GET /v1/account/phones", () => {
  it("spends the rows each call of GET /v1/shares, GET /v1/entitlement and GET /v1/account/phones read on the account's read bucket", async () => {
    const { acc, a } = await filled();
    const calls: [string, () => Promise<Response>][] = [
      ["19", () => api("/v1/shares", bearer(a.token))],
      ["25", () => api("/v1/entitlement", bearer(a.token))],
      ["30", () => api("/v1/account/phones", bearer(acc.session))],
    ];
    for (const [route, call] of calls) {
      const before = await readsSpent(acc.accountId);
      let status = 0;
      const rows = await d1Rows(async () => {
        status = (await call()).status;
      });
      const spent = (await readsSpent(acc.accountId)) - before;
      expect([route, status]).toEqual([route, 200]);
      // Everything the call read but its token's row (1) and the day's `last_used_at` touch (at most 1), and at least
      // the least a metered call spends.
      expect([route, spent >= Math.max(rows.read - 2, ACCOUNT_READ_MIN) && spent <= Math.max(rows.read, ACCOUNT_READ_MIN) && spent > 3]).toEqual([route, true]);
    }
  });

  it("answers 429 rate_limited on GET /v1/shares, GET /v1/entitlement and GET /v1/account/phones once the bucket is spent, reading no more than the token's row", async () => {
    const { acc, a } = await filled();
    await runInDurableObject(env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`accountReads:${acc.accountId}`)), (o) =>
      (o as unknown as { hit: (...a: unknown[]) => Promise<unknown> }).hit(
        "accountReads",
        SCOPES.accountReads.limit,
        SCOPES.accountReads.windowMs,
        true,
        SCOPES.accountReads.limit,
      ),
    );
    const calls = [
      () => api("/v1/shares", bearer(a.token)),
      () => api("/v1/entitlement", bearer(a.token)),
      () => api("/v1/account/phones", bearer(acc.session)),
    ];
    for (const call of calls) {
      let res: Response | undefined;
      const rows = await d1Rows(async () => {
        res = await call();
      });
      const body = JSON.parse(await (res as Response).text()) as { error?: { code?: string } };
      expect([res?.status, body.error?.code]).toEqual([429, "rate_limited"]);
      expect(Number(res?.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(rows.read).toBeLessThanOrEqual(2);
    }
  });

  it("refuses an account-session call past the account's limit before it reads any D1 row", async () => {
    // A device token reads its own row first (a removed device never spends the account's minute).
    const acc = await account(google);
    const minute = (): number => Math.floor(Date.now() / 60_000);
    let checked = false;
    for (let round = 0; round < 3 && !checked; round++) {
      const start = minute();
      let spent = 0;
      while (minute() === start && spent < ACCOUNT_LIMIT_PER_MINUTE + 5) {
        if (!(await env.ACCOUNT_LIMIT.limit({ key: acc.accountId })).success) {
          break;
        }
        spent++;
      }
      let res: Response | undefined;
      const rows = await d1Rows(async () => {
        res = await api("/v1/account/phones", bearer(acc.session));
      });
      if (minute() !== start) {
        continue;
      }
      expect(res?.status).toBe(429);
      expect(rows.read).toBe(0);
      checked = true;
    }
    expect(checked).toBe(true);
  });
});

describe("PUT /v1/devices/push writes a push token only when it changed", () => {
  it("writes nothing for the token already stored, and writes once a day to keep it from the idle prune", async () => {
    const acc = await account(google);
    const a = await addDevice(acc);
    const put = (fcmToken: string): Promise<Response> =>
      api("/v1/devices/push", bearer(a.token, { method: "PUT", body: JSON.stringify({ fcmToken }) }));
    expect((await put(FCM("a"))).status).toBe(204);
    let status = 0;
    const same = await d1Rows(async () => {
      status = (await put(FCM("a"))).status;
    });
    expect([status, same.written]).toEqual([204, 0]);
    await env.DB.prepare("UPDATE push_tokens SET updated_at = ? WHERE device_id = ?").bind(Date.now() - 2 * DAY, a.deviceId).run();
    const stale = await d1Rows(async () => {
      status = (await put(FCM("a"))).status;
    });
    expect(status).toBe(204);
    expect(stale.written).toBeGreaterThan(0);
    const row = await env.DB.prepare("SELECT updated_at FROM push_tokens WHERE device_id = ?").bind(a.deviceId).first<{ updated_at: number }>();
    expect(row?.updated_at).toBeGreaterThan(Date.now() - 60_000);
  });

  it(`allows ${SCOPES.pushWrites.limit} token writes a UTC day per device, then 429 rate_limited; the stored token still answers 204`, async () => {
    const acc = await account(google);
    const a = await addDevice(acc);
    const put = (fcmToken: string): Promise<Response> =>
      api("/v1/devices/push", bearer(a.token, { method: "PUT", body: JSON.stringify({ fcmToken }) }));
    expect((await put(FCM("b"))).status).toBe(204);
    await spendMany(`pushWrites:${acc.accountId}`, [{ scope: "pushWrites", key: `d:${a.deviceId}` }, { scope: "pushWritesAccount", key: "a" }], SCOPES.pushWrites.limit - 1);
    const res = await put(FCM("c"));
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await put(FCM("b"))).status).toBe(204);
    const row = await env.DB.prepare("SELECT fcm_token FROM push_tokens WHERE device_id = ?").bind(a.deviceId).first<{ fcm_token: string }>();
    expect(row?.fcm_token).toBe(FCM("b"));
  });
});

describe("PUT /v1/devices/push writes at most 100 push tokens a day per account", () => {
  it(`refuses a changed token once the account wrote ${SCOPES.pushWritesAccount.limit} today, whatever the device`, async () => {
    const acc = await account(google);
    const a = await addDevice(acc);
    await spendMany(`pushWrites:${acc.accountId}`, [{ scope: "pushWritesAccount", key: "a" }], SCOPES.pushWritesAccount.limit);
    const res = await api("/v1/devices/push", bearer(a.token, { method: "PUT", body: JSON.stringify({ fcmToken: FCM("d") }) }));
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
    expect(await env.DB.prepare("SELECT 1 FROM push_tokens WHERE device_id = ?").bind(a.deviceId).first()).toBeNull();
  });
});

describe("relay tickets and answer envelopes write no D1 row of their own", () => {
  it("writes no row for a relay ticket; 10,000 tickets and answers cost the hourly rows only", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const ticketRows = await d1Rows(async () => {
      for (let i = 0; i < 20; i++) {
        const res = await api("/v1/relay", bearer(a.token, { method: "POST", body: JSON.stringify({ peer: b.deviceId, room: "account" }) }));
        expect(res.status).toBe(201);
      }
    });
    expect(ticketRows.written).toBe(0);
    const budget = env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day"));
    // 10,000 more tickets and answers, counted inside the object (the route's own path is shown above with 20).
    await runInDurableObject(budget, async (o: GlobalBudget) => {
      for (let i = 0; i < 10_000; i++) {
        await o.openRelay();
        await o.addAttempts(1);
      }
    });
    const hourly = await d1Rows(() => syncGlobalBudget(env));
    // Two counters of today (and of yesterday, when stored), each one row and its key: never one row per event.
    expect(hourly.written).toBeLessThanOrEqual(8);
    expect(await usage("relay_tickets")).toBeGreaterThanOrEqual(10_020);
    expect(await usage("connection_attempts")).toBeGreaterThanOrEqual(10_000);
  }, 180_000);

  it("writes no row for a signalling answer envelope", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const cb = (await join(b, "account")).client;
    const rows = await d1Rows(async () => {
      for (let i = 0; i < 5; i++) {
        ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "answer")));
        await cb.nextOfType("deliver");
      }
    });
    expect(rows.written).toBe(0);
    ca.ws.close(1000, "done");
    cb.ws.close(1000, "done");
  });
});
