import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { clearJwksCache } from "../src/auth/jwks";
import { parseKeyring } from "../src/crypto/keyring";
import { GUEST_IDLE_MS, LAST_USED_STEP_MS } from "../src/devices/phones";
import { planFor } from "../src/devices/plan";
import { prefixSubject, SCOPES } from "../src/limits/limits";
import { clearPlayCache } from "../src/purchases/play";
import { RECHECK_LIMIT, recheckDue, runPurchaseChecks, VOIDED_HOUR, VOIDED_OVERLAP_MS } from "../src/purchases/cron";
import { clearStatementCache } from "../src/purchases/statement";
import { obfuscatedAccountId } from "../src/purchases/store";
import { nextIp, signIn, spend } from "./accounts";
import { api, captureLogs } from "./client";
import { appCheckToken, type Google, newGoogle, serveGoogle } from "./google";
import { account, addDevice, type TestAccount } from "./link";
import { openStatement, type PlayMock, product, purchaseToken, servePlay, sha256Url, subscription, RELEASE_TEST_KID, setEnvironment, verify, markVoidedRead } from "./play";

let google: Google;
let play: PlayMock;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(async () => {
  clearJwksCache();
  clearPlayCache();
  clearStatementCache();
  serveGoogle(google);
  play = servePlay(google);
  // Runs after VOIDED_HOUR take no 3-day sweep; they still read the hourly voided window.
  await markVoidedRead();
});

afterEach(() => {
  vi.restoreAllMocks();
});

type Signed = { statement: string; sig: string; kid: string };
type ErrorBody = { error: { code: string; retryAfterMs?: number } };

async function statementOf(res: Response): Promise<Record<string, unknown>> {
  expect(res.status).toBe(200);
  const body = (await res.json()) as Signed;
  expect(Object.keys(body).sort()).toEqual(["kid", "sig", "statement"]);
  expect(body.kid).toBe(env.ENVIRONMENT === "prod" ? RELEASE_TEST_KID : "ent-test-a");
  return openStatement(body);
}

async function row(token: string): Promise<Record<string, unknown> | null> {
  return env.DB.prepare("SELECT * FROM purchases WHERE token_hash = ?").bind(await sha256Url(token)).first();
}

async function code(res: Response): Promise<string> {
  return ((await res.json()) as ErrorBody).error.code;
}

const DAY = 86_400_000;

/** A time on the same day that is not the voided-list hour, so a run re-checks only. */
/** The Play calls of re-checks: every call but the hourly voided-list read. */
function recheckCalls(): PlayMock["calls"] {
  return play.calls.filter((c) => !c.url.includes("/purchases/voidedpurchases"));
}

function notVoidedHour(t: number): number {
  return new Date(t).getUTCHours() === VOIDED_HOUR ? t + 2 * 3_600_000 : t;
}

describe("POST /v1/purchases/verify", () => {
  it("verifies a Pro subscription without an account, acknowledges it and answers a signed statement", async () => {
    const token = purchaseToken();
    play.answers.set(token, subscription({ basePlan: "yearly" }));
    const before = Date.now();
    const s = await statementOf(await verify(google, { productId: "code_pro", purchaseToken: token }));
    expect(s).toMatchObject({ v: 1, plan: "pro", source: "subscription", productId: "code_pro", basePlan: "yearly", playState: "active" });
    expect(s.tokenHash).toBe(await sha256Url(token));
    expect(s.checkedAt as number).toBeGreaterThanOrEqual(before);
    expect(s.periodEnd as number).toBeGreaterThan(Date.now());
    expect(s).not.toHaveProperty("accountId");
    expect(s).not.toHaveProperty("offer");
    // Acceptance 5: no account ID stored for a purchase made without an account.
    const stored = await row(token);
    expect(stored).toMatchObject({ product_id: "code_pro", plan: "pro", play_state: "active", acknowledged: 1, account_id: null });
    expect(Buffer.from(stored!.token_sealed as number[]).toString("latin1")).not.toContain(token);
    expect(play.calls.map((c) => c.method)).toEqual(["GET", "POST"]);
    expect(play.calls[0]!.url).toContain("/purchases/subscriptionsv2/tokens/");
    expect(play.calls[1]!.url).toMatch(/\/purchases\/subscriptions\/code_pro\/tokens\/.+:acknowledge$/);
    expect(play.calls[0]!.authorization).toBe("Bearer ya29.play-1");
    expect(play.scopes).toEqual(["https://www.googleapis.com/auth/androidpublisher"]);
  });

  it("reports the trial offer and does not acknowledge twice", async () => {
    const token = purchaseToken();
    play.answers.set(token, subscription({ trial: true, offer: "trial14", acknowledged: true }));
    const s = await statementOf(await verify(google, { productId: "code_pro", purchaseToken: token }));
    expect(s).toMatchObject({ plan: "pro", playState: "trial", offer: "trial14", basePlan: "monthly" });
    expect(play.calls.map((c) => c.method)).toEqual(["GET"]);
    const again = await statementOf(await verify(google, { productId: "code_pro", purchaseToken: token }));
    expect(again.tokenHash).toBe(s.tokenHash);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM purchases WHERE token_hash = ?").bind(s.tokenHash).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("maps Play states: on hold, paused and pending grant nothing; canceled holds until its period end", async () => {
    const cases: [string, number, string, string][] = [
      ["SUBSCRIPTION_STATE_ON_HOLD", Date.now() - DAY, "on_hold", "free"],
      ["SUBSCRIPTION_STATE_PAUSED", Date.now() + DAY, "paused", "free"],
      ["SUBSCRIPTION_STATE_PENDING", Date.now() + DAY, "pending", "free"],
      ["SUBSCRIPTION_STATE_IN_GRACE_PERIOD", Date.now() + DAY, "grace", "pro"],
      ["SUBSCRIPTION_STATE_CANCELED", Date.now() + DAY, "canceled", "pro"],
      ["SUBSCRIPTION_STATE_CANCELED", Date.now() - DAY, "expired", "free"],
      ["SUBSCRIPTION_STATE_EXPIRED", Date.now() - DAY, "expired", "free"],
    ];
    for (const [state, expiry, playState, plan] of cases) {
      const token = purchaseToken();
      play.answers.set(token, subscription({ state, expiry, acknowledged: true }));
      const s = await statementOf(await verify(google, { productId: "code_pro", purchaseToken: token }));
      expect([s.playState, s.plan]).toEqual([playState, plan]);
    }
  });

  it("links a signed-in purchase to the account, never to another one", async () => {
    const { session, accountId } = await signIn(google, `buyer-${crypto.randomUUID()}`);
    const mine = purchaseToken();
    play.answers.set(mine, subscription({ obfuscated: await obfuscatedAccountId(accountId) }));
    const s = await statementOf(await verify(google, { productId: "code_pro", purchaseToken: mine, session }));
    expect(s.accountId).toBe(accountId);
    expect((await row(mine))?.account_id).toBe(accountId);
    expect(await planFor(env, accountId, Date.now())).toBe("pro");

    // Bought before signing in (no obfuscated ID): linked at the first check while signed in.
    const earlier = purchaseToken();
    play.answers.set(earlier, subscription());
    await statementOf(await verify(google, { productId: "code_pro", purchaseToken: earlier }));
    expect((await row(earlier))?.account_id).toBeNull();
    const linked = await statementOf(await verify(google, { productId: "code_pro", purchaseToken: earlier, session }));
    expect(linked.accountId).toBe(accountId);

    // Bought by another account: not linked to this caller, and its account is never named to it.
    const other = await signIn(google, `other-${crypto.randomUUID()}`);
    const theirs = purchaseToken();
    play.answers.set(theirs, subscription({ obfuscated: await obfuscatedAccountId(other.accountId) }));
    const s2 = await statementOf(await verify(google, { productId: "code_pro", purchaseToken: theirs, session }));
    expect(s2).not.toHaveProperty("accountId");
    expect((await row(theirs))?.account_id).toBeNull();
    const s3 = await statementOf(await verify(google, { productId: "code_pro", purchaseToken: mine, session: other.session }));
    expect(s3).not.toHaveProperty("accountId");
    expect((await row(mine))?.account_id).toBe(accountId);
  });

  it("verifies Founder with no period end and counts it; a tip answers Free and is not stored", async () => {
    const founder = purchaseToken();
    play.answers.set(founder, product(0));
    const s = await statementOf(await verify(google, { productId: "code_founder", purchaseToken: founder }));
    expect(s).toMatchObject({ plan: "founder", source: "one_time", playState: "active", periodEnd: null });
    expect(play.calls[1]!.url).toMatch(/\/purchases\/products\/code_founder\/tokens\/.+:acknowledge$/);
    const sale = await env.DB.prepare("SELECT sold_at, voided_at FROM founder_sales WHERE token_hash = ?").bind(s.tokenHash).first();
    expect(sale).toMatchObject({ voided_at: null });

    const tip = purchaseToken();
    play.answers.set(tip, product(0));
    const t = await statementOf(await verify(google, { productId: "code_coffee_small", purchaseToken: tip }));
    expect(t).toMatchObject({ plan: "free", productId: "code_coffee_small", playState: "active" });
    expect(await row(tip)).toBeNull();
    expect(play.calls.filter((c) => c.method === "POST")).toHaveLength(1);

    const pending = purchaseToken();
    play.answers.set(pending, product(2));
    const p = await statementOf(await verify(google, { productId: "code_founder", purchaseToken: pending }));
    expect(p).toMatchObject({ plan: "free", playState: "pending" });
  });

  // `source: "promo"`.
  it("names Pro time from a promo code as source promo, not the trial, and re-checks it as a subscription", async () => {
    const token = purchaseToken();
    play.answers.set(token, subscription({ promo: true, trial: true, acknowledged: true }));
    const s = await statementOf(await verify(google, { productId: "code_pro", purchaseToken: token }));
    expect(s).toMatchObject({ plan: "pro", source: "promo", playState: "active", productId: "code_pro" });
    expect((await row(token))?.source).toBe("promo");

    // The Cron asks subscriptionsv2 for it, and a token Play forgets ends as an expired subscription.
    await env.DB.prepare("UPDATE purchases SET next_check_at = 9000000000000").run();
    await env.DB.prepare("UPDATE purchases SET next_check_at = 0 WHERE token_hash = ?").bind(await sha256Url(token)).run();
    play.calls.length = 0;
    await runPurchaseChecks(env, notVoidedHour(Date.now()));
    // Every hourly run also reads the voided list; the re-check itself is one subscriptionsv2 call.
    expect(recheckCalls().map((c) => c.url.includes("/subscriptionsv2/"))).toEqual([true]);
    play.answers.delete(token);
    await env.DB.prepare("UPDATE purchases SET next_check_at = 0 WHERE token_hash = ?").bind(await sha256Url(token)).run();
    await runPurchaseChecks(env, notVoidedHour(Date.now()));
    expect((await row(token))?.play_state).toBe("expired");
  });

  it("refuses a statement that was changed or signed by another key", async () => {
    const token = purchaseToken();
    play.answers.set(token, subscription());
    const res = await verify(google, { productId: "code_pro", purchaseToken: token });
    const body = (await res.json()) as Signed;
    const changed = Buffer.from(body.statement, "base64url").toString("utf8").replace('"plan":"pro"', '"plan":"founder"');
    await expect(openStatement({ ...body, statement: Buffer.from(changed).toString("base64url") })).rejects.toThrow("bad statement signature");
    const stranger = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const message = new Uint8Array([...new TextEncoder().encode("tarra-code/entitlement/v1"), 0, ...Buffer.from(changed)]);
    const forged = Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, stranger.privateKey, message)).toString("base64url");
    await expect(openStatement({ ...body, statement: Buffer.from(changed).toString("base64url"), sig: forged })).rejects.toThrow();
  });

  it("answers the errors without echoing input", async () => {
    const unknown = purchaseToken();
    const r1 = await verify(google, { productId: "code_pro", purchaseToken: unknown });
    expect([r1.status, await code(r1)]).toEqual([422, "play_invalid"]);
    expect(await row(unknown)).toBeNull();

    const wrongProduct = purchaseToken();
    play.answers.set(wrongProduct, { subscriptionState: "SUBSCRIPTION_STATE_ACTIVE", lineItems: [{ productId: "other_sub" }] });
    expect(await code(await verify(google, { productId: "code_pro", purchaseToken: wrongProduct }))).toBe("play_invalid");

    const pkg = await verify(google, { productId: "code_pro", purchaseToken: purchaseToken(), packageName: "com.example.other" });
    expect([pkg.status, await code(pkg)]).toEqual([422, "play_invalid"]);

    // Without App Check, Play still decides; a token Play does not know stays refused.
    const noCheck = await verify(google, { productId: "code_pro", purchaseToken: purchaseToken(), appCheck: null });
    expect([noCheck.status, await code(noCheck)]).toEqual([422, "play_invalid"]);

    const badProduct = await verify(google, { productId: "code_platinum", purchaseToken: purchaseToken() });
    expect([badProduct.status, await code(badProduct)]).toEqual([400, "bad_request"]);
    const badToken = await verify(google, { productId: "code_pro", purchaseToken: "has spaces<script>" });
    const text = await badToken.text();
    expect(badToken.status).toBe(400);
    expect(text).not.toContain("script");

    const deleted = await verify(google, { productId: "code_pro", purchaseToken: purchaseToken(), session: "not-a-session" });
    expect([deleted.status, await code(deleted)]).toEqual([401, "unauthenticated"]);

    play.status = 500;
    const token = purchaseToken();
    play.answers.set(token, subscription());
    const down = await verify(google, { productId: "code_pro", purchaseToken: token });
    expect([down.status, await code(down)]).toEqual([503, "play_unavailable"]);
    expect(down.headers.get("Retry-After")).toBe("60");
  });

  it("answers 503 not_configured, with a code-only log line, while a secret is absent, and never asks Play", async () => {
    for (const missing of ["PLAY_SERVICE_ACCOUNT", "ENTITLEMENT_KEY"] as const) {
      clearStatementCache();
      const app = createApp();
      const token = purchaseToken();
      play.answers.set(token, subscription());
      const lines = await captureLogs(async () => {
        const res = await app.request(
          "/v1/purchases/verify",
          {
            method: "POST",
            headers: { "X-Firebase-AppCheck": await appCheckToken(google.appCheck[0]!) },
            body: JSON.stringify({ packageName: "com.tarrasmart.code", productId: "code_pro", purchaseToken: token }),
          },
          { ...env, [missing]: undefined },
        );
        expect(res.status).toBe(503);
        expect(await code(res)).toBe("not_configured");
      });
      expect(lines).toEqual([JSON.stringify({ event: "config_missing", code: missing === "ENTITLEMENT_KEY" ? "entitlement_key" : "play_service_account" })]);
      expect(play.calls).toHaveLength(0);
    }
  });

  it("limits checks to 20 an hour per install", async () => {
    const installHash = `limit${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    for (let i = 0; i < 20; i++) {
      expect((await verify(google, { productId: "code_pro", purchaseToken: token, installHash })).status).toBe(200);
    }
    const res = await verify(google, { productId: "code_pro", purchaseToken: token, installHash });
    expect([res.status, await code(res)]).toEqual([429, "rate_limited"]);
  });

  // A phone without an App Check token is checked with Play on buckets of its own.
  it("verifies a real purchase without App Check, from Play's answer only, on tighter limits", async () => {
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    const ip = nextIp();
    const ok = await verify(google, { productId: "code_pro", purchaseToken: token, appCheck: null, ip });
    expect(ok.status).toBe(200);
    expect((await statementOf(ok)).plan).toBe("pro");
    // A token that does not verify is the same as none.
    const forged = await verify(google, { productId: "code_pro", purchaseToken: token, appCheck: "not.a.token", ip });
    expect(forged.status).toBe(200);
    // 10 an hour per address: the 11th from this address waits.
    for (let i = 2; i < 10; i++) {
      const other = purchaseToken();
      play.answers.set(other, subscription({ acknowledged: true }));
      expect((await verify(google, { productId: "code_pro", purchaseToken: other, appCheck: null, ip })).status).toBe(200);
    }
    const limited = await verify(google, { productId: "code_pro", purchaseToken: purchaseToken(), appCheck: null, ip });
    expect([limited.status, await code(limited)]).toEqual([429, "rate_limited"]);
    // The same address with App Check is not held by the unattested bucket.
    const attested = purchaseToken();
    play.answers.set(attested, subscription({ acknowledged: true }));
    expect((await verify(google, { productId: "code_pro", purchaseToken: attested, ip })).status).toBe(200);
    const counted = await env.DB.prepare("SELECT SUM(value) AS n FROM usage_daily WHERE metric = 'limited_verifyUnattestedIp'").first<{ n: number }>();
    expect(counted?.n).toBeGreaterThanOrEqual(1);
  });

  it("holds one purchase token to 12 unattested checks a day", async () => {
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    for (let i = 0; i < 12; i++) {
      expect((await verify(google, { productId: "code_pro", purchaseToken: token, appCheck: null })).status).toBe(200);
    }
    const res = await verify(google, { productId: "code_pro", purchaseToken: token, appCheck: null });
    expect([res.status, await code(res)]).toEqual([429, "rate_limited"]);
  });

  // Without App Check the address buckets come before the stored per-token bucket.
  it("spends no stored per-token count on an unattested call its address buckets refuse", async () => {
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    const [a, b] = crypto.getRandomValues(new Uint8Array(2));
    const wide = `2001:db8:${((a! << 8) | b!).toString(16)}`;
    await spend("verifyIp48", await prefixSubject(env, `${wide}::/48`), SCOPES.verifyIp48.limit);
    // Rotating /64s of the full /48: each new /64 passes its own buckets, then the /48 refuses.
    for (let i = 0; i < SCOPES.verifyUnattestedToken.limit; i++) {
      const res = await verify(google, { productId: "code_pro", purchaseToken: token, appCheck: null, ip: `${wide}:${(i + 1).toString(16)}::1` });
      expect([res.status, await code(res)]).toEqual([429, "rate_limited"]);
    }
    expect(play.calls).toHaveLength(0);
    // The token's own 12 a day are untouched: a real buyer elsewhere is still checked.
    expect((await verify(google, { productId: "code_pro", purchaseToken: token, appCheck: null })).status).toBe(200);
  });

  it("never logs or stores the purchase token in clear", async () => {
    const token = purchaseToken();
    play.answers.set(token, subscription());
    const lines = await captureLogs(async () => {
      await statementOf(await verify(google, { productId: "code_pro", purchaseToken: token }));
    });
    expect(lines.join("\n")).not.toContain(token);
    for (const table of ["purchases", "founder_sales", "accounts", "usage_daily"]) {
      const rows = await env.DB.prepare(`SELECT * FROM ${table}`).all();
      expect(JSON.stringify(rows.results)).not.toContain(token);
    }
  });
});

describe("purchase Cron", () => {
  async function verified(token: string, answer: Record<string, unknown>, productId = "code_pro", session?: string): Promise<void> {
    play.answers.set(token, answer);
    expect((await verify(google, { productId, purchaseToken: token, ...(session !== undefined ? { session } : {}) })).status).toBe(200);
  }

  async function onlyDue(tokens: string[]): Promise<void> {
    await env.DB.prepare("UPDATE purchases SET next_check_at = 9000000000000").run();
    for (const t of tokens) {
      await env.DB.prepare("UPDATE purchases SET next_check_at = 0 WHERE token_hash = ?").bind(await sha256Url(t)).run();
    }
  }

  it("ends Pro after a refund at the daily re-check, so the next device token and check say Free", async () => {
    const { session, accountId } = await signIn(google, `refund-${crypto.randomUUID()}`);
    const token = purchaseToken();
    await verified(token, subscription({ acknowledged: true }), "code_pro", session);
    expect(await planFor(env, accountId, Date.now())).toBe("pro");
    const next = (await row(token))?.next_check_at as number;
    expect(next).toBeGreaterThan(Date.now() + DAY - 60_000);
    expect(next).toBeLessThanOrEqual(Date.now() + DAY);

    play.answers.set(token, subscription({ state: "SUBSCRIPTION_STATE_EXPIRED", expiry: Date.now() - 1000, acknowledged: true }));
    await onlyDue([token]);
    play.calls.length = 0;
    await runPurchaseChecks(env, notVoidedHour(Date.now()));
    expect(recheckCalls()).toHaveLength(1);
    expect((await row(token))?.play_state).toBe("expired");
    expect(await planFor(env, accountId, Date.now())).toBe("free");
  });

  it("acknowledges what the route could not, and marks a token Play no longer knows as expired", async () => {
    const [unacked, gone] = [purchaseToken(), purchaseToken()];
    await verified(unacked, subscription({ acknowledged: true }));
    await verified(gone, subscription({ acknowledged: true }));
    await env.DB.prepare("UPDATE purchases SET acknowledged = 0 WHERE token_hash = ?").bind(await sha256Url(unacked)).run();
    play.answers.set(unacked, subscription());
    play.answers.delete(gone);
    await onlyDue([unacked, gone]);
    play.calls.length = 0;
    await runPurchaseChecks(env, notVoidedHour(Date.now()));
    expect((await row(unacked))?.acknowledged).toBe(1);
    expect((await row(gone))?.play_state).toBe("expired");
    expect(play.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it(`re-checks at most ${RECHECK_LIMIT} rows a run and stops while Play is down`, async () => {
    const tokens = Array.from({ length: RECHECK_LIMIT + 3 }, () => purchaseToken());
    for (const t of tokens) {
      await verified(t, subscription({ acknowledged: true }));
    }
    await onlyDue(tokens);
    play.calls.length = 0;
    const keys = parseKeyring(env.SEAL_KEY)!;
    expect(await recheckDue(env, keys, RECHECK_LIMIT, Date.now())).toBe(RECHECK_LIMIT);
    expect(play.calls).toHaveLength(RECHECK_LIMIT);

    await onlyDue(tokens);
    play.status = 503;
    play.calls.length = 0;
    const lines = await captureLogs(() => runPurchaseChecks(env, notVoidedHour(Date.now())));
    expect(recheckCalls()).toHaveLength(1);
    expect(lines).toContain(JSON.stringify({ event: "cron_failed", code: "recheck_play_unavailable" }));
    // The hourly voided read failed on the same outage and is counted, never silent.
    expect(lines).toContain(JSON.stringify({ event: "cron_failed", code: "voided_play_unavailable" }));
    const stillDue = await env.DB.prepare("SELECT COUNT(*) AS n FROM purchases WHERE next_check_at = 0").first<{ n: number }>();
    expect(stillDue?.n).toBe(tokens.length);
  });

  // A voided entry revokes a one-time product by its token; a subscription's entry only makes
  // the row due, and Play's subscription state decides in the re-check of the same run.
  it("revokes a voided Founder licence in the hourly read and asks Play again about a voided subscription instead of revoking it", async () => {
    const [pro, founder, kept] = [purchaseToken(), purchaseToken(), purchaseToken()];
    await verified(pro, subscription({ acknowledged: true }));
    await verified(founder, product(0, { acknowledged: true }), "code_founder");
    await verified(kept, subscription({ acknowledged: true }));
    await onlyDue([]);
    // An old renewal order of `pro` was refunded: Play lists it under the subscription's token and keeps it active.
    play.voided = [pro, founder, "voided-token-we-never-saw"];
    // Earlier tests of this file left today's last complete read behind; this one starts from none.
    await env.DB.prepare("DELETE FROM usage_daily WHERE metric = 'voided_upto'").run();
    const hour3 = new Date();
    hour3.setUTCHours(VOIDED_HOUR, 5, 0, 0);
    play.calls.length = 0;
    const lines = await captureLogs(() => runPurchaseChecks(env, hour3.getTime()));
    expect(play.calls.map((c) => (c.url.includes("voidedpurchases") ? "voided" : c.url.includes("/subscriptionsv2/") ? "sub" : c.url))).toEqual(["voided", "sub"]);
    expect(play.calls[1]!.url).toContain(encodeURIComponent(pro));
    expect(lines).toContain(JSON.stringify({ event: "voided_subscription", code: "recheck", count: 1 }));
    expect((await row(pro))?.play_state).toBe("active");
    expect((await row(pro))?.checked_at).toBe(hour3.getTime());
    expect((await row(founder))?.play_state).toBe("revoked");
    expect((await row(kept))?.play_state).toBe("active");
    const sale = await env.DB.prepare("SELECT voided_at FROM founder_sales WHERE token_hash = ?").bind(await sha256Url(founder)).first<{ voided_at: number | null }>();
    expect(sale?.voided_at).toBe(hour3.getTime());

    // The next hourly run reads again, from the last complete read less the overlap, not the
    // whole 3-day look-back.
    play.calls.length = 0;
    const later = notVoidedHour(Date.now());
    await runPurchaseChecks(env, later);
    const starts = play.calls.filter((c) => c.url.includes("voidedpurchases")).map((c) => Number(new URL(c.url).searchParams.get("startTime")));
    expect(starts).toEqual([Math.max(later - 3 * DAY, Math.min(hour3.getTime(), later) - VOIDED_OVERLAP_MS)]);
  });

  it("ends a voided subscription Play revoked at the re-check the entry triggers, and deletes ended rows after 30 days", async () => {
    const { session, accountId } = await signIn(google, `voided-${crypto.randomUUID()}`);
    const [pro, founder, kept] = [purchaseToken(), purchaseToken(), purchaseToken()];
    await verified(pro, subscription({ acknowledged: true }), "code_pro", session);
    await verified(founder, product(0, { acknowledged: true }), "code_founder");
    await verified(kept, subscription({ acknowledged: true }));
    expect(await planFor(env, accountId, Date.now())).toBe("pro");
    await onlyDue([]);
    // A chargeback or a refund with revoke: Play ends the subscription at once.
    play.answers.set(pro, subscription({ state: "SUBSCRIPTION_STATE_EXPIRED", expiry: Date.now() - 60_000, acknowledged: true }));
    play.voided = [pro, founder];
    const hour3 = new Date();
    hour3.setUTCHours(VOIDED_HOUR, 5, 0, 0);
    await runPurchaseChecks(env, hour3.getTime());
    expect((await row(pro))?.play_state).toBe("expired");
    expect(await planFor(env, accountId, Date.now())).toBe("free");
    expect((await row(founder))?.play_state).toBe("revoked");

    await runPurchaseChecks(env, hour3.getTime() + 31 * DAY + 3_600_000);
    expect(await row(pro)).toBeNull();
    expect(await row(founder)).toBeNull();
    expect(await row(kept)).not.toBeNull();
  });

  it("leaves a voided subscription due, never revoked, while Play does not answer about it, and asks again at the next run", async () => {
    const token = purchaseToken();
    await verified(token, subscription({ acknowledged: true }));
    await onlyDue([]);
    play.voided = [token];
    play.tokenStatus = new Map([[token, 503]]);
    const hour3 = new Date();
    hour3.setUTCHours(VOIDED_HOUR, 5, 0, 0);
    await runPurchaseChecks(env, hour3.getTime());
    expect((await row(token))?.play_state).toBe("active");
    expect((await row(token))?.next_check_at).toBe(hour3.getTime());

    play.tokenStatus = undefined;
    play.voided = [];
    play.calls.length = 0;
    await runPurchaseChecks(env, notVoidedHour(hour3.getTime() + 3_600_000));
    expect(play.calls.filter((c) => c.url.includes("/subscriptionsv2/"))).toHaveLength(1);
    expect((await row(token))?.play_state).toBe("active");
    expect((await row(token))?.next_check_at as number).toBeGreaterThan(hour3.getTime() + 3_600_000);
  });

  // A subscription row an earlier release revoked from the voided list follows Play from its next check.
  it("lets Play decide a subscription row an earlier release revoked: active keeps Pro, expired ends it", async () => {
    const token = purchaseToken();
    const end = Date.now() + 20 * DAY;
    await verified(token, subscription({ acknowledged: true, expiry: end }));
    await env.DB.prepare("UPDATE purchases SET play_state = 'revoked' WHERE token_hash = ?").bind(await sha256Url(token)).run();

    // Refunded without revoking: Play still answers active with the same period end, so Pro stays.
    play.answers.set(token, subscription({ acknowledged: true, expiry: end }));
    const again = await statementOf(await verify(google, { productId: "code_pro", purchaseToken: token }));
    expect([again.plan, again.playState]).toEqual(["pro", "active"]);
    expect((await row(token))?.play_state).toBe("active");

    // Revoked in Play: expired, Free.
    play.answers.set(token, subscription({ state: "SUBSCRIPTION_STATE_EXPIRED", expiry: Date.now() - 60_000, acknowledged: true }));
    const ended = await statementOf(await verify(google, { productId: "code_pro", purchaseToken: token }));
    expect([ended.plan, ended.playState]).toEqual(["free", "expired"]);
  });

  it("keeps a voided Founder licence revoked and out of the counter even if Play still answers purchased", async () => {
    const token = purchaseToken();
    await verified(token, product(0, { acknowledged: true }), "code_founder");
    await onlyDue([]);
    play.voided = [token];
    const hour3 = new Date();
    hour3.setUTCHours(VOIDED_HOUR, 5, 0, 0);
    await runPurchaseChecks(env, hour3.getTime());
    play.answers.set(token, product(0, { acknowledged: true }));
    const again = await statementOf(await verify(google, { productId: "code_founder", purchaseToken: token }));
    expect([again.plan, again.playState]).toEqual(["free", "revoked"]);
    const sale = await env.DB.prepare("SELECT voided_at FROM founder_sales WHERE token_hash = ?").bind(await sha256Url(token)).first<{ voided_at: number | null }>();
    expect(sale?.voided_at).not.toBeNull();
  });

  it("tries a failed acknowledgement again within the hour, inside Play's 3 days", async () => {
    const token = purchaseToken();
    play.ackStatus = 500;
    play.answers.set(token, subscription());
    const before = Date.now();
    const s = await statementOf(await verify(google, { productId: "code_pro", purchaseToken: token }));
    expect(s.plan).toBe("pro");
    const stored = await row(token);
    expect(stored?.acknowledged).toBe(0);
    expect(stored?.next_check_at as number).toBeLessThanOrEqual(Date.now() + 3_600_000);
    expect(stored?.next_check_at as number).toBeGreaterThanOrEqual(before + 3_600_000);

    play.ackStatus = undefined;
    play.calls.length = 0;
    await runPurchaseChecks(env, notVoidedHour(before + 3_600_000 + 60_000));
    expect((await row(token))?.acknowledged).toBe(1);
    expect(play.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    // Acknowledged: back to the daily rhythm.
    expect((await row(token))?.next_check_at as number).toBeGreaterThan(before + 12 * 3_600_000);
  });

  it("grants a licence tester's Founder purchase but never counts it as a sold licence", async () => {
    const token = purchaseToken();
    play.answers.set(token, product(0, { test: true }));
    const s = await statementOf(await verify(google, { productId: "code_founder", purchaseToken: token }));
    expect(s).toMatchObject({ plan: "founder", playState: "active" });
    const sale = await env.DB.prepare("SELECT 1 AS present FROM founder_sales WHERE token_hash = ?").bind(await sha256Url(token)).first();
    expect(sale).toBeNull();
  });

  it("grants a Founder licence redeemed with a promo code but never counts it toward the 500", async () => {
    const token = purchaseToken();
    play.answers.set(token, product(0, { promoCode: true }));
    const s = await statementOf(await verify(google, { productId: "code_founder", purchaseToken: token }));
    expect(s).toMatchObject({ plan: "founder", playState: "active" });
    const sale = await env.DB.prepare("SELECT 1 AS present FROM founder_sales WHERE token_hash = ?").bind(await sha256Url(token)).first();
    expect(sale).toBeNull();
  });

  it("counts a bought Founder licence toward the 500", async () => {
    const token = purchaseToken();
    play.answers.set(token, product(0));
    const s = await statementOf(await verify(google, { productId: "code_founder", purchaseToken: token }));
    expect(s).toMatchObject({ plan: "founder", playState: "active" });
    const sale = await env.DB.prepare("SELECT 1 AS present FROM founder_sales WHERE token_hash = ?").bind(await sha256Url(token)).first();
    expect(sale).not.toBeNull();
  });

  it("skips Play with a code-only line while the service account is absent", async () => {
    const lines = await captureLogs(() => runPurchaseChecks({ ...env, PLAY_SERVICE_ACCOUNT: undefined }, notVoidedHour(Date.now())));
    // The skip is also counted for the ops route, so the owner hears of it.
    expect(lines).toEqual([
      JSON.stringify({ event: "cron_skipped", code: "play_service_account" }),
      JSON.stringify({ event: "cron_failed", code: "recheck_play_config" }),
    ]);
  });
});

describe("test Founder purchases by environment", () => {
  const saved = env.ENVIRONMENT;

  afterEach(() => {
    setEnvironment(saved);
  });

  async function founderRow(token: string): Promise<unknown> {
    return env.DB.prepare("SELECT 1 AS present FROM founder_sales WHERE token_hash = ?").bind(await sha256Url(token)).first();
  }

  it("refuses a test Founder in prod: 422 test_purchase, a log line, no row, no sale, no acknowledgement", async () => {
    for (const environment of ["prod", undefined]) {
      setEnvironment(environment);
      const { session, accountId } = await signIn(google, `founder-test-${crypto.randomUUID()}`);
      const token = purchaseToken();
      play.answers.set(token, product(0, { test: true, obfuscated: await obfuscatedAccountId(accountId) }));
      play.calls.length = 0;
      const lines = await captureLogs(async () => {
        const res = await verify(google, { productId: "code_founder", purchaseToken: token, session });
        expect(res.status, String(environment)).toBe(422);
        expect(await code(res)).toBe("test_purchase");
      });
      expect(lines).toContain(JSON.stringify({ event: "founder_test_refused", code: "test_purchase" }));
      expect(await row(token)).toBeNull();
      expect(await founderRow(token)).toBeNull();
      expect(play.calls.map((c) => c.method)).toEqual(["GET"]);
      expect(await planFor(env, accountId, Date.now())).toBe("free");
    }
  });

  it("grants a real Founder in prod and counts it, and a promo-code Founder without counting it", async () => {
    setEnvironment("prod");
    const real = purchaseToken();
    play.answers.set(real, product(0));
    expect(await statementOf(await verify(google, { productId: "code_founder", purchaseToken: real }))).toMatchObject({ plan: "founder", playState: "active" });
    expect(await founderRow(real)).not.toBeNull();
    const promo = purchaseToken();
    play.answers.set(promo, product(0, { promoCode: true }));
    expect(await statementOf(await verify(google, { productId: "code_founder", purchaseToken: promo }))).toMatchObject({ plan: "founder" });
    expect(await founderRow(promo)).toBeNull();
  });

  it("keeps granting a test Founder in staging and dev, never counted", async () => {
    for (const environment of ["staging", "dev"]) {
      setEnvironment(environment);
      const token = purchaseToken();
      play.answers.set(token, product(0, { test: true }));
      expect(await statementOf(await verify(google, { productId: "code_founder", purchaseToken: token })), environment).toMatchObject({ plan: "founder", playState: "active" });
      expect(await founderRow(token)).toBeNull();
    }
  });

  it("keeps granting a test subscription in prod (Play ends it by itself)", async () => {
    setEnvironment("prod");
    const token = purchaseToken();
    play.answers.set(token, subscription({ test: true }));
    expect(await statementOf(await verify(google, { productId: "code_pro", purchaseToken: token }))).toMatchObject({ plan: "pro", playState: "active" });
    expect((await row(token))?.play_state).toBe("active");
  });
});

describe("GET /v1/entitlement", () => {
  async function entitlement(token: string): Promise<Record<string, unknown>> {
    return statementOf(await api("/v1/entitlement", { headers: { Authorization: `Bearer ${token}` } }));
  }

  it("answers Pro on 3 phones, Free with phone_limit on a 4th, and Pro again once one is removed", async () => {
    const acc = await account(google, "pro");
    const phones = [];
    for (let i = 0; i < 4; i++) {
      phones.push(await addDevice(acc));
    }
    for (const p of phones.slice(0, 3)) {
      expect(await entitlement(p.token)).toMatchObject({ plan: "pro", accountId: acc.accountId, productId: "code_pro" });
    }
    const fourth = await entitlement(phones[3]!.token);
    expect(fourth).toMatchObject({ plan: "free", reason: "phone_limit", accountId: acc.accountId });
    await env.DB.prepare("UPDATE devices SET status = 'removed' WHERE device_id = ?").bind(phones[0]!.deviceId).run();
    const after = await entitlement(phones[3]!.token);
    expect(after.plan).toBe("pro");
    expect(after).not.toHaveProperty("reason");
  });

  /** Fixes a phone's place in the queue, so phones made in the same millisecond still have a known order. */
  async function addedAt(deviceId: string, at: number): Promise<void> {
    await env.DB.prepare("UPDATE devices SET added_at = ?, last_used_at = ? WHERE device_id = ?").bind(at, at, deviceId).run();
  }

  async function phonesOf(acc: TestAccount, n: number, listed: (i: number) => boolean) {
    const phones = [];
    const base = Date.now() - 10_000;
    for (let i = 0; i < n; i++) {
      const p = await addDevice(acc, listed(i));
      await addedAt(p.deviceId, base + i);
      phones.push(p);
    }
    return phones;
  }

  // A guest phone, off Link, is one of the 3 like a listed one.
  it("counts guest phones: 4 guests and none listed, the 4th is over the limit", async () => {
    const acc = await account(google, "pro");
    const phones = await phonesOf(acc, 4, () => false);
    for (const p of phones.slice(0, 3)) {
      expect((await entitlement(p.token)).plan).toBe("pro");
    }
    expect(await entitlement(phones[3]!.token)).toMatchObject({ plan: "free", reason: "phone_limit", accountId: acc.accountId });
  });

  it("counts listed and guest phones together by when they were added", async () => {
    const acc = await account(google, "pro");
    // guest, listed, guest, listed: the 4th added (listed) is over, the guests before it hold Pro.
    const phones = await phonesOf(acc, 4, (i) => i % 2 === 1);
    for (const p of phones.slice(0, 3)) {
      expect((await entitlement(p.token)).plan).toBe("pro");
    }
    expect(await entitlement(phones[3]!.token)).toMatchObject({ plan: "free", reason: "phone_limit" });
  });

  it("lets a guest idle for 30 days free its place, and puts it at the back when it returns", async () => {
    const acc = await account(google, "pro");
    const phones = await phonesOf(acc, 4, () => false);
    expect((await entitlement(phones[3]!.token)).reason).toBe("phone_limit");
    const idle = Date.now() - GUEST_IDLE_MS - 60_000;
    await env.DB.prepare("UPDATE devices SET last_used_at = ? WHERE device_id = ?").bind(idle, phones[0]!.deviceId).run();
    const after = await entitlement(phones[3]!.token);
    expect(after.plan).toBe("pro");
    expect(after).not.toHaveProperty("reason");
    // The idle phone comes back: its token use moves it to the end of the queue, so the 4th keeps its place.
    expect(await entitlement(phones[0]!.token)).toMatchObject({ plan: "free", reason: "phone_limit" });
    expect((await entitlement(phones[3]!.token)).plan).toBe("pro");
  });

  it("records a token's use at most once a day", async () => {
    const acc = await account(google, "pro");
    const [phone] = await phonesOf(acc, 1, () => false);
    const lastUsed = async () =>
      (await env.DB.prepare("SELECT last_used_at FROM devices WHERE device_id = ?").bind(phone!.deviceId).first<{ last_used_at: number }>())!
        .last_used_at;
    const first = await lastUsed();
    await entitlement(phone!.token);
    expect(await lastUsed()).toBe(first);
    const old = Date.now() - LAST_USED_STEP_MS - 1_000;
    await env.DB.prepare("UPDATE devices SET last_used_at = ? WHERE device_id = ?").bind(old, phone!.deviceId).run();
    await entitlement(phone!.token);
    expect(await lastUsed()).toBeGreaterThan(old + LAST_USED_STEP_MS);
  });

  it("answers Free for an account without a purchase", async () => {
    const acc = await account(google, "free");
    const phone = await addDevice(acc);
    const s = await entitlement(phone.token);
    expect(s).toMatchObject({ v: 1, plan: "free", accountId: acc.accountId });
    expect(s).not.toHaveProperty("reason");
  });
});
