// A Founder refund end to end. A refunded or revoked
// Founder licence returns its slot before the end date and the refunded buyer loses Founder; nothing fails or errors.
// Every buy and every refund runs through the real paths: `POST /v1/purchases/verify`, the Cron's re-check
// (`recheckDue`) and the Cron's daily voided list (`runPurchaseChecks` at VOIDED_HOUR, `applyVoided`). The Worker
// uses no real-time notifications: a refund reaches it as Play's answer `purchaseState` 1 at a
// re-check (the Cron's, or `POST /v1/purchases/verify` when the app checks again) or as an entry in the voided list. The other 499 kept
// licences are seeded as plain `founder_sales` rows (other buyers); no test writes `voided_at` or `closes_offer` itself.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { parseKeyring } from "../src/crypto/keyring";
import { planFor } from "../src/devices/plan";
import { recheckDue, runPurchaseChecks, VOIDED_HOUR } from "../src/purchases/cron";
import { clearFounderCache, FOUNDER_CACHE_MS, founderAnswer } from "../src/purchases/founder";
import { clearPlayCache } from "../src/purchases/play";
import { clearStatementCache } from "../src/purchases/statement";
import { FOUNDER_LIMIT, obfuscatedAccountId } from "../src/purchases/store";
import { signIn } from "./accounts";
import { api, captureLogs } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { openStatement, type PlayMock, product, purchaseToken, servePlay, setEnvironment, sha256Url, subscription, verify } from "./play";

let google: Google;
let play: PlayMock;
const configuredEnd = env.FOUNDER_ENDS_AT;
/** Every response and every log line the test saw, checked after each test. */
let statuses: number[];
let logs: string[];
/** Purchase tokens, token hashes and account IDs that must never appear in a log line. */
let secrets: string[];
/** When [closedWith] read the counter: two cache windows back, so the route's read at now is a fresh one. */
let firstRead = 0;

const DAY = 86_400_000;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(async () => {
  clearJwksCache();
  clearPlayCache();
  clearStatementCache();
  clearFounderCache();
  serveGoogle(google);
  play = servePlay(google);
  await env.DB.prepare("DELETE FROM founder_sales").run();
  await env.DB.prepare("DELETE FROM purchases").run();
  // The window is open for 30 days from now, so the test does not depend on the release's real end date.
  setEnd(Date.now() + 30 * DAY);
  statuses = [];
  logs = [];
  secrets = [];
});

afterEach(() => {
  (env as { FOUNDER_ENDS_AT: string }).FOUNDER_ENDS_AT = configuredEnd;
  clearFounderCache();
  vi.restoreAllMocks();
  // No step answered a 5xx and no log line carries a purchase token, its hash or an account.
  expect(statuses.filter((s) => s >= 500)).toEqual([]);
  for (const line of logs) {
    for (const secret of secrets) {
      expect(line).not.toContain(secret);
    }
    expect(line).not.toContain("cron_failed");
  }
});

function setEnd(endsAt: number): void {
  (env as { FOUNDER_ENDS_AT: string }).FOUNDER_ENDS_AT = String(endsAt);
}

function sealKeys() {
  const keys = parseKeyring(env.SEAL_KEY);
  expect(keys).not.toBeNull();
  return keys!;
}

/** Runs [step] with its log lines kept for the check after each test. */
async function logged<T>(step: () => Promise<T>): Promise<T> {
  let out: T | undefined;
  logs.push(...(await captureLogs(async () => {
    out = await step();
  })));
  return out as T;
}

/** The other buyers: [n] kept licences already sold (seed rows, never voided by the test). */
async function othersKept(n: number): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < n; i++) {
    statements.push(env.DB.prepare("INSERT INTO founder_sales (token_hash, sold_at) VALUES (?, ?)").bind(`other-${i}`, 1_800_000_000_000 + i));
  }
  for (let i = 0; i < statements.length; i += 100) {
    await env.DB.batch(statements.slice(i, i + 100));
  }
}

interface Buyer {
  session: string;
  accountId: string;
  obfuscated: string;
}

async function buyer(): Promise<Buyer> {
  const { session, accountId } = await logged(() => signIn(google, `founder-refund-${crypto.randomUUID()}`));
  const obfuscated = await obfuscatedAccountId(accountId);
  secrets.push(accountId, obfuscated);
  return { session, accountId, obfuscated };
}

async function remember(token: string): Promise<string> {
  const hash = await sha256Url(token);
  secrets.push(token, hash);
  return hash;
}

/** `POST /v1/purchases/verify` with Play answering [answer] for [token]; answers the opened statement. */
async function check(
  token: string,
  answer: Record<string, unknown>,
  productId: "code_founder" | "code_pro",
  who?: Buyer,
  replaces?: string,
): Promise<Record<string, unknown>> {
  play.answers.set(token, answer);
  const res = await logged(() =>
    verify(google, {
      productId,
      purchaseToken: token,
      ...(who !== undefined ? { session: who.session } : {}),
      ...(replaces !== undefined ? { replaces } : {}),
    }),
  );
  statuses.push(res.status);
  expect(res.status).toBe(200);
  return openStatement((await res.json()) as { statement: string; sig: string; kid: string });
}

/** Buys a Founder licence through `POST /v1/purchases/verify` (Play answers purchased): verified, acknowledged, granted. */
async function buyFounder(who: Buyer, replaces?: string, extra: { promoCode?: boolean; test?: boolean } = {}): Promise<string> {
  const token = purchaseToken();
  await remember(token);
  const s = await check(token, product(0, { obfuscated: who.obfuscated, ...extra }), "code_founder", who, replaces);
  expect(s).toMatchObject({ plan: "founder", playState: "active", accountId: who.accountId });
  return token;
}

/** Play now answers that [token]'s one order was refunded or charged back (`purchaseState` 1). */
function playRefunds(token: string, who: Buyer, extra: { promoCode?: boolean; test?: boolean } = {}): void {
  play.answers.set(token, product(1, { acknowledged: true, obfuscated: who.obfuscated, ...extra }));
}

/** The Cron's re-check with only [token]'s row due. */
async function cronRecheck(token: string, at = Date.now()): Promise<void> {
  await env.DB.prepare("UPDATE purchases SET next_check_at = 9000000000000").run();
  await env.DB.prepare("UPDATE purchases SET next_check_at = ? WHERE token_hash = ?").bind(at, await sha256Url(token)).run();
  await logged(() => recheckDue(env, sealKeys(), 10, at));
}

/** The Cron's hourly run at VOIDED_HOUR today, with Play's voided list holding [tokens]. */
async function cronVoided(tokens: string[]): Promise<void> {
  play.voided = tokens;
  const hour = new Date();
  hour.setUTCHours(VOIDED_HOUR, 5, 0, 0);
  // Nothing else is due, so the run applies the list and its own re-checks see only what the list made due.
  await env.DB.prepare("UPDATE purchases SET next_check_at = 9000000000000").run();
  await logged(() => runPurchaseChecks(env, hour.getTime()));
  play.voided = [];
  await env.DB.prepare("DELETE FROM usage_daily WHERE metric = 'voided_read' OR metric LIKE 'voided_page:%'").run();
}

/** `/v1/founder` through the Worker. */
async function founderRoute(): Promise<{ open: boolean; sold: number; limit: number; endsAt: number }> {
  const res = await logged(() => api("/v1/founder"));
  statuses.push(res.status);
  expect(res.status).toBe(200);
  return (await res.json()) as { open: boolean; sold: number; limit: number; endsAt: number };
}

/**
 * The counter as a phone sees it: a copy read [FOUNDER_CACHE_MS] ago still answers its old count, then the route reads
 * again. The first read is placed two windows back so the route's own read (at now) is past the window.
 */
async function counterAfterWindow(expectedBefore: { open: boolean; sold: number }): Promise<{ open: boolean; sold: number }> {
  expect(await founderAnswer(env, firstRead + FOUNDER_CACHE_MS - 1)).toMatchObject(expectedBefore);
  return founderRoute();
}

async function sale(token: string): Promise<{ voided_at: number | null } | null> {
  return env.DB.prepare("SELECT voided_at FROM founder_sales WHERE token_hash = ?").bind(await sha256Url(token)).first();
}

async function playState(token: string): Promise<string | undefined> {
  return (await env.DB.prepare("SELECT play_state FROM purchases WHERE token_hash = ?").bind(await sha256Url(token)).first<{ play_state: string }>())
    ?.play_state;
}

async function kept(): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM founder_sales WHERE voided_at IS NULL").first<{ n: number }>())?.n ?? -1;
}

/** 499 others plus [who]'s licence bought through `POST /v1/purchases/verify`: 500 kept, the offer closed; the copy read two windows back. */
async function closedWith(who: Buyer, replaces?: string): Promise<string> {
  await othersKept(FOUNDER_LIMIT - 1);
  const token = await buyFounder(who, replaces);
  expect(await kept()).toBe(FOUNDER_LIMIT);
  clearFounderCache();
  firstRead = Date.now() - 2 * FOUNDER_CACHE_MS;
  expect(await founderAnswer(env, firstRead)).toMatchObject({ open: false, sold: 500 });
  return token;
}

/** A new buyer takes the freed slot: verified, granted, counted, and the offer is closed again at 500. */
async function nextBuyerCloses(): Promise<void> {
  const next = await buyer();
  const token = await buyFounder(next);
  expect(await sale(token)).toMatchObject({ voided_at: null });
  expect(await planFor(env, next.accountId, Date.now())).toBe("pro");
  expect(await kept()).toBe(FOUNDER_LIMIT);
  clearFounderCache();
  expect(await founderRoute()).toMatchObject({ open: false, sold: 500, limit: 500 });
}

describe("Founder refund: a refund returns its slot", () => {
  it("1. a refund Play answers at a re-check: the buyer is back on Pro, the offer reopens at 499, the next buyer closes it", async () => {
    const a = await buyer();
    // The buyer had Pro; the Founder purchase replaces it (cancels the renewal, the paid period stays).
    const pro = purchaseToken();
    await remember(pro);
    await check(pro, subscription({ obfuscated: a.obfuscated, acknowledged: true }), "code_pro", a);
    const founder = await closedWith(a, pro);

    playRefunds(founder, a);
    await cronRecheck(founder);
    expect(await playState(founder)).toBe("revoked");
    expect(await sale(founder)).toMatchObject({ voided_at: expect.any(Number) });
    // Founder is gone; the Pro period already paid still runs (nothing restarts), so the account is Pro as it was.
    expect(await planFor(env, a.accountId, Date.now())).toBe("pro");
    expect(await playState(pro)).not.toBe("revoked");
    // The phone's own check of the refunded licence answers it revoked, never Founder.
    const again = await check(founder, product(1, { acknowledged: true, obfuscated: a.obfuscated }), "code_founder", a);
    expect(again).toMatchObject({ plan: "free", playState: "revoked" });

    expect(await counterAfterWindow({ open: false, sold: 500 })).toMatchObject({ open: true, sold: 499, limit: 500 });
    await nextBuyerCloses();
  });

  it("1b. the same refund seen first by the phone's own check (POST /v1/purchases/verify): Founder lost, slot returned", async () => {
    const a = await buyer();
    const founder = await closedWith(a);
    playRefunds(founder, a);
    const s = await check(founder, product(1, { acknowledged: true, obfuscated: a.obfuscated }), "code_founder", a);
    expect(s).toMatchObject({ plan: "free", playState: "revoked" });
    expect(await planFor(env, a.accountId, Date.now())).toBe("free");
    expect(await counterAfterWindow({ open: false, sold: 500 })).toMatchObject({ open: true, sold: 499 });
    await nextBuyerCloses();
  });

  it("2. the same through the daily voided list in the Cron: Free again, 499 open, the next buyer closes it", async () => {
    const a = await buyer();
    const founder = await closedWith(a);
    await cronVoided([founder]);
    expect(await playState(founder)).toBe("revoked");
    expect(await sale(founder)).toMatchObject({ voided_at: expect.any(Number) });
    expect(await planFor(env, a.accountId, Date.now())).toBe("free");
    expect(await counterAfterWindow({ open: false, sold: 500 })).toMatchObject({ open: true, sold: 499 });
    await nextBuyerCloses();
  });

  it("3. one refund notified twice frees the slot once: re-check then voided list, re-check twice, voided list twice", async () => {
    const a = await buyer();
    const founder = await closedWith(a);
    playRefunds(founder, a);
    await cronRecheck(founder);
    const first = (await sale(founder))?.voided_at;
    expect(first).toEqual(expect.any(Number));
    expect(await kept()).toBe(499);

    // The re-check again (the row is revoked, so the Cron no longer picks it; the phone's check is the second notice).
    await cronRecheck(founder, Date.now() + 1_000);
    await check(founder, product(1, { acknowledged: true, obfuscated: a.obfuscated }), "code_founder", a);
    // Then the voided list names it, twice on two days' reads.
    await cronVoided([founder]);
    await cronVoided([founder]);
    expect((await sale(founder))?.voided_at).toBe(first);
    expect(await playState(founder)).toBe("revoked");
    expect(await kept()).toBe(499);
    clearFounderCache();
    expect(await founderRoute()).toMatchObject({ open: true, sold: 499 });

    // The other order: a second buyer refunded by the voided list first, then Play's answer at a re-check.
    const b = await buyer();
    const other = await buyFounder(b);
    expect(await kept()).toBe(500);
    await cronVoided([other]);
    const voidedAt = (await sale(other))?.voided_at;
    playRefunds(other, b);
    await cronRecheck(other, Date.now() + 2_000);
    await check(other, product(1, { acknowledged: true, obfuscated: b.obfuscated }), "code_founder", b);
    expect((await sale(other))?.voided_at).toBe(voidedAt);
    expect(await kept()).toBe(499);
  });

  it("4. the refunded buyer buys Founder again with a new token: granted and counted once", async () => {
    const a = await buyer();
    const first = await closedWith(a);
    await cronVoided([first]);
    expect(await kept()).toBe(499);

    const second = await buyFounder(a);
    expect(second).not.toBe(first);
    expect(await planFor(env, a.accountId, Date.now())).toBe("pro");
    expect(await kept()).toBe(500);
    // Checked again by the phone and by the Cron: still one sale.
    await check(second, product(0, { acknowledged: true, obfuscated: a.obfuscated }), "code_founder", a);
    await cronRecheck(second);
    expect(await kept()).toBe(500);
    expect(await sale(second)).toMatchObject({ voided_at: null });
    expect(await sale(first)).toMatchObject({ voided_at: expect.any(Number) });
    clearFounderCache();
    expect(await founderRoute()).toMatchObject({ open: false, sold: 500 });
  });

  it("5. a refund after the end date: the offer stays closed, the end date never moves, the buyer loses Founder", async () => {
    const a = await buyer();
    await othersKept(FOUNDER_LIMIT - 1);
    const founder = await buyFounder(a);
    const end = Date.now() - 1_000;
    setEnd(end);
    clearFounderCache();
    expect(await founderRoute()).toMatchObject({ open: false, sold: 500, endsAt: end });

    playRefunds(founder, a);
    await cronRecheck(founder);
    expect(await planFor(env, a.accountId, Date.now())).toBe("free");
    expect(await kept()).toBe(499);
    clearFounderCache();
    expect(await founderRoute()).toMatchObject({ open: false, sold: 499, endsAt: end });
    // Fewer than 500 and still closed, also later.
    expect(await founderAnswer(env, Date.now() + 10 * FOUNDER_CACHE_MS)).toMatchObject({ open: false, endsAt: end });
  });

  it("6. a refund of a promo-code or test Founder licence (no founder_sales row): count unchanged, nothing errors", async () => {
    await othersKept(FOUNDER_LIMIT);
    const p = await buyer();
    const promo = await buyFounder(p, undefined, { promoCode: true });
    const t = await buyer();
    const test = await buyFounder(t, undefined, { test: true });
    expect(await sale(promo)).toBeNull();
    expect(await sale(test)).toBeNull();
    expect(await kept()).toBe(500);

    playRefunds(promo, p, { promoCode: true });
    await cronRecheck(promo);
    playRefunds(test, t, { test: true });
    const s = await check(test, product(1, { acknowledged: true, obfuscated: t.obfuscated, test: true }), "code_founder", t);
    expect(s).toMatchObject({ plan: "free", playState: "revoked" });
    await cronVoided([promo, test]);
    expect(await playState(promo)).toBe("revoked");
    expect(await playState(test)).toBe("revoked");
    expect(await planFor(env, p.accountId, Date.now())).toBe("free");
    expect(await planFor(env, t.accountId, Date.now())).toBe("free");
    expect(await sale(promo)).toBeNull();
    expect(await sale(test)).toBeNull();
    expect(await kept()).toBe(500);
    clearFounderCache();
    expect(await founderRoute()).toMatchObject({ open: false, sold: 500 });
  });

  it("6b. in prod: a promo Founder refund leaves the count alone; a test Founder's refund is refused with its own code, never a 5xx", async () => {
    await othersKept(FOUNDER_LIMIT - 1);
    const p = await buyer();
    const promo = await buyFounder(p, undefined, { promoCode: true });
    const t = await buyer();
    const test = purchaseToken();
    await remember(test);
    setEnvironment("prod");
    try {
      playRefunds(promo, p, { promoCode: true });
      await cronRecheck(promo);
      expect(await playState(promo)).toBe("revoked");
      // A licence tester's purchase grants nothing in prod: `POST /v1/purchases/verify` answers test_purchase, stores nothing.
      play.answers.set(test, product(1, { acknowledged: true, obfuscated: t.obfuscated, test: true }));
      const res = await logged(() => verify(google, { productId: "code_founder", purchaseToken: test, session: t.session }));
      statuses.push(res.status);
      expect(res.status).toBeLessThan(500);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("test_purchase");
      await cronVoided([promo, test]);
      expect(await sale(promo)).toBeNull();
      expect(await sale(test)).toBeNull();
      expect(await kept()).toBe(499);
      expect(await planFor(env, p.accountId, Date.now())).toBe("free");
      expect(await planFor(env, t.accountId, Date.now())).toBe("free");
      clearFounderCache();
      expect(await founderRoute()).toMatchObject({ open: true, sold: 499 });
    } finally {
      setEnvironment("staging");
    }
  });

  it("7. a Pro subscription refund does not touch the Founder counter", async () => {
    await othersKept(FOUNDER_LIMIT);
    const a = await buyer();
    const pro = purchaseToken();
    await remember(pro);
    await check(pro, subscription({ obfuscated: a.obfuscated, acknowledged: true }), "code_pro", a);
    // Refunded and revoked in Play: the voided entry makes the row due and Play's own state ends it.
    play.answers.set(pro, subscription({ state: "SUBSCRIPTION_STATE_EXPIRED", expiry: Date.now() - 1_000, obfuscated: a.obfuscated, acknowledged: true }));
    await cronVoided([pro]);
    expect(await playState(pro)).toBe("expired");
    expect(await planFor(env, a.accountId, Date.now())).toBe("free");
    expect(await kept()).toBe(500);
    clearFounderCache();
    expect(await founderRoute()).toMatchObject({ open: false, sold: 500 });
  });

  it("8. a voided list that names tokens the Worker never saw, beside a real refund, answers nothing wrong", async () => {
    const a = await buyer();
    const founder = await closedWith(a);
    const stranger = purchaseToken();
    await remember(stranger);
    await cronVoided([stranger, founder, stranger]);
    expect(await kept()).toBe(499);
  });
});
