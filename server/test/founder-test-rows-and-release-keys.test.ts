// Test Founder rows in prod, who may read the entitlement answer, the release keys, purchase writes without an account
// and the voided-purchases list. Founder renewals and the deletion job are tested in founder-renewal.test.ts and
// account-data.test.ts.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { parseKeyring } from "../src/crypto/keyring";
import { planFor } from "../src/devices/plan";
import { recheckDue, revokeVoided, runPurchaseChecks, VOIDED_HOUR, VOIDED_OVERLAP_MS, VOIDED_PAGES } from "../src/purchases/cron";
import { clearPlayCache } from "../src/purchases/play";
import { clearStatementCache, signStatement } from "../src/purchases/statement";
import { type PurchaseRow, writePurchase } from "../src/purchases/store";
import { fromProduct } from "../src/purchases/state";
import { deviceToken, newDevice, register, registerBody, signIn } from "./accounts";
import { api, captureLogs } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { addDevice } from "./link";
import { openStatement, type PlayMock, product, purchaseToken, RELEASE_TEST_KID, servePlay, setEnvironment, sha256Url, subscription, verify } from "./play";

let google: Google;
let play: PlayMock;
const savedEnvironment = env.ENVIRONMENT;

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
  setEnvironment(savedEnvironment);
  clearStatementCache();
  vi.restoreAllMocks();
});

type Signed = { statement: string; sig: string; kid: string };

async function row(token: string): Promise<(PurchaseRow & { test: number }) | null> {
  return env.DB.prepare("SELECT * FROM purchases WHERE token_hash = ?").bind(await sha256Url(token)).first();
}

function sealKeys() {
  const keys = parseKeyring(env.SEAL_KEY);
  expect(keys).not.toBeNull();
  return keys!;
}

/** Runs the Cron's re-check with only [token]'s row due. */
async function cronFor(token: string, at = Date.now()): Promise<void> {
  await env.DB.prepare("UPDATE purchases SET next_check_at = 9000000000000").run();
  await env.DB.prepare("UPDATE purchases SET next_check_at = ? WHERE token_hash = ?").bind(at, await sha256Url(token)).run();
  await recheckDue(env, sealKeys(), 10, at);
}

async function entitlement(token: string): Promise<Response> {
  return api("/v1/entitlement", { headers: { Authorization: `Bearer ${token}` } });
}

/**
 * A licence tester's Founder licence written in staging (where it grants) and linked to a signed-in account; [legacy]
 * clears the test flag, as for rows written before migration 0009 and the test-purchase rule.
 */
async function testFounder(legacy: boolean): Promise<{ token: string; accountId: string; session: string }> {
  setEnvironment("staging");
  const { session, accountId } = await signIn(google, `founder-grant-${crypto.randomUUID()}`);
  const token = purchaseToken();
  play.answers.set(token, product(0, { test: true }));
  const res = await verify(google, { productId: "code_founder", purchaseToken: token, session });
  expect(res.status).toBe(200);
  expect(await row(token)).toMatchObject({ plan: "founder", play_state: "active", account_id: accountId });
  if (legacy) {
    await env.DB.prepare("UPDATE purchases SET test = 0 WHERE token_hash = ?").bind(await sha256Url(token)).run();
  }
  return { token, accountId, session };
}

describe("test Founder rows grant nothing in prod", () => {
  it("stores Play's test flag at POST /v1/purchases/verify", async () => {
    const { token } = await testFounder(false);
    expect((await row(token))?.test).toBe(1);
  });

  it("revokes a test Founder row written before the test flag at the Cron re-check in prod, never counted", async () => {
    const { token, accountId } = await testFounder(true);
    setEnvironment("prod");
    expect(await planFor(env, accountId, Date.now())).toBe("pro");
    play.calls.length = 0;
    const lines = await captureLogs(() => cronFor(token));
    expect(lines).toContain(JSON.stringify({ event: "founder_test_refused", code: "recheck" }));
    expect(await row(token)).toMatchObject({ play_state: "revoked", test: 1 });
    expect(await planFor(env, accountId, Date.now())).toBe("free");
    expect(await env.DB.prepare("SELECT 1 FROM founder_sales WHERE token_hash = ?").bind(await sha256Url(token)).first()).toBeNull();
    // Nothing was acknowledged for it.
    expect(play.calls.filter((c) => c.url.endsWith(":acknowledge"))).toHaveLength(0);
  });

  it("refuses a stored test Founder on GET /v1/entitlement and in the device token's plan without a Play call", async () => {
    const { accountId, session } = await testFounder(false);
    const phone = await addDevice({ accountId, session });
    setEnvironment("prod");
    play.calls.length = 0;
    const res = await entitlement(phone.token);
    expect(res.status).toBe(200);
    expect(await openStatement((await res.json()) as Signed)).toMatchObject({ plan: "free", accountId });
    expect(await planFor(env, accountId, Date.now())).toBe("free");
    expect(play.calls).toHaveLength(0);
    // Staging keeps granting it (testing needs it).
    setEnvironment("staging");
    expect(await openStatement((await (await entitlement(phone.token)).json()) as Signed)).toMatchObject({ plan: "founder" });
  });

  // A fresh refusal also revokes the live row written before migration 0009.
  it("revokes a live pre-0009 test Founder row when POST /v1/purchases/verify refuses Play's fresh answer", async () => {
    const { token, accountId, session } = await testFounder(true);
    setEnvironment("prod");
    const res = await verify(google, { productId: "code_founder", purchaseToken: token, session });
    expect(res.status).toBe(422);
    expect(await row(token)).toMatchObject({ play_state: "revoked", test: 1 });
    expect(await planFor(env, accountId, Date.now())).toBe("free");
  });

  it("refuses a held test Founder (Play answers 404) at POST /v1/purchases/verify and at the Cron, and revokes it", async () => {
    for (const path of ["route", "cron"] as const) {
      const { token, session } = await testFounder(false);
      await env.DB.prepare("UPDATE purchases SET acknowledged = 1 WHERE token_hash = ?").bind(await sha256Url(token)).run();
      setEnvironment("prod");
      play.answers.delete(token);
      if (path === "route") {
        const res = await verify(google, { productId: "code_founder", purchaseToken: token, session });
        expect(res.status).toBe(422);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe("test_purchase");
      } else {
        const lines = await captureLogs(() => cronFor(token));
        expect(lines).toContain(JSON.stringify({ event: "founder_test_refused", code: "recheck" }));
      }
      expect((await row(token))?.play_state, path).toBe("revoked");
    }
  });

  it("ends no renewal for a test Founder row in prod, and revokes that row", async () => {
    const { token: founderToken, accountId, session } = await testFounder(true);
    const pro = purchaseToken();
    play.answers.set(pro, subscription());
    expect((await verify(google, { productId: "code_pro", purchaseToken: pro, session })).status).toBe(200);
    await env.DB
      .prepare("UPDATE purchases SET renewal_stop_for = ?, account_id = ? WHERE token_hash = ?")
      .bind(await sha256Url(founderToken), accountId, await sha256Url(pro))
      .run();
    await env.DB.prepare("UPDATE purchases SET test = 1, acknowledged = 1 WHERE token_hash = ?").bind(await sha256Url(founderToken)).run();
    setEnvironment("prod");
    const lines = await captureLogs(() => cronFor(pro));
    expect(lines).toContain(JSON.stringify({ event: "renewal_stop_dropped", code: "founder_test" }));
    expect(play.calls.filter((c) => c.url.endsWith(":cancel"))).toHaveLength(0);
    expect((await row(founderToken))?.play_state).toBe("revoked");
  });
});

describe("GET /v1/entitlement answers only the app", () => {
  it("refuses a connector or computer device with 403 not_member, and still answers the app's phone", async () => {
    const sub = `connector-${crypto.randomUUID()}`;
    const { session, accountId } = await signIn(google, sub);
    const pro = purchaseToken();
    play.answers.set(pro, subscription());
    expect((await verify(google, { productId: "code_pro", purchaseToken: pro, session })).status).toBe(200);
    const connector = await signIn(google, sub, true);
    expect(connector.accountId).toBe(accountId);
    const device = await newDevice();
    expect((await register(connector.session, await registerBody(device, "connector"))).status).toBe(201);
    const token = (await deviceToken(device)).body.deviceToken as string;
    const lines = await captureLogs(async () => {
      const res = await entitlement(token);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("not_member");
    });
    expect(lines).toContain(JSON.stringify({ event: "entitlement_refused", code: "not_app" }));
    const phone = await addDevice({ accountId, session });
    expect(await openStatement((await (await entitlement(phone.token)).json()) as Signed)).toMatchObject({ plan: "pro", accountId });
  });
});

describe("release keys only in prod, and the statement names its environment", () => {
  it("refuses a release-pattern kid outside prod and a non-release kid in prod, with not_configured", async () => {
    const seed = (env.ENTITLEMENT_KEY as string).split(":")[1];
    const e = env as { ENVIRONMENT?: string; ENTITLEMENT_KEY?: string };
    for (const [environment, kid, ok] of [
      ["staging", "ent-2027a", false],
      ["dev", "ent-2027b", false],
      [undefined, "ent-2027a", false],
      ["prod", "ent-test-a", false],
      ["prod", "ent-other1", false],
      ["prod", RELEASE_TEST_KID, true],
      ["staging", "ent-other1", true],
    ] as const) {
      e.ENVIRONMENT = environment;
      e.ENTITLEMENT_KEY = `${kid}:${seed}`;
      const lines: string[] = [];
      let code: string | undefined;
      lines.push(
        ...(await captureLogs(async () => {
          try {
            await signStatement(env, { v: 1, plan: "free", checkedAt: 1 });
          } catch (err) {
            code = (err as { code?: string }).code;
          }
        })),
      );
      expect(code, `${environment} ${kid}`).toBe(ok ? undefined : "not_configured");
      if (!ok) {
        expect(lines).toContain(JSON.stringify({ event: "config_missing", code: "entitlement_kid_env" }));
      }
    }
  });

  it("refuses a release kid already cached once the environment is not prod", async () => {
    setEnvironment("prod");
    await signStatement(env, { v: 1, plan: "free", checkedAt: 1 });
    (env as { ENVIRONMENT?: string }).ENVIRONMENT = "staging";
    await expect(signStatement(env, { v: 1, plan: "free", checkedAt: 1 })).rejects.toMatchObject({ code: "not_configured" });
  });

  it("signs `iss` per environment into every statement", async () => {
    for (const [environment, iss] of [
      ["staging", "tarra-code-staging"],
      ["prod", "tarra-code-prod"],
      ["dev", "tarra-code-dev"],
    ] as const) {
      setEnvironment(environment);
      const signed = await signStatement(env, { v: 1, plan: "free", checkedAt: 1 });
      expect(await openStatement(signed), environment).toMatchObject({ iss });
    }
  });
});

describe("a purchase write without an account keeps the stored link", () => {
  it("keeps account_id when a racing unsigned check writes after a signed-in one linked the row", async () => {
    const { accountId } = await signIn(google, `race-${crypto.randomUUID()}`);
    const token = purchaseToken();
    const hash = await sha256Url(token);
    const p = fromProduct("code_founder", product(0) as never);
    const now = Date.now();
    // The unsigned call read the row before it was linked ...
    await writePurchase(env.DB, sealKeys(), hash, token, p, null, null, now);
    const stale = (await row(token)) as PurchaseRow;
    // ... the signed-in call links it ...
    await writePurchase(env.DB, sealKeys(), hash, token, p, accountId, stale, now + 1);
    expect((await row(token))?.account_id).toBe(accountId);
    // ... and the unsigned call's write, from its stale read, never undoes the link.
    await writePurchase(env.DB, sealKeys(), hash, token, p, null, stale, now + 2);
    expect((await row(token))?.account_id).toBe(accountId);
  });
});

describe("the voided list is retried hourly until read, and paged to the end", () => {
  function at(hour: number): number {
    const d = new Date();
    d.setUTCHours(hour, 5, 0, 0);
    return d.getTime();
  }

  async function voidedReads(): Promise<number> {
    return play.calls.filter((c) => c.url.includes("/purchases/voidedpurchases")).length;
  }

  /** The `startTime` of each voided-list call since the calls were last cleared. */
  async function voidedStarts(): Promise<number[]> {
    return play.calls.filter((c) => c.url.includes("/purchases/voidedpurchases")).map((c) => Number(new URL(c.url).searchParams.get("startTime")));
  }

  it("reads the sweep again in every later hour of the day after a failed read, then only the hourly window", async () => {
    if (VOIDED_HOUR + 3 > 23) {
      return;
    }
    await env.DB.prepare("DELETE FROM usage_daily WHERE metric IN ('voided_read', 'voided_upto')").run();
    // A `POST /v1/purchases/verify` call first (Google's access token is then cached; the runs below are at other times of today).
    const founder = purchaseToken();
    play.answers.set(founder, product(0));
    expect((await verify(google, { productId: "code_founder", purchaseToken: founder })).status).toBe(200);
    play.voidedStatus = 500;
    const lines = await captureLogs(() => runPurchaseChecks(env, at(VOIDED_HOUR)));
    expect(lines.some((l) => l.includes('"cron_failed"') && l.includes("voided")), lines.join("\n")).toBe(true);
    expect(await voidedReads(), lines.join("\n")).toBeGreaterThan(0);
    // The next hour reads again and succeeds; a Founder voided meanwhile is revoked.
    play.voidedStatus = undefined;
    play.voided = [founder];
    play.calls.length = 0;
    await runPurchaseChecks(env, at(VOIDED_HOUR + 1));
    expect(await voidedReads()).toBe(1);
    expect((await row(founder))?.play_state).toBe("revoked");
    // Swept today: later hours read only from the last complete read less the overlap.
    play.calls.length = 0;
    await runPurchaseChecks(env, at(VOIDED_HOUR + 2));
    expect(await voidedStarts()).toEqual([at(VOIDED_HOUR + 1) - VOIDED_OVERLAP_MS]);
  });

  // The next hourly run goes on from the next page, so entries past page 10 are read the same day.
  it("goes on from Play's next page in the next hourly run after a truncated read", async () => {
    if (VOIDED_HOUR + 2 > 23) {
      return;
    }
    await env.DB.prepare("DELETE FROM usage_daily WHERE metric IN ('voided_read', 'voided_upto') OR metric LIKE 'voided_page:%'").run();
    const founders: string[] = [];
    for (let i = 0; i < 2; i++) {
      const t = purchaseToken();
      play.answers.set(t, product(0));
      expect((await verify(google, { productId: "code_founder", purchaseToken: t })).status).toBe(200);
      founders.push(t);
    }
    play.voided = [...Array.from({ length: VOIDED_PAGES }, (_, i) => `unknown-${i}`), ...founders];
    play.voidedPageSize = 1;
    const lines = await captureLogs(() => runPurchaseChecks(env, at(VOIDED_HOUR)));
    expect(lines).toContain(JSON.stringify({ event: "cron_failed", code: "voided_truncated" }));
    expect((await row(founders[0]!))?.play_state).toBe("active");
    play.calls.length = 0;
    await runPurchaseChecks(env, at(VOIDED_HOUR + 1));
    // Two pages left (11 and 12), not a restart from page 1.
    expect(await voidedReads()).toBe(2);
    for (const t of founders) {
      expect((await row(t))?.play_state).toBe("revoked");
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM usage_daily WHERE metric LIKE 'voided_page:%'").first("n")).toBe(0);
    // The finished resume counts as the day's sweep: the next hour reads only its window.
    play.voided = [];
    play.voidedPageSize = undefined;
    play.calls.length = 0;
    await runPurchaseChecks(env, at(VOIDED_HOUR + 2));
    expect(await voidedStarts()).toEqual([at(VOIDED_HOUR + 1) - VOIDED_OVERLAP_MS]);
  });

  it("keeps paging while Play gives a next page, and logs a list longer than the page cap without marking it read", async () => {
    const founders: string[] = [];
    for (let i = 0; i < 3; i++) {
      const t = purchaseToken();
      play.answers.set(t, product(0));
      expect((await verify(google, { productId: "code_founder", purchaseToken: t })).status).toBe(200);
      founders.push(t);
    }
    // Five pages of one entry each, the Founders on pages 3 to 5: past the old 2-page limit.
    play.voided = ["unknown-a", "unknown-b", ...founders];
    play.voidedPageSize = 1;
    expect(await revokeVoided(env, Date.now())).toBe(3);
    for (const t of founders) {
      expect((await row(t))?.play_state).toBe("revoked");
    }
    play.voided = Array.from({ length: VOIDED_PAGES + 1 }, (_, i) => `unknown-${i}`);
    await expect(revokeVoided(env, Date.now())).rejects.toThrow("voided list truncated");
  });
});
