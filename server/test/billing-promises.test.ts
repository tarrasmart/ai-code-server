// What the Worker tells the phone about money must be true. A Founder statement says whether the Worker is really
// stopping the Pro renewal beside it; a Founder purchase only ends a renewal the same Google account pays for; a phone
// can ask whether a stored purchase is still live before it takes an empty answer from Play as its end; a lapsed
// subscription is still asked daily so a return through the Play Store is acknowledged; the voided read covers a gap
// of failed days; a Founder purchase past the 500 or the end date is refused so Play refunds it, with an alert at 490,
// unless Play already answers it acknowledged (granted, counted and alerted), and two verifies of one new purchase at once both grant;
// and the account's statement is never older than the one the phones hold after a refund.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { parseKeyring } from "../src/crypto/keyring";
import { recheckDue, runPurchaseChecks, VOIDED_HOUR } from "../src/purchases/cron";
import { clearFounderCache, FOUNDER_ALERT_AT, founderClosedFor } from "../src/purchases/founder";
import { clearPlayCache } from "../src/purchases/play";
import { RENEWAL_CONFIRM_MS } from "../src/purchases/renewal-stop";
import { DAY_MS, fromProduct, RETENTION_MS } from "../src/purchases/state";
import { clearStatementCache } from "../src/purchases/statement";
import { FOUNDER_CLAIM_REPAIR_MS, obfuscatedAccountId, type PurchaseRow } from "../src/purchases/store";
import { nextIp, readyDevice, signIn } from "./accounts";
import { api, captureLogs } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { markVoidedRead, openStatement, type PlayMock, product, purchaseToken, servePlay, sha256Url, subscription, verify } from "./play";

let google: Google;
let play: PlayMock;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  clearPlayCache();
  clearStatementCache();
  clearFounderCache();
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
  const { session, accountId } = await signIn(google, `billing-promises-${crypto.randomUUID()}`);
  return { session, accountId, obfuscated: await obfuscatedAccountId(accountId) };
}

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

async function statementOf(res: Response): Promise<Record<string, unknown>> {
  expect(res.status).toBe(200);
  return openStatement((await res.json()) as Signed);
}

async function cronFor(token: string, at: number): Promise<void> {
  await env.DB.prepare("UPDATE purchases SET next_check_at = 9000000000000").run();
  await env.DB.prepare("UPDATE purchases SET next_check_at = ? WHERE token_hash = ?").bind(at, await sha256Url(token)).run();
  await recheckDue(env, sealKeys(), 10, at);
}

describe("the Founder statement says whether the renewal beside it is being stopped", () => {
  it("answers renewal stopping when the Worker cancels the subscription the phone sent", async () => {
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    play.cancelLags = true;
    const { res } = await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
    expect(await statementOf(res)).toMatchObject({ plan: "founder", renewal: "stopping" });
    expect(cancels(pro)).toBe(1);
  });

  it("answers renewal skipped when the subscription names an account and the Founder purchase was made signed out", async () => {
    const owner = await buyer();
    const pro = await subscribed(subscription({ obfuscated: owner.obfuscated }), owner.session);
    const { res } = await founder(product(0), { replaces: pro });
    expect(await statementOf(res)).toMatchObject({ plan: "founder", renewal: "skipped" });
    expect(cancels()).toBe(0);
  });

  it("answers renewal skipped when the Founder purchase was made signed in to another account", async () => {
    const owner = await buyer();
    const other = await buyer();
    const pro = await subscribed(subscription({ obfuscated: owner.obfuscated }), owner.session);
    const { res } = await founder(product(0, { obfuscated: other.obfuscated }), { session: other.session, replaces: pro });
    expect(await statementOf(res)).toMatchObject({ plan: "founder", renewal: "skipped" });
    expect(cancels()).toBe(0);
  });

  it("stops the renewal of a subscription linked again to a remade account although Play kept the deleted account's ID", async () => {
    const deleted = await buyer();
    const me = await buyer();
    // Bought under the deleted account; the row linked again to the new account of the same Google account.
    const pro = await subscribed(subscription({ obfuscated: deleted.obfuscated }));
    await env.DB.prepare("UPDATE purchases SET account_id = ? WHERE token_hash = ?").bind(me.accountId, await sha256Url(pro)).run();
    play.cancelLags = true;
    const { res } = await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
    expect(await statementOf(res)).toMatchObject({ plan: "founder", renewal: "stopping" });
    expect(cancels(pro)).toBe(1);
  });

  it("answers renewal none when no subscription was sent and none is marked, and none once Play shows it off", async () => {
    const plain = await founder(product(0));
    expect(await statementOf(plain.res)).toMatchObject({ plan: "founder", renewal: "none" });
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    const { token } = await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
    // The cancel went through; once the Cron's next step sees Play show it cancelled, the licence's check says none.
    await cronFor(pro, Date.now() + RENEWAL_CONFIRM_MS);
    expect((await row(pro))?.play_state).toBe("canceled");
    play.answers.set(token, product(0, { obfuscated: me.obfuscated, acknowledged: true }));
    const again = await verify(google, { productId: "code_founder", purchaseToken: token, session: me.session, replaces: pro });
    expect(await statementOf(again)).toMatchObject({ renewal: "none" });
  });

  it("stops saying stopping once the cancel failed three times in a row (negative)", async () => {
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    play.cancelStatus = 403;
    const { token } = await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
    await env.DB.prepare("UPDATE purchases SET renewal_stop_failures = 3 WHERE token_hash = ?").bind(await sha256Url(pro)).run();
    play.answers.set(token, product(0, { obfuscated: me.obfuscated, acknowledged: true }));
    const again = await verify(google, { productId: "code_founder", purchaseToken: token, session: me.session, replaces: pro });
    expect(await statementOf(again)).toMatchObject({ renewal: "skipped" });
  });

  it("puts no renewal field on a Pro statement (negative)", async () => {
    const token = purchaseToken();
    play.answers.set(token, subscription());
    const statement = await statementOf(await verify(google, { productId: "code_pro", purchaseToken: token }));
    expect(statement).not.toHaveProperty("renewal");
  });
});

describe("a Founder purchase ends only the renewal the same Google account pays", () => {
  it("never cancels a subscription of the same account that the buying phone did not send (negative)", async () => {
    const me = await buyer();
    // Paid by another phone's Google account under the same AI Code account.
    const elsewhere = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    const { res } = await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session });
    expect(await statementOf(res)).toMatchObject({ plan: "founder", renewal: "none" });
    expect(cancels()).toBe(0);
    expect((await row(elsewhere))?.renewal_stop_for).toBeNull();
  });

  it("never marks it later when the pending Founder purchase is paid (negative)", async () => {
    const me = await buyer();
    const elsewhere = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    const { token } = await founder(product(2, { obfuscated: me.obfuscated }), { session: me.session });
    play.answers.set(token, product(0, { obfuscated: me.obfuscated }));
    await cronFor(token, Date.now() + 1_000);
    expect((await row(token))?.play_state).toBe("active");
    await cronFor(elsewhere, Date.now() + 2_000);
    expect(cancels()).toBe(0);
    expect((await row(elsewhere))?.renewal_stop_for).toBeNull();
  });
});

async function askState(tokenHash: unknown, ip = nextIp()): Promise<Response> {
  return api("/v1/purchases/state", {
    method: "POST",
    headers: { "CF-Connecting-IP": ip, "Content-Type": "application/json" },
    body: JSON.stringify({ tokenHash }),
  });
}

describe("POST /v1/purchases/state answers the plan a stored purchase grants, without asking Play", () => {
  it("answers pro for a live subscription, founder for a live licence and free for an ended or unknown one", async () => {
    const pro = await subscribed(subscription());
    const licence = (await founder(product(0))).token;
    const ended = await subscribed(subscription({ state: "SUBSCRIPTION_STATE_EXPIRED", expiry: Date.now() - DAY_MS }));
    play.calls.length = 0;
    for (const [token, plan] of [
      [pro, "pro"],
      [licence, "founder"],
      [ended, "free"],
      [purchaseToken(), "free"],
    ] as const) {
      const res = await askState(await sha256Url(token));
      expect(res.status, plan).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toEqual({ plan });
    }
    expect(play.calls).toEqual([]);
  });

  it("refuses a body without a token hash of the right shape (negative)", async () => {
    for (const bad of [undefined, "", "short", 42, "a".repeat(44), "has space".padEnd(43, "x")]) {
      expect((await askState(bad)).status).toBe(400);
    }
  });

  it("is rate limited per address and per stored hash (negative)", async () => {
    const pro = await subscribed(subscription());
    const hash = await sha256Url(pro);
    const ip = nextIp();
    let last = 200;
    for (let i = 0; i < 61; i++) {
      last = (await askState(await sha256Url(purchaseToken()), ip)).status;
    }
    expect(last).toBe(429);
    // A hold day of one phone asks 25 times (the first, then hourly); 96 fit four phones on one account.
    for (let i = 0; i < 96; i++) {
      expect((await askState(hash)).status).toBe(200);
    }
    expect((await askState(hash)).status).toBe(429);
  });
});

describe("a lapsed subscription is still asked daily for its 30 days", () => {
  it("asks Play again a day after it expired and acknowledges it once it is live again", async () => {
    const pro = await subscribed(subscription({ state: "SUBSCRIPTION_STATE_EXPIRED", expiry: Date.now() - DAY_MS }));
    const lapsed = await row(pro);
    expect(lapsed?.play_state).toBe("expired");
    expect(lapsed!.next_check_at).toBeLessThanOrEqual(Date.now() + DAY_MS);
    // The subscriber returns through the Play Store: Play answers the same token live and unacknowledged.
    play.answers.set(pro, subscription());
    play.calls.length = 0;
    const at = Date.now() + DAY_MS;
    await env.DB.prepare("UPDATE purchases SET next_check_at = 9000000000000 WHERE token_hash <> ?").bind(await sha256Url(pro)).run();
    await recheckDue(env, sealKeys(), 10, at);
    expect((await row(pro))?.play_state).toBe("active");
    expect(play.calls.filter((c) => c.url.endsWith(":acknowledge")).length).toBe(1);
  });

  it("never asks again once its retention ended, nor about a token Play no longer knows (negative)", async () => {
    const pro = await subscribed(subscription({ state: "SUBSCRIPTION_STATE_EXPIRED", expiry: Date.now() - DAY_MS }));
    await env.DB.prepare("UPDATE purchases SET next_check_at = 9000000000000 WHERE token_hash <> ?").bind(await sha256Url(pro)).run();
    play.calls.length = 0;
    await recheckDue(env, sealKeys(), 10, Date.now() + RETENTION_MS + DAY_MS);
    expect(play.calls).toEqual([]);
    const gone = await subscribed(subscription());
    play.answers.delete(gone);
    await cronFor(gone, Date.now() + 1_000);
    const ended = await row(gone);
    expect(ended?.play_state).toBe("expired");
    expect(ended!.next_check_at).toBeGreaterThan(Date.now() + 29 * DAY_MS);
  });
});

/** Today (UTC) at `hour`:04. */
function at(hour: number, base = Date.now()): number {
  const d = new Date(base);
  d.setUTCHours(hour, 4, 0, 0);
  return d.getTime();
}

describe("the voided read covers a gap of failed days", () => {
  it("applies a void six days old when the last complete read was ten days ago", async () => {
    await env.DB.prepare("DELETE FROM usage_daily WHERE metric IN ('voided_read', 'voided_upto') OR metric LIKE 'voided_page:%'").run();
    const now = at((VOIDED_HOUR + 5) % 24);
    const tenDays = now - 10 * DAY_MS;
    await env.DB
      .prepare("INSERT INTO usage_daily (day, metric, value) VALUES (?, 'voided_upto', ?)")
      .bind(new Date(tenDays).toISOString().slice(0, 10), tenDays)
      .run();
    const token = purchaseToken();
    play.answers.set(token, product(0, { acknowledged: true }));
    expect((await verify(google, { productId: "code_founder", purchaseToken: token })).status).toBe(200);
    play.voided = [token];
    play.voidedAt = new Map([[token, now - 6 * DAY_MS]]);
    await runPurchaseChecks(env, now);
    expect((await row(token))?.play_state).toBe("revoked");
    const starts = play.calls.filter((c) => c.url.includes("/purchases/voidedpurchases")).map((c) => Number(new URL(c.url).searchParams.get("startTime")));
    expect(Math.min(...starts)).toBeLessThanOrEqual(tenDays);
    expect(Math.min(...starts)).toBeGreaterThanOrEqual(now - 30 * DAY_MS);
  });
});

describe("a Founder purchase past the 500 or the end date is refused so Play refunds it", () => {
  const configuredEnd = env.FOUNDER_ENDS_AT;
  afterEach(() => {
    (env as { FOUNDER_ENDS_AT: string }).FOUNDER_ENDS_AT = configuredEnd;
  });

  async function fillSales(n: number): Promise<void> {
    await env.DB.prepare("DELETE FROM founder_sales").run();
    const statements = Array.from({ length: n }, (_, i) => env.DB.prepare("INSERT INTO founder_sales (token_hash, sold_at) VALUES (?, ?)").bind(`filled-${i}`, Date.now()));
    for (let i = 0; i < statements.length; i += 90) {
      await env.DB.batch(statements.slice(i, i + 90));
    }
  }

  it("refuses the 501st licence with founder_closed, never acknowledged, granted or counted", async () => {
    await fillSales(500);
    const lines: string[] = [];
    let res: Response | undefined;
    let token = "";
    lines.push(
      ...(await captureLogs(async () => {
        ({ token, res } = await founder(product(0)));
      })),
    );
    expect(res!.status).toBe(422);
    expect(await res!.json()).toMatchObject({ error: { code: "founder_closed" } });
    expect(play.calls.filter((c) => c.url.endsWith(":acknowledge"))).toEqual([]);
    expect(await row(token)).toBeNull();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM founder_sales").first<{ n: number }>())?.n).toBe(500);
    expect(lines).toContain(JSON.stringify({ event: "founder_closed_refused", code: "sold_out" }));
  });

  it("grants the 500th, and gives a refunded licence's slot back", async () => {
    await fillSales(499);
    expect((await founder(product(0))).res.status).toBe(200);
    expect((await founder(product(0))).res.status).toBe(422);
    await env.DB.prepare("UPDATE founder_sales SET voided_at = ? WHERE token_hash = 'filled-0'").bind(Date.now()).run();
    expect((await founder(product(0))).res.status).toBe(200);
  });

  it("refuses a licence bought after the end date, and keeps one bought before it but checked after", async () => {
    await fillSales(0);
    const endsAt = Date.now() - 60_000;
    (env as { FOUNDER_ENDS_AT: string }).FOUNDER_ENDS_AT = String(endsAt);
    expect((await founder(product(0, { boughtAt: endsAt + 1 }))).res.status).toBe(422);
    expect((await founder(product(0, { boughtAt: endsAt - 1 }))).res.status).toBe(200);
  });

  it("refuses a pending licence paid after the 500 were sold, and revokes its row", async () => {
    await fillSales(0);
    const { token } = await founder(product(2));
    expect((await row(token))?.play_state).toBe("pending");
    await fillSales(500);
    play.answers.set(token, product(0));
    play.calls.length = 0;
    await cronFor(token, Date.now() + 1_000);
    expect((await row(token))?.play_state).toBe("revoked");
    expect(play.calls.filter((c) => c.url.endsWith(":acknowledge"))).toEqual([]);
    // The phone asks again before Play's refund: the same answer, never a refund it has not had yet, and no place taken.
    const again = await verify(google, { productId: "code_founder", purchaseToken: token });
    expect(again.status).toBe(422);
    expect(await again.json()).toMatchObject({ error: { code: "founder_closed" } });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM founder_sales WHERE token_hash = ?").bind(await sha256Url(token)).first<{ n: number }>())?.n).toBe(0);
  });

  it("re-checks a licence already counted, and a promo-code licence, without refusing them (negative)", async () => {
    await fillSales(499);
    const { token, res } = await founder(product(0));
    expect(res.status).toBe(200);
    expect((await verify(google, { productId: "code_founder", purchaseToken: token })).status).toBe(200);
    expect((await founder(product(0, { promoCode: true }))).res.status).toBe(200);
  });

  it("opens an ops alert once 490 licences are sold", async () => {
    const get = async () =>
      (await (await api("/v1/ops/quota", { headers: { Authorization: `Bearer ${env.OPS_TOKEN}` } })).json()) as {
        open: boolean;
        alerts: { key: string; kind: string; next: string }[];
      };
    await fillSales(FOUNDER_ALERT_AT - 1);
    expect((await get()).alerts.filter((a) => a.kind === "founder")).toEqual([]);
    await fillSales(FOUNDER_ALERT_AT);
    const body = await get();
    expect(body.open).toBe(true);
    expect(body.alerts).toContainEqual(expect.objectContaining({ kind: "founder", key: `founder:${FOUNDER_ALERT_AT}` }));
    await env.DB.prepare("DELETE FROM founder_sales").run();
  });

  // Two verifies of one new Founder purchase at the same moment (two phones on one Google account, or a
  // request sent twice) must not refuse and revoke the purchase the first call just granted and acknowledged.
  it("answers 200 to two verifies of one new licence sent at once, keeps the row active and counts one sale", async () => {
    await fillSales(0);
    const outcomes: string[] = [];
    for (let i = 0; i < 6; i++) {
      const token = purchaseToken();
      play.answers.set(token, product(0));
      const [a, b] = await Promise.all([
        verify(google, { productId: "code_founder", purchaseToken: token }),
        verify(google, { productId: "code_founder", purchaseToken: token }),
      ]);
      const stored = await row(token);
      play.answers.set(token, product(0, { acknowledged: true }));
      const later = await statementOf(await verify(google, { productId: "code_founder", purchaseToken: token }));
      outcomes.push(`${a.status}/${b.status} row=${stored?.play_state} later=${later.plan}`);
    }
    expect(outcomes).toEqual(Array(6).fill("200/200 row=active later=founder"));
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM founder_sales WHERE voided_at IS NULL").first<{ n: number }>())?.n).toBe(6);
  });

  // A verify that stopped between the claim and its row write left a live sale with no row.
  it("leaves a pending row beside a claimed place when the verify stops before its row write, and the Cron finishes it", async () => {
    await fillSales(0);
    const token = purchaseToken();
    const hash = await sha256Url(token);
    play.answers.set(token, product(0));
    // The row write fails as a D1 error or a stopped Worker would: no purchases row may turn active.
    await env.DB.batch([
      env.DB.prepare("CREATE TRIGGER c423_stop_insert BEFORE INSERT ON purchases WHEN NEW.play_state = 'active' BEGIN SELECT RAISE(ABORT, 'stopped'); END"),
      env.DB.prepare("CREATE TRIGGER c423_stop_update BEFORE UPDATE ON purchases WHEN NEW.play_state = 'active' BEGIN SELECT RAISE(ABORT, 'stopped'); END"),
    ]);
    let status = 0;
    try {
      status = (await verify(google, { productId: "code_founder", purchaseToken: token })).status;
    } finally {
      await env.DB.batch([env.DB.prepare("DROP TRIGGER IF EXISTS c423_stop_insert"), env.DB.prepare("DROP TRIGGER IF EXISTS c423_stop_update")]);
    }
    expect(status).toBeGreaterThanOrEqual(500);
    const sale = await env.DB.prepare("SELECT voided_at FROM founder_sales WHERE token_hash = ?").bind(hash).first<{ voided_at: number | null }>();
    expect(sale).not.toBeNull();
    expect(sale?.voided_at).toBeNull();
    const pending = await row(token);
    expect(pending?.play_state).toBe("pending");
    expect(pending?.account_id).toBeNull();
    expect(pending!.next_check_at).toBeLessThanOrEqual(Date.now() + FOUNDER_CLAIM_REPAIR_MS);
    // The phone never asks again: the Cron asks Play, acknowledges and writes the licence; still one sale.
    await runPurchaseChecks(env, pending!.next_check_at);
    const done = await row(token);
    expect(done?.play_state).toBe("active");
    expect(done?.acknowledged).toBe(1);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM founder_sales WHERE voided_at IS NULL").first<{ n: number }>())?.n).toBe(1);
    // Negative: a refused claim (the 500 stand) writes no pending row.
    await fillSales(500);
    const late = purchaseToken();
    play.answers.set(late, product(0));
    expect((await verify(google, { productId: "code_founder", purchaseToken: late })).status).toBe(422);
    expect(await row(late)).toBeNull();
  });

  // A row the Cron finished before the phone verified again: the subscription the phone sends beside the licence is
  // stopped exactly as when the phone's own retry comes first.
  it("stops the renewal beside a Founder licence the Cron finished before the phone verified again", async () => {
    await fillSales(0);
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    const token = purchaseToken();
    play.answers.set(token, product(0, { obfuscated: me.obfuscated }));
    play.cancelLags = true;
    await env.DB.batch([
      env.DB.prepare("CREATE TRIGGER claim_stop_insert BEFORE INSERT ON purchases WHEN NEW.play_state = 'active' AND NEW.product_id = 'code_founder' BEGIN SELECT RAISE(ABORT, 'stopped'); END"),
      env.DB.prepare("CREATE TRIGGER claim_stop_update BEFORE UPDATE ON purchases WHEN NEW.play_state = 'active' AND NEW.product_id = 'code_founder' BEGIN SELECT RAISE(ABORT, 'stopped'); END"),
    ]);
    let status = 0;
    try {
      status = (await verify(google, { productId: "code_founder", purchaseToken: token, session: me.session, replaces: pro })).status;
    } finally {
      await env.DB.batch([env.DB.prepare("DROP TRIGGER IF EXISTS claim_stop_insert"), env.DB.prepare("DROP TRIGGER IF EXISTS claim_stop_update")]);
    }
    expect(status).toBeGreaterThanOrEqual(500);
    const pending = await row(token);
    expect(pending?.play_state).toBe("pending");
    expect(pending?.claim_open).toBe(1);
    // The phone stays away past the repair time: the Cron asks Play, acknowledges and writes the licence first.
    await markVoidedRead(pending!.next_check_at);
    await runPurchaseChecks(env, pending!.next_check_at);
    const done = await row(token);
    expect(done?.play_state).toBe("active");
    expect(done?.acknowledged).toBe(1);
    expect(done?.claim_open).toBe(1);
    expect(cancels()).toBe(0);
    play.answers.set(token, product(0, { obfuscated: me.obfuscated, acknowledged: true }));
    const again = await verify(google, { productId: "code_founder", purchaseToken: token, session: me.session, replaces: pro });
    expect(await statementOf(again)).toMatchObject({ plan: "founder", renewal: "stopping" });
    expect(cancels(pro)).toBe(1);
    expect((await row(pro))?.renewal_stop_for).toBe(await sha256Url(token));
    expect((await row(token))?.account_id).toBe(me.accountId);
    expect((await row(token))?.claim_open).toBeNull();
    // Negative: once its own verify checked it, a later check of the licence marks and cancels nothing more.
    await env.DB.prepare("UPDATE purchases SET renewal_stop_for = NULL WHERE token_hash = ?").bind(await sha256Url(pro)).run();
    const later = await verify(google, { productId: "code_founder", purchaseToken: token, session: me.session, replaces: pro });
    expect(await statementOf(later)).toMatchObject({ plan: "founder", renewal: "skipped" });
    expect(cancels(pro)).toBe(1);
    expect((await row(pro))?.renewal_stop_for).toBeNull();
  });

  it("closes the claim at the Founder row's own verify once it marks the subscription sent beside it", async () => {
    await fillSales(0);
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    play.cancelLags = true;
    const { token, res } = await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro });
    expect(await statementOf(res)).toMatchObject({ plan: "founder", renewal: "stopping" });
    const written = await row(token);
    expect(written?.play_state).toBe("active");
    expect(written?.claim_open).toBeNull();
    expect(cancels(pro)).toBe(1);
  });

  it("keeps the claim open on a Founder row whose own verify sent no subscription", async () => {
    await fillSales(0);
    const token = purchaseToken();
    play.answers.set(token, product(0));
    const res = await verify(google, { productId: "code_founder", purchaseToken: token });
    expect(await statementOf(res)).toMatchObject({ plan: "founder", renewal: "none" });
    const written = await row(token);
    expect(written?.play_state).toBe("active");
    expect(written?.claim_open).toBe(1);
    expect(cancels()).toBe(0);
  });

  // The claim's verify stops before its row write and the Cron writes the licence bought and acknowledged first, its
  // claim still open; Play then answers the licence acknowledged.
  async function cronFinished(me: { session: string; obfuscated: string }, replaces: string): Promise<string> {
    await fillSales(0);
    const token = purchaseToken();
    play.answers.set(token, product(0, { obfuscated: me.obfuscated }));
    await env.DB.batch([
      env.DB.prepare("CREATE TRIGGER claim_stop_insert BEFORE INSERT ON purchases WHEN NEW.play_state = 'active' AND NEW.product_id = 'code_founder' BEGIN SELECT RAISE(ABORT, 'stopped'); END"),
      env.DB.prepare("CREATE TRIGGER claim_stop_update BEFORE UPDATE ON purchases WHEN NEW.play_state = 'active' AND NEW.product_id = 'code_founder' BEGIN SELECT RAISE(ABORT, 'stopped'); END"),
    ]);
    let status = 0;
    try {
      status = (await verify(google, { productId: "code_founder", purchaseToken: token, session: me.session, replaces })).status;
    } finally {
      await env.DB.batch([env.DB.prepare("DROP TRIGGER IF EXISTS claim_stop_insert"), env.DB.prepare("DROP TRIGGER IF EXISTS claim_stop_update")]);
    }
    expect(status).toBeGreaterThanOrEqual(500);
    const pending = await row(token);
    await markVoidedRead(pending!.next_check_at);
    await runPurchaseChecks(env, pending!.next_check_at);
    const done = await row(token);
    expect(done?.play_state).toBe("active");
    expect(done?.acknowledged).toBe(1);
    expect(done?.claim_open).toBe(1);
    play.answers.set(token, product(0, { obfuscated: me.obfuscated, acknowledged: true }));
    return token;
  }

  it("keeps the claim open when the marking failed, and the next verify stops the renewal", async () => {
    await fillSales(0);
    const me = await buyer();
    // The subscription the phone sends beside the licence is new to the Worker, and Play fails when asked about it.
    const pro = purchaseToken();
    play.answers.set(pro, subscription({ obfuscated: me.obfuscated }));
    play.tokenStatus = new Map([[pro, 500]]);
    play.cancelLags = true;
    let token = "";
    let first: Response | undefined;
    const lines = await captureLogs(async () => {
      ({ token, res: first } = await founder(product(0, { obfuscated: me.obfuscated }), { session: me.session, replaces: pro }));
    });
    expect(await statementOf(first!)).toMatchObject({ plan: "founder", renewal: "skipped" });
    expect(lines.some((l) => l.includes('"renewal_stop_failed"')), lines.join("\n")).toBe(true);
    expect((await row(token))?.claim_open).toBe(1);
    expect(cancels()).toBe(0);
    // Play is back: the same verify again marks the subscription, cancels its renewal once and closes the claim.
    play.tokenStatus = undefined;
    play.answers.set(token, product(0, { obfuscated: me.obfuscated, acknowledged: true }));
    const again = await verify(google, { productId: "code_founder", purchaseToken: token, session: me.session, replaces: pro });
    expect(await statementOf(again)).toMatchObject({ plan: "founder", renewal: "stopping" });
    expect(cancels(pro)).toBe(1);
    expect((await row(pro))?.renewal_stop_for).toBe(await sha256Url(token));
    expect((await row(token))?.claim_open).toBeNull();
  });

  it("keeps the claim open through a verify that sent no subscription, and the verify that sends it stops the renewal", async () => {
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    play.cancelLags = true;
    const token = await cronFinished(me, pro);
    // Play did not list the subscription at this read: the phone sent none.
    const bare = await verify(google, { productId: "code_founder", purchaseToken: token, session: me.session });
    expect(await statementOf(bare)).toMatchObject({ plan: "founder", renewal: "none" });
    expect((await row(token))?.claim_open).toBe(1);
    expect(cancels()).toBe(0);
    const again = await verify(google, { productId: "code_founder", purchaseToken: token, session: me.session, replaces: pro });
    expect(await statementOf(again)).toMatchObject({ plan: "founder", renewal: "stopping" });
    expect(cancels(pro)).toBe(1);
    expect((await row(pro))?.renewal_stop_for).toBe(await sha256Url(token));
    expect((await row(token))?.claim_open).toBeNull();
  });

  it("keeps the claim open through a signed-out verify the same-buyer checks stopped, and the signed-in one stops the renewal", async () => {
    const me = await buyer();
    const pro = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    play.cancelLags = true;
    const token = await cronFinished(me, pro);
    // The session ran out: the licence names an account, so a call without one may mark nothing.
    let out: Response | undefined;
    const lines = await captureLogs(async () => {
      out = await verify(google, { productId: "code_founder", purchaseToken: token, replaces: pro });
    });
    expect(await statementOf(out!)).toMatchObject({ plan: "founder", renewal: "skipped" });
    expect(lines.some((l) => l.includes('"renewal_stop_skipped"') && l.includes("founder_names_account")), lines.join("\n")).toBe(true);
    expect((await row(token))?.claim_open).toBe(1);
    expect((await row(pro))?.renewal_stop_for).toBeNull();
    expect(cancels()).toBe(0);
    const signedIn = await verify(google, { productId: "code_founder", purchaseToken: token, session: me.session, replaces: pro });
    expect(await statementOf(signedIn)).toMatchObject({ plan: "founder", renewal: "stopping" });
    expect(cancels(pro)).toBe(1);
    expect((await row(token))?.account_id).toBe(me.accountId);
    expect((await row(token))?.claim_open).toBeNull();
    // Negative: the claim is closed, so a later check of the licence marks and cancels nothing more.
    await env.DB.prepare("UPDATE purchases SET renewal_stop_for = NULL WHERE token_hash = ?").bind(await sha256Url(pro)).run();
    const later = await verify(google, { productId: "code_founder", purchaseToken: token, session: me.session, replaces: pro });
    expect(await statementOf(later)).toMatchObject({ plan: "founder", renewal: "skipped" });
    expect(cancels(pro)).toBe(1);
    expect((await row(pro))?.renewal_stop_for).toBeNull();
  });

  it("never marks another buyer's subscription while the claim stays open (negative)", async () => {
    const me = await buyer();
    const other = await buyer();
    const mine = await subscribed(subscription({ obfuscated: me.obfuscated }), me.session);
    const theirs = await subscribed(subscription({ obfuscated: other.obfuscated }), other.session);
    play.cancelLags = true;
    const token = await cronFinished(me, mine);
    // Signed in to another account with that account's subscription: the licence is not theirs.
    const foreign = await verify(google, { productId: "code_founder", purchaseToken: token, session: other.session, replaces: theirs });
    expect(await statementOf(foreign)).toMatchObject({ plan: "founder", renewal: "skipped" });
    // Signed out with a subscription that names an account, while the licence is the buyer's.
    const anonymous = await verify(google, { productId: "code_founder", purchaseToken: token, replaces: theirs });
    expect(await statementOf(anonymous)).toMatchObject({ plan: "founder", renewal: "skipped" });
    expect((await row(token))?.claim_open).toBe(1);
    // The buyer's own verify sending a subscription linked to another account: never marked, and proved never to be,
    // so the claim closes.
    const crossed = await verify(google, { productId: "code_founder", purchaseToken: token, session: me.session, replaces: theirs });
    expect(await statementOf(crossed)).toMatchObject({ plan: "founder", renewal: "skipped" });
    expect((await row(token))?.claim_open).toBeNull();
    expect(cancels(theirs)).toBe(0);
    expect((await row(theirs))?.renewal_stop_for).toBeNull();
    expect((await row(theirs))?.account_id).toBe(other.accountId);
    expect(cancels(mine)).toBe(0);
    // A Pro verify never marks anything, whatever rows hold an open claim.
    expect((await verify(google, { productId: "code_pro", purchaseToken: mine, session: me.session })).status).toBe(200);
    expect(cancels()).toBe(0);
    expect((await row(mine))?.renewal_stop_for).toBeNull();
  });

  it("passes a claim another call for the same purchase made a moment before (the interleaving by hand)", async () => {
    await fillSales(0);
    const token = purchaseToken();
    const hash = await sha256Url(token);
    play.answers.set(token, product(0));
    expect((await verify(google, { productId: "code_founder", purchaseToken: token })).status).toBe(200);
    // The second call's look-up of the sale ran before the first call's claim: it saw none.
    const real = env.DB;
    let skipped = false;
    const late = new Proxy(real, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (!skipped && sql.startsWith("SELECT 1 AS present") && sql.includes("FROM founder_sales WHERE token_hash = ?")) {
              skipped = true;
              return { bind: () => ({ first: async () => null }) };
            }
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as D1Database;
    expect(await founderClosedFor({ ...env, DB: late }, hash, fromProduct("code_founder", product(0)), null, Date.now())).toBeNull();
    expect(skipped).toBe(true);
    expect((await row(token))?.play_state).toBe("active");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM founder_sales").first<{ n: number }>())?.n).toBe(1);
  });

  // A closed purchase Play already answers as acknowledged is never refunded by Play, so it is granted, counted
  // and alerted instead of refused.
  it("grants and counts a licence past the 500 that Play answers acknowledged, with a log line and an ops alert", async () => {
    await fillSales(500);
    const { token, res } = await founder(product(0));
    expect(res.status).toBe(422);
    play.answers.set(token, product(0, { acknowledged: true }));
    let again: Response | undefined;
    const lines = await captureLogs(async () => {
      again = await verify(google, { productId: "code_founder", purchaseToken: token });
    });
    expect(await statementOf(again!)).toMatchObject({ plan: "founder", playState: "active" });
    expect((await row(token))?.play_state).toBe("active");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM founder_sales WHERE voided_at IS NULL").first<{ n: number }>())?.n).toBe(501);
    expect(lines).toContain(JSON.stringify({ event: "founder_closed_acknowledged", code: "sold_out" }));
    const report = (await (await api("/v1/ops/quota", { headers: { Authorization: `Bearer ${env.OPS_TOKEN}` } })).json()) as {
      open: boolean;
      alerts: { key: string; kind: string; metric: string; next: string }[];
    };
    expect(report.open).toBe(true);
    expect(report.alerts).toContainEqual(expect.objectContaining({ kind: "founder", metric: "founder_closed_acknowledged:sold_out" }));
    await env.DB.prepare("DELETE FROM founder_sales").run();
    await env.DB.prepare("DELETE FROM usage_daily WHERE metric LIKE 'founder_closed_acknowledged:%'").run();
  });

  it("grants a licence bought after the end date that Play answers acknowledged", async () => {
    await fillSales(0);
    const endsAt = Date.now() - 60_000;
    (env as { FOUNDER_ENDS_AT: string }).FOUNDER_ENDS_AT = String(endsAt);
    const { token, res } = await founder(product(0, { boughtAt: endsAt + 1, acknowledged: true }));
    expect(await statementOf(res)).toMatchObject({ plan: "founder" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM founder_sales WHERE token_hash = ?").bind(await sha256Url(token)).first<{ n: number }>())?.n).toBe(1);
    await env.DB.prepare("DELETE FROM usage_daily WHERE metric LIKE 'founder_closed_acknowledged:%'").run();
  });

  it("brings back a row the Cron refused once Play answers it acknowledged, and keeps a refunded licence revoked (negative)", async () => {
    await fillSales(0);
    const { token } = await founder(product(2));
    await fillSales(500);
    play.answers.set(token, product(0));
    await cronFor(token, Date.now() + 1_000);
    expect((await row(token))?.play_state).toBe("revoked");
    await fillSales(0);
    play.answers.set(token, product(0, { acknowledged: true }));
    const res = await verify(google, { productId: "code_founder", purchaseToken: token });
    expect(await statementOf(res)).toMatchObject({ plan: "founder", playState: "active" });
    expect((await row(token))?.play_state).toBe("active");
    // A refunded licence keeps its voided sale and stays revoked though Play still lists it acknowledged.
    await env.DB.prepare("UPDATE founder_sales SET voided_at = ? WHERE token_hash = ?").bind(Date.now(), await sha256Url(token)).run();
    await env.DB.prepare("UPDATE purchases SET play_state = 'revoked' WHERE token_hash = ?").bind(await sha256Url(token)).run();
    const refunded = await statementOf(await verify(google, { productId: "code_founder", purchaseToken: token }));
    expect(refunded).toMatchObject({ plan: "free", playState: "revoked" });
    await env.DB.prepare("DELETE FROM usage_daily WHERE metric LIKE 'founder_closed_acknowledged:%'").run();
  });

  // A late grant is two writes (the sale, then the row). A verify that finds the sale but a revoked row must
  // end granted, never revoked with the sale voided.
  async function cronRefused(): Promise<string> {
    await fillSales(0);
    const { token } = await founder(product(2));
    await fillSales(500);
    play.answers.set(token, product(0));
    await cronFor(token, Date.now() + 1_000);
    expect((await row(token))?.play_state).toBe("revoked");
    return token;
  }

  it("grants a Cron-refused licence whose late grant wrote its sale and stopped before its row", async () => {
    const token = await cronRefused();
    const hash = await sha256Url(token);
    // The first acknowledged verify inserted the sale and its alert count, then failed before writing the row.
    await env.DB.batch([
      env.DB.prepare("INSERT INTO founder_sales (token_hash, sold_at) VALUES (?, ?)").bind(hash, Date.now()),
      env.DB.prepare("INSERT INTO usage_daily (day, metric, value) VALUES ('2000-01-01', 'founder_closed_acknowledged:refused', 1)"),
    ]);
    play.answers.set(token, product(0, { acknowledged: true }));
    const res = await verify(google, { productId: "code_founder", purchaseToken: token });
    expect(await statementOf(res)).toMatchObject({ plan: "founder", playState: "active" });
    expect((await row(token))?.play_state).toBe("active");
    const sale = await env.DB.prepare("SELECT voided_at FROM founder_sales WHERE token_hash = ?").bind(hash).first<{ voided_at: number | null }>();
    expect(sale).toEqual({ voided_at: null });
    // Counted once, by the call that wrote the sale.
    const counted = await env.DB.prepare("SELECT COUNT(*) AS n FROM usage_daily WHERE metric LIKE 'founder_closed_acknowledged:%'").first<{ n: number }>();
    expect(counted?.n).toBe(1);
    const again = await statementOf(await verify(google, { productId: "code_founder", purchaseToken: token }));
    expect(again).toMatchObject({ plan: "founder", playState: "active" });
    await env.DB.prepare("DELETE FROM founder_sales").run();
    await env.DB.prepare("DELETE FROM usage_daily WHERE metric LIKE 'founder_closed_acknowledged:%'").run();
  });

  it("answers 200 to two verifies at once of a Cron-refused licence Play answers acknowledged, and counts it once", async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < 6; i++) {
      const token = await cronRefused();
      play.answers.set(token, product(0, { acknowledged: true }));
      const [a, b] = await Promise.all([
        verify(google, { productId: "code_founder", purchaseToken: token }),
        verify(google, { productId: "code_founder", purchaseToken: token }),
      ]);
      const stored = await row(token);
      const later = await statementOf(await verify(google, { productId: "code_founder", purchaseToken: token }));
      const live = await env.DB.prepare("SELECT COUNT(*) AS n FROM founder_sales WHERE token_hash = ? AND voided_at IS NULL").bind(await sha256Url(token)).first<{ n: number }>();
      const counted = await env.DB.prepare("SELECT SUM(value) AS n FROM usage_daily WHERE metric = 'founder_closed_acknowledged:refused'").first<{ n: number }>();
      outcomes.push(`${a.status}/${b.status} row=${stored?.play_state} later=${later.plan} sale=${live?.n} counted=${counted?.n}`);
      await env.DB.prepare("DELETE FROM usage_daily WHERE metric LIKE 'founder_closed_acknowledged:%'").run();
    }
    expect(outcomes).toEqual(Array(6).fill("200/200 row=active later=founder sale=1 counted=1"));
    await env.DB.prepare("DELETE FROM founder_sales").run();
  });

  it("keeps a refunded licence revoked when its voided sale stands beside its revoked row (negative)", async () => {
    const token = await cronRefused();
    const hash = await sha256Url(token);
    await env.DB.prepare("INSERT INTO founder_sales (token_hash, sold_at, voided_at) VALUES (?, ?, ?)").bind(hash, Date.now(), Date.now()).run();
    play.answers.set(token, product(0, { acknowledged: true }));
    const res = await statementOf(await verify(google, { productId: "code_founder", purchaseToken: token }));
    expect(res).toMatchObject({ plan: "free", playState: "revoked" });
    expect((await row(token))?.play_state).toBe("revoked");
    await env.DB.prepare("DELETE FROM founder_sales").run();
  });

  it("refuses a Cron-refused licence with a live sale while Play answers it unacknowledged, and voids nothing (negative)", async () => {
    const token = await cronRefused();
    const hash = await sha256Url(token);
    await env.DB.prepare("INSERT INTO founder_sales (token_hash, sold_at) VALUES (?, ?)").bind(hash, Date.now()).run();
    const res = await verify(google, { productId: "code_founder", purchaseToken: token });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "founder_closed" } });
    expect(play.calls.filter((c) => c.url.endsWith(":acknowledge") && c.url.includes(encodeURIComponent(token)))).toEqual([]);
    expect((await row(token))?.play_state).toBe("revoked");
    const sale = await env.DB.prepare("SELECT voided_at FROM founder_sales WHERE token_hash = ?").bind(hash).first<{ voided_at: number | null }>();
    expect(sale).toEqual({ voided_at: null });
    // Acknowledged afterwards (the phone's 24-hour acknowledgement), it is granted.
    play.answers.set(token, product(0, { acknowledged: true }));
    expect(await statementOf(await verify(google, { productId: "code_founder", purchaseToken: token }))).toMatchObject({ plan: "founder", playState: "active" });
    await env.DB.prepare("DELETE FROM founder_sales").run();
  });

  it("still refuses a closed licence Play answers unacknowledged (negative)", async () => {
    await fillSales(500);
    const { token, res } = await founder(product(0));
    expect(res.status).toBe(422);
    expect(await row(token)).toBeNull();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM usage_daily WHERE metric LIKE 'founder_closed_acknowledged:%'").first<{ n: number }>())?.n).toBe(0);
    await env.DB.prepare("DELETE FROM founder_sales").run();
  });
});

describe("the account's statement is never older than the one the phones hold", () => {
  it("signs checkedAt as the newest change over the account's rows after a refund ends the newer one", async () => {
    const ready = await readyDevice(google, `billing-promises-newest-${crypto.randomUUID()}`);
    const obfuscated = await obfuscatedAccountId(ready.accountId);
    const pro = await subscribed(subscription({ obfuscated }), ready.session);
    const licence = (await founder(product(0, { obfuscated }), { session: ready.session })).token;
    const t = Date.now();
    await env.DB.prepare("UPDATE purchases SET checked_at = ?, state_since = ? WHERE token_hash = ?").bind(t - DAY_MS, t - 2 * DAY_MS, await sha256Url(pro)).run();
    await env.DB.prepare("UPDATE purchases SET checked_at = ?, state_since = ? WHERE token_hash = ?").bind(t - 60 * 60_000, t - 2 * DAY_MS, await sha256Url(licence)).run();
    // The licence statement the phones hold was checked an hour ago; the refund revokes it now.
    await env.DB.prepare("UPDATE purchases SET play_state = 'revoked', state_since = ? WHERE token_hash = ?").bind(t, await sha256Url(licence)).run();
    const res = await api("/v1/entitlement", { headers: { Authorization: `Bearer ${ready.token}`, "CF-Connecting-IP": nextIp() } });
    const statement = await statementOf(res);
    expect(statement).toMatchObject({ plan: "pro", tokenHash: await sha256Url(pro) });
    expect(statement.checkedAt as number).toBeGreaterThanOrEqual(t);
  });
});
