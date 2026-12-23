// Pending purchases and the Cron's purchase jobs: pending tokens are stored and acknowledged by the Cron, a pending
// replacement never ends the subscription it replaces, the Cron never overwrites a fresh account link,
// and one failing hourly job never skips the purchase jobs behind it.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { parseKeyring } from "../src/crypto/keyring";
import { recheckDue } from "../src/purchases/cron";
import { clearPlayCache } from "../src/purchases/play";
import { DAY_MS, HOUR_MS, nextCheckAt, PENDING_RECHECK_MS, type PlayPurchase } from "../src/purchases/state";
import { clearStatementCache } from "../src/purchases/statement";
import { type PurchaseRow, writePurchase } from "../src/purchases/store";
import { runCron, scheduled } from "../src/worker";
import { signIn } from "./accounts";
import { captureLogs } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { openStatement, type PlayMock, product, purchaseToken, servePlay, sha256Url, subscription, verify } from "./play";

let google: Google;
let play: PlayMock;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  clearPlayCache();
  clearStatementCache();
  serveGoogle(google);
  play = servePlay(google);
});

afterEach(() => {
  vi.restoreAllMocks();
});

type Signed = { statement: string; sig: string; kid: string };

async function row(token: string): Promise<PurchaseRow | null> {
  return env.DB.prepare("SELECT * FROM purchases WHERE token_hash = ?").bind(await sha256Url(token)).first<PurchaseRow>();
}

async function checked(token: string, answer: Record<string, unknown>, productId = "code_pro", session?: string): Promise<Record<string, unknown>> {
  play.answers.set(token, answer);
  const res = await verify(google, { productId, purchaseToken: token, ...(session !== undefined ? { session } : {}) });
  expect(res.status).toBe(200);
  return openStatement((await res.json()) as Signed);
}

async function onlyDue(token: string, at: number): Promise<void> {
  await env.DB.prepare("UPDATE purchases SET next_check_at = 9000000000000").run();
  await env.DB.prepare("UPDATE purchases SET next_check_at = ? WHERE token_hash = ?").bind(at, await sha256Url(token)).run();
}

function acks(): number {
  return play.calls.filter((c) => c.method === "POST" && c.url.endsWith(":acknowledge")).length;
}

function sealKeys() {
  const keys = parseKeyring(env.SEAL_KEY);
  expect(keys).not.toBeNull();
  return keys!;
}

describe("a pending purchase the app sends to POST /v1/purchases/verify", () => {
  it("is stored as pending, unacknowledged, and asked again every 6 hours", async () => {
    const token = purchaseToken();
    const before = Date.now();
    const statement = await checked(token, subscription({ state: "SUBSCRIPTION_STATE_PENDING" }));
    expect(statement).toMatchObject({ plan: "free", playState: "pending" });
    const stored = await row(token);
    expect(stored?.play_state).toBe("pending");
    expect(stored?.acknowledged).toBe(0);
    expect(stored!.next_check_at).toBeGreaterThanOrEqual(before + PENDING_RECHECK_MS);
    expect(stored!.next_check_at).toBeLessThan(before + PENDING_RECHECK_MS + HOUR_MS);
    expect(acks()).toBe(0);
    expect(nextCheckAt("pending", null, 0, 1_000)).toBe(1_000 + PENDING_RECHECK_MS);
    // Negative: a dead state keeps its daily pace; on hold is hourly since, never every 6 hours.
    expect(nextCheckAt("canceled", null, 0, 1_000)).toBe(1_000 + DAY_MS);
    expect(nextCheckAt("on_hold", null, 0, 1_000)).toBe(1_000 + HOUR_MS);
  });

  it("is acknowledged by the Cron once Play says it is paid, with the app closed", async () => {
    const token = purchaseToken();
    await checked(token, subscription({ state: "SUBSCRIPTION_STATE_PENDING" }));
    play.answers.set(token, subscription());
    const now = Date.now() + PENDING_RECHECK_MS;
    await onlyDue(token, now);
    expect(await recheckDue(env, sealKeys(), 5, now)).toBe(1);
    expect(acks()).toBe(1);
    expect(await row(token)).toMatchObject({ play_state: "active", acknowledged: 1 });
  });

  it("is acknowledged the same way for a Founder licence paid at the counter", async () => {
    const token = purchaseToken();
    expect(await checked(token, product(2), "code_founder")).toMatchObject({ plan: "free", playState: "pending" });
    expect(acks()).toBe(0);
    play.answers.set(token, product(0));
    const now = Date.now() + PENDING_RECHECK_MS;
    await onlyDue(token, now);
    await recheckDue(env, sealKeys(), 5, now);
    expect(acks()).toBe(1);
    expect(await row(token)).toMatchObject({ play_state: "active", acknowledged: 1 });
  });

  it("is never acknowledged while Play still says pending (negative)", async () => {
    const token = purchaseToken();
    await checked(token, subscription({ state: "SUBSCRIPTION_STATE_PENDING" }));
    const now = Date.now() + PENDING_RECHECK_MS;
    await onlyDue(token, now);
    await recheckDue(env, sealKeys(), 5, now);
    expect(acks()).toBe(0);
    expect((await row(token))?.play_state).toBe("pending");
  });
});

describe("a replacement whose payment is pending", () => {
  it("never ends the subscription it replaces, nor when its payment is cancelled", async () => {
    const monthly = purchaseToken();
    await checked(monthly, subscription({ basePlan: "monthly" }));
    const yearly = purchaseToken();
    await checked(yearly, { ...subscription({ basePlan: "yearly", state: "SUBSCRIPTION_STATE_PENDING" }), linkedPurchaseToken: monthly });
    expect((await row(monthly))?.play_state).toBe("active");
    expect((await row(yearly))?.play_state).toBe("pending");
    await checked(yearly, { ...subscription({ basePlan: "yearly", state: "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED" }), linkedPurchaseToken: monthly });
    expect((await row(monthly))?.play_state).toBe("active");
    expect((await row(yearly))?.play_state).toBe("expired");
  });

  it("ends it once the replacement is paid (negative)", async () => {
    const monthly = purchaseToken();
    await checked(monthly, subscription({ basePlan: "monthly" }));
    const yearly = purchaseToken();
    await checked(yearly, { ...subscription({ basePlan: "yearly", state: "SUBSCRIPTION_STATE_PENDING" }), linkedPurchaseToken: monthly });
    await checked(yearly, { ...subscription({ basePlan: "yearly" }), linkedPurchaseToken: monthly });
    expect((await row(monthly))?.play_state).toBe("expired");
    expect((await row(yearly))?.play_state).toBe("active");
  });
});

describe("the Cron's write of a re-checked row", () => {
  function asked(): PlayPurchase {
    return {
      productId: "code_pro",
      kind: "subscription",
      product: "pro",
      basePlan: "monthly",
      offer: null,
      playState: "active",
      periodEnd: Date.now() + 30 * DAY_MS,
      acknowledged: true,
      obfuscatedAccountId: null,
      promo: false,
      trial: false,
      linkedToken: null,
      test: false,
      promoCode: false,
    };
  }

  it("keeps an account POST /v1/purchases/verify linked while Play was being asked", async () => {
    const token = purchaseToken();
    await checked(token, subscription({ acknowledged: true }));
    const stale = (await row(token))!;
    expect(stale.account_id).toBeNull();
    const acc = await signIn(google, `fix11-${crypto.randomUUID()}`);
    await env.DB.prepare("UPDATE purchases SET account_id = ? WHERE token_hash = ?").bind(acc.accountId, stale.token_hash).run();
    await writePurchase(env.DB, sealKeys(), stale.token_hash, token, asked(), stale.account_id, stale, Date.now(), true);
    expect((await row(token))?.account_id).toBe(acc.accountId);
  });

  it("never links again an account unlinked meanwhile", async () => {
    const acc = await signIn(google, `fix11b-${crypto.randomUUID()}`);
    const token = purchaseToken();
    await checked(token, subscription({ acknowledged: true }), "code_pro", acc.session);
    const stale = (await row(token))!;
    expect(stale.account_id).toBe(acc.accountId);
    await env.DB.prepare("UPDATE purchases SET account_id = NULL WHERE token_hash = ?").bind(stale.token_hash).run();
    await writePurchase(env.DB, sealKeys(), stale.token_hash, token, asked(), stale.account_id, stale, Date.now(), true);
    expect((await row(token))?.account_id).toBeNull();
  });

  it("POST /v1/purchases/verify's own write still sets the account it decided (negative)", async () => {
    const token = purchaseToken();
    await checked(token, subscription({ acknowledged: true }));
    const stale = (await row(token))!;
    const acc = await signIn(google, `fix11c-${crypto.randomUUID()}`);
    await writePurchase(env.DB, sealKeys(), stale.token_hash, token, asked(), acc.accountId, stale, Date.now());
    expect((await row(token))?.account_id).toBe(acc.accountId);
  });
});

describe("the Cron's jobs", () => {
  it("run every job after one that fails, and log the failure by its place", async () => {
    const ran: string[] = [];
    const lines = await captureLogs(async () => {
      await scheduled(env, [
        async () => {
          ran.push("first");
          throw new Error("budget sync failed");
        },
        async () => void ran.push("purchases"),
      ]);
    });
    expect(ran).toEqual(["first", "purchases"]);
    expect(lines).toContain(JSON.stringify({ event: "cron_failed", code: "hourly_job", job: 0 }));
  });

  it("do the same in the minute runs", async () => {
    const ran: string[] = [];
    const minute = Date.UTC(2026, 11, 7, 5, 7, 0);
    const lines = await captureLogs(async () => {
      await runCron(env, "* * * * *", minute, [], [
        async () => {
          throw new Error("x");
        },
        async () => void ran.push("rechecks"),
      ]);
    });
    expect(ran).toEqual(["rechecks"]);
    expect(lines).toContain(JSON.stringify({ event: "cron_failed", code: "minute_job", job: 0 }));
  });

  it("log nothing when every job goes through (negative)", async () => {
    const lines = await captureLogs(async () => {
      await scheduled(env, [async () => undefined, async () => undefined]);
    });
    expect(lines.some((l) => l.includes("cron_failed"))).toBe(false);
  });
});
