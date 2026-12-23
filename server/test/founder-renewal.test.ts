// A Founder purchase ends the same buyer's Pro renewal through `purchases.subscriptions.cancel`, idempotent,
// retried by the Cron until Play shows the subscription no longer renewing, never for another account's subscription,
// never before the licence is bought, and nothing restarts when the licence is refunded. The phone sends the
// subscription its Play lists beside the licence (`replaces`), as the app does; only that one is ended.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { parseKeyring } from "../src/crypto/keyring";
import { recheckDue, revokeVoided } from "../src/purchases/cron";
import { clearPlayCache } from "../src/purchases/play";
import { RENEWAL_CONFIRM_MS, renewalRetry } from "../src/purchases/renewal-stop";
import { clearStatementCache } from "../src/purchases/statement";
import { obfuscatedAccountId, type PurchaseRow } from "../src/purchases/store";
import { signIn } from "./accounts";
import { captureLogs } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { openStatement, type PlayMock, product, purchaseToken, servePlay, sha256Url, subscription, setEnvironment, verify } from "./play";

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

type Row = PurchaseRow & { renewal_stop_for: string | null; renewal_stop_failures: number };
type Signed = { statement: string; sig: string; kid: string };

async function row(token: string): Promise<Row | null> {
  return env.DB.prepare("SELECT * FROM purchases WHERE token_hash = ?").bind(await sha256Url(token)).first<Row>();
}

function cancels(token?: string): number {
  return play.calls.filter((c) => c.method === "POST" && c.url.endsWith(":cancel") && (token === undefined || c.url.includes(encodeURIComponent(token)))).length;
}

function sealKeys() {
  const keys = parseKeyring(env.SEAL_KEY);
  expect(keys).not.toBeNull();
  return keys!;
}

async function buyer(): Promise<{ session: string; accountId: string; obfuscated: string }> {
  const { session, accountId } = await signIn(google, `founder-renewal-${crypto.randomUUID()}`);
  return { session, accountId, obfuscated: await obfuscatedAccountId(accountId) };
}

/** A renewing subscription `POST /v1/purchases/verify` has seen, linked to [session]'s account when given. */
async function subscribed(answer: Record<string, unknown>, session?: string): Promise<string> {
  const token = purchaseToken();
  play.answers.set(token, answer);
  const res = await verify(google, { productId: "code_pro", purchaseToken: token, ...(session !== undefined ? { session } : {}) });
  expect(res.status).toBe(200);
  return token;
}

async function founder(answer: Record<string, unknown>, call: { session?: string; replaces?: string } = {}): Promise<{ token: string; res: Response }> {
  const token = purchaseToken();
  play.answers.set(token, answer);
  const res = await verify(google, { productId: "code_founder", purchaseToken: token, ...call });
  return { token, res };
}

/** Runs the Cron's re-check with only [token]'s row due, at [at]. */
async function cronFor(token: string, at: number): Promise<void> {
  await env.DB.prepare("UPDATE purchases SET next_check_at = 9000000000000").run();
  await env.DB.prepare("UPDATE purchases SET next_check_at = ? WHERE token_hash = ?").bind(at, await sha256Url(token)).run();
  await recheckDue(env, sealKeys(), 10, at);
}

describe("a Founder purchase ends the same buyer's Pro renewal", () => {
  it("cancels the renewal of the signed-in buyer's subscription once, and the Cron confirms it is off", async () => {
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    const lines = await captureLogs(async () => {
      const { res } = await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
      expect(res.status).toBe(200);
    });
    expect(cancels(pro)).toBe(1);
    expect(lines).toContain(JSON.stringify({ event: "renewal_stop_sent", code: "cancel" }));
    expect(lines.join("\n")).not.toContain(pro);
    const marked = await row(pro);
    expect(marked?.renewal_stop_for).not.toBeNull();
    // The Cron asks Play again soon after, sees no renewal, and never cancels twice.
    const at = Date.now() + RENEWAL_CONFIRM_MS;
    expect(marked!.next_check_at).toBeLessThanOrEqual(at);
    await cronFor(pro, at);
    expect((await row(pro))?.play_state).toBe("canceled");
    expect(cancels(pro)).toBe(1);
    await cronFor(pro, at + 1);
    expect(cancels(pro)).toBe(1);
    // `POST /v1/purchases/verify` answers the subscription as no longer renewing; Pro keeps its paid period.
    const statement = await openStatement((await (await verify(google, { productId: "code_pro", purchaseToken: pro, session: me.session })).json()) as Signed);
    expect(statement).toMatchObject({ plan: "pro", playState: "canceled" });
  });

  it("cancels the unlinked subscription the phone sends beside a signed-in Founder purchase", async () => {
    const me = await buyer();
    const pro = await subscribed(subscription());
    const { res } = await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
    expect(res.status).toBe(200);
    expect(cancels(pro)).toBe(1);
  });

  // A signed-out Pro buyer who buys Founder signed out gets the renewal stopped.
  it("cancels the subscription the phone sends beside a Founder bought without an account when neither names one", async () => {
    const pro = await subscribed(subscription());
    const { res } = await founder(product(0), { replaces: pro });
    expect(res.status).toBe(200);
    expect(cancels(pro)).toBe(1);
    // A token the Worker had no row for: checked, stored unlinked, cancelled.
    const fresh = purchaseToken();
    play.answers.set(fresh, subscription());
    await founder(product(0), { replaces: fresh });
    expect((await row(fresh))?.account_id).toBeNull();
    expect(cancels(fresh)).toBe(1);
  });

  // Without an account, a subscription that names any account is never cancelled.
  it("refuses unsigned `replaces` of a subscription that names an account: linked, deleted owner's tag, or Play's obfuscated ID (negative)", async () => {
    const victim = await buyer();
    const linked = await subscribed(subscription({ obfuscated: victim.obfuscated }), victim.session);
    const tagged = await subscribed(subscription());
    await env.DB.prepare("UPDATE purchases SET owner_gid_hash = 'k1:tag' WHERE token_hash = ?").bind(await sha256Url(tagged)).run();
    for (const target of [linked, tagged]) {
      const lines = await captureLogs(async () => {
        const { res } = await founder(product(0), { replaces: target });
        expect(res.status).toBe(200);
      });
      expect(lines).toContain(JSON.stringify({ event: "renewal_stop_skipped", code: "subscription_names_account" }));
      expect(cancels(target)).toBe(0);
      expect((await row(target))?.renewal_stop_for).toBeNull();
    }
    expect((await row(linked))?.account_id).toBe(victim.accountId);
    // Unlinked row, but Play ties it to an account: dropped right before the cancel.
    const obfuscatedRow = await subscribed(subscription({ obfuscated: victim.obfuscated }));
    const dropped = await captureLogs(async () => {
      await founder(product(0), { replaces: obfuscatedRow });
    });
    expect(dropped).toContain(JSON.stringify({ event: "renewal_stop_dropped", code: "other_account" }));
    expect(cancels(obfuscatedRow)).toBe(0);
    // No row yet and Play names an account: stored unlinked, never marked.
    const unknown = purchaseToken();
    play.answers.set(unknown, subscription({ obfuscated: victim.obfuscated }));
    const skipped = await captureLogs(async () => {
      await founder(product(0), { replaces: unknown });
    });
    expect(skipped).toContain(JSON.stringify({ event: "renewal_stop_skipped", code: "subscription_names_account" }));
    expect(cancels(unknown)).toBe(0);
    // The Founder side names an account (Play's obfuscated ID on the licence): refused without a signed-in call.
    const plain = await subscribed(subscription());
    const named = await captureLogs(async () => {
      await founder(product(0, { obfuscated: victim.obfuscated }), { replaces: plain });
    });
    expect(named).toContain(JSON.stringify({ event: "renewal_stop_skipped", code: "founder_names_account" }));
    expect(cancels(plain)).toBe(0);
  });

  it("checks and stores a subscription sent beside it that the Worker had no row for, unlinked, then cancels it", async () => {
    const me = await buyer();
    const pro = purchaseToken();
    play.answers.set(pro, subscription());
    await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
    const stored = await row(pro);
    expect(stored?.product_id).toBe("code_pro");
    // Presenting a token is not owning it, so the row is stored without an account.
    expect(stored?.account_id).toBeNull();
    expect(cancels(pro)).toBe(1);
  });

  it("also ends an on hold or paused subscription, which would charge later", async () => {
    for (const state of ["SUBSCRIPTION_STATE_ON_HOLD", "SUBSCRIPTION_STATE_PAUSED"]) {
      const me = await buyer();
      const pro = await subscribed(subscription({ state, obfuscated: me.obfuscated }), me.session);
      await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
      expect(cancels(pro), state).toBe(1);
    }
  });

  it("never cancels before the Founder purchase is bought: pending first, cancelled once Play says paid (negative)", async () => {
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    const { token, res } = await founder(product(2, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
    expect(res.status).toBe(200);
    expect(cancels()).toBe(0);
    await cronFor(pro, Date.now() + 1_000);
    expect(cancels()).toBe(0);
    expect((await row(pro))?.play_state).toBe("active");
    // Paid at the counter: the Founder row's own check acknowledges it and marks; the next run cancels.
    play.answers.set(token, product(0, { obfuscated: me.obfuscated }));
    await cronFor(token, Date.now() + 2_000);
    expect(await row(token)).toMatchObject({ play_state: "active", acknowledged: 1 });
    await cronFor(pro, Date.now() + 3_000);
    expect(cancels(pro)).toBe(1);
  });

  it("cancels nothing for a test Founder purchase refused on prod (negative)", async () => {
    const saved = env.ENVIRONMENT;
    setEnvironment("prod");
    try {
      const me = await buyer();
      const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
      const { res } = await founder(product(0, { test: true, obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
      expect(res.status).toBe(422);
      expect(cancels()).toBe(0);
      expect((await row(pro))?.renewal_stop_for).toBeNull();
    } finally {
      setEnvironment(saved);
    }
  });

  it("logs a refused cancel (permission missing), keeps the subscription renewing, and retries it (negative)", async () => {
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    play.cancelStatus = 403;
    const before = Date.now();
    const lines = await captureLogs(async () => {
      const { res } = await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
      expect(res.status).toBe(200);
    });
    expect(lines).toContain(JSON.stringify({ event: "renewal_stop_failed", code: "permission", status: 403, failures: 1 }));
    expect(lines).toContain(JSON.stringify({ event: "play_failed", code: "play_cancel_permission", status: 403 }));
    const failed = await row(pro);
    expect(failed).toMatchObject({ play_state: "active", renewal_stop_failures: 1 });
    expect(failed!.next_check_at).toBeGreaterThanOrEqual(before + renewalRetry(1));
    // The phone's own daily check of the subscription never moves the retry later.
    await verify(google, { productId: "code_pro", purchaseToken: pro, session: me.session });
    expect((await row(pro))!.next_check_at).toBe(failed!.next_check_at);
    // Still refused: the wait doubles. Then granted: cancelled and the count resets.
    await cronFor(pro, Date.now() + renewalRetry(1));
    expect((await row(pro))?.renewal_stop_failures).toBe(2);
    play.cancelStatus = undefined;
    await cronFor(pro, Date.now() + renewalRetry(2));
    expect(await row(pro)).toMatchObject({ renewal_stop_failures: 0, play_state: "active" });
    expect(cancels(pro)).toBe(3);
    await cronFor(pro, Date.now() + renewalRetry(2) + RENEWAL_CONFIRM_MS);
    expect((await row(pro))?.play_state).toBe("canceled");
  });

  it("keeps asking while Play took the cancel but still shows the renewal, and cancels again (idempotent)", async () => {
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    play.cancelLags = true;
    await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
    await cronFor(pro, Date.now() + RENEWAL_CONFIRM_MS);
    expect(cancels(pro)).toBe(2);
    play.cancelLags = false;
    await cronFor(pro, Date.now() + 2 * RENEWAL_CONFIRM_MS);
    await cronFor(pro, Date.now() + 3 * RENEWAL_CONFIRM_MS);
    expect((await row(pro))?.play_state).toBe("canceled");
    expect(cancels(pro)).toBe(3);
  });

  it("never calls cancel for a subscription already cancelled (negative)", async () => {
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    play.answers.set(pro, subscription({ state: "SUBSCRIPTION_STATE_CANCELED", obfuscated: me.obfuscated }));
    await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
    expect(cancels()).toBe(0);
    expect((await row(pro))?.play_state).toBe("canceled");
  });

  it("retries when Play cannot be reached, never ending Pro on the way (negative)", async () => {
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    play.cancelStatus = 503;
    await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
    expect((await row(pro))?.renewal_stop_failures).toBe(1);
    play.cancelStatus = undefined;
    play.status = 500;
    const lines = await captureLogs(() => cronFor(pro, Date.now() + renewalRetry(1)));
    expect(lines).toContain(JSON.stringify({ event: "renewal_stop_failed", code: "play_unavailable", status: 500, failures: 2 }));
    expect(await row(pro)).toMatchObject({ play_state: "active", renewal_stop_failures: 2 });
    play.status = undefined;
    await cronFor(pro, Date.now() + renewalRetry(2));
    expect(cancels(pro)).toBe(2);
  });

  it("never cancels a subscription of a different account, sent beside it or not (negative)", async () => {
    const owner = await buyer();
    const other = await buyer();
    const pro = await subscribed(subscription({ obfuscated: owner.obfuscated }), owner.session);
    const { res } = await founder(product(0, { obfuscated: other.obfuscated }), { session: other.session, replaces: pro });
    expect(res.status).toBe(200);
    expect(cancels()).toBe(0);
    expect((await row(pro))?.renewal_stop_for).toBeNull();
  });

  it("never cancels an unlinked subscription Play names another account on, and drops the mark (negative)", async () => {
    const other = await buyer();
    const me = await buyer();
    // Bought by another account and never verified signed in: the row is unlinked.
    const pro = await subscribed(subscription({ obfuscated: other.obfuscated }));
    const lines = await captureLogs(async () => {
      await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
    });
    expect(cancels()).toBe(0);
    expect(lines).toContain(JSON.stringify({ event: "renewal_stop_dropped", code: "other_account" }));
    expect((await row(pro))?.renewal_stop_for).toBeNull();
  });

  it("restarts nothing when the Founder licence is refunded, and stops retrying a cancel still due (negative)", async () => {
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    play.cancelStatus = 403;
    const { token } = await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
    expect(cancels(pro)).toBe(1);
    play.voided = [token];
    await revokeVoided(env, Date.now());
    expect((await row(token))?.play_state).toBe("revoked");
    play.cancelStatus = undefined;
    play.calls.length = 0;
    const lines = await captureLogs(() => cronFor(pro, Date.now() + renewalRetry(1)));
    expect(lines).toContain(JSON.stringify({ event: "renewal_stop_dropped", code: "founder_ended" }));
    // No cancel; since the row's own re-check runs in the same pass (a GET, and the mock's acknowledgement).
    expect(cancels()).toBe(0);
    expect(await row(pro)).toMatchObject({ play_state: "active", renewal_stop_for: null });
  });

  it("refuses `replaces` on anything but a Founder purchase (negative)", async () => {
    const pro = await subscribed(subscription());
    const token = purchaseToken();
    play.answers.set(token, subscription());
    const res = await verify(google, { productId: "code_pro", purchaseToken: token, replaces: pro });
    expect(res.status).toBe(400);
    expect(cancels()).toBe(0);
  });
});
