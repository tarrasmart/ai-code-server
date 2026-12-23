/// <reference types="vite/client" />
// What GET /v1/entitlement and the device token say for every Play state, for Founder next to Pro, for
// a purchase token used by two accounts, and for seed rows.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import config from "../wrangler.toml?raw";
import { clearJwksCache } from "../src/auth/jwks";
import { parseKeyring } from "../src/crypto/keyring";
import { isTrial, planFor } from "../src/devices/plan";
import { bestPurchase } from "../src/purchases/route";
import { clearPlayCache } from "../src/purchases/play";
import { recheckDue } from "../src/purchases/cron";
import { type PlayState, RENEWAL_GRACE_MS } from "../src/purchases/state";
import { clearStatementCache } from "../src/purchases/statement";
import { obfuscatedAccountId, type PurchaseRow } from "../src/purchases/store";
import { deviceToken, signIn } from "./accounts";
import { api, captureLogs } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { account, addDevice, type TestAccount } from "./link";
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

const DAY = 86_400_000;

interface Seed {
  plan?: "pro" | "founder";
  state: PlayState;
  periodEnd: number | null;
  hash?: string;
  checkedAt?: number;
  accountId: string | null;
}

async function seed(s: Seed): Promise<string> {
  const now = Date.now();
  const hash = s.hash ?? `neg-${crypto.randomUUID()}`;
  const plan = s.plan ?? "pro";
  await env.DB.prepare(
    "INSERT INTO purchases (token_hash, token_sealed, product_id, base_plan, offer, plan, source, play_state, period_end, " +
      "checked_at, next_check_at, account_id, state_since, created_at) VALUES (?, x'00', ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(hash, plan === "founder" ? "code_founder" : "code_pro", plan, plan === "founder" ? "one_time" : "subscription", s.state, s.periodEnd, s.checkedAt ?? now, now + DAY, s.accountId, now, now)
    .run();
  return hash;
}

async function entitlement(token: string): Promise<Record<string, unknown>> {
  const res = await api("/v1/entitlement", { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return openStatement((await res.json()) as { statement: string; sig: string; kid: string });
}

/** A signed-in account with no purchase, so a test seeds exactly the rows it wants before the first device token. */
async function bare(): Promise<TestAccount> {
  return account(google, "free");
}

describe("entitlement for every Play state", () => {
  const cases: [PlayState, number | null, string][] = [
    ["active", DAY, "pro"],
    ["trial", DAY, "pro"],
    ["grace", DAY, "pro"],
    ["canceled", DAY, "pro"],
    // Past the stored period end a renewing state keeps Pro for the renewal grace, until Play is asked again; a
    // canceled one is never renewed and ends at its period end.
    ["canceled", -DAY, "free"],
    ["canceled", -1000, "free"],
    ["active", -1000, "pro"],
    ["trial", -1000, "pro"],
    ["grace", -1000, "pro"],
    ["active", -RENEWAL_GRACE_MS - 60_000, "free"],
    ["trial", -RENEWAL_GRACE_MS - 60_000, "free"],
    ["on_hold", -1000, "free"],
    ["on_hold", DAY, "free"],
    ["paused", DAY, "free"],
    ["pending", DAY, "free"],
    ["expired", -DAY, "free"],
    ["revoked", DAY, "free"],
  ];

  for (const [state, offset, plan] of cases) {
    it(`${state} with its period end ${offset === null ? "unset" : offset > 0 ? "ahead" : offset < -RENEWAL_GRACE_MS ? "past the renewal grace" : "behind"} answers ${plan}, in the statement and in the device token`, async () => {
      const acc = await bare();
      await seed({ state, periodEnd: offset === null ? null : Date.now() + offset, accountId: acc.accountId });
      const phone = await addDevice(acc, false);
      const s = await entitlement(phone.token);
      expect(s.plan).toBe(plan);
      expect(s).not.toHaveProperty("reason");
      expect(await planFor(env, acc.accountId, Date.now())).toBe(plan);
      const claim = JSON.parse(Buffer.from(phone.token.split(".")[1]!, "base64url").toString()) as { plan: string };
      expect(claim.plan).toBe(plan);
    });
  }

  it("answers Free with the latest dead row's state, never Pro, when every row is dead", async () => {
    const acc = await bare();
    await seed({ state: "expired", periodEnd: Date.now() - 2 * DAY, accountId: acc.accountId, checkedAt: Date.now() - 5000 });
    await seed({ state: "revoked", periodEnd: Date.now() + 5 * DAY, accountId: acc.accountId, checkedAt: Date.now() - 1000 });
    const s = await entitlement((await addDevice(acc, false)).token);
    expect(s).toMatchObject({ plan: "free", playState: "revoked" });
  });

  it("answers Free to an account whose only purchase belongs to no account, or to another", async () => {
    const acc = await bare();
    const other = await bare();
    await seed({ state: "active", periodEnd: Date.now() + DAY, accountId: null });
    await seed({ state: "active", periodEnd: Date.now() + DAY, accountId: other.accountId });
    const s = await entitlement((await addDevice(acc, false)).token);
    expect(s.plan).toBe("free");
    expect(await planFor(env, acc.accountId, Date.now())).toBe("free");
    expect(await planFor(env, other.accountId, Date.now())).toBe("pro");
  });
});

describe("Founder next to Pro", () => {
  it("answers founder while a Founder licence is live, even when a Pro runs longer", async () => {
    const acc = await bare();
    await seed({ plan: "founder", state: "active", periodEnd: null, accountId: acc.accountId });
    await seed({ state: "active", periodEnd: Date.now() + 300 * DAY, accountId: acc.accountId });
    expect((await entitlement((await addDevice(acc, false)).token)).plan).toBe("founder");
  });

  it("falls back to Pro when the Founder licence is refunded, and to Free when both are dead", async () => {
    const acc = await bare();
    const founder = await seed({ plan: "founder", state: "active", periodEnd: null, accountId: acc.accountId });
    await seed({ state: "active", periodEnd: Date.now() + 30 * DAY, accountId: acc.accountId });
    await env.DB.prepare("UPDATE purchases SET play_state = 'revoked' WHERE token_hash = ?").bind(founder).run();
    const phone = await addDevice(acc, false);
    expect(await entitlement(phone.token)).toMatchObject({ plan: "pro", productId: "code_pro" });
    await env.DB.prepare("UPDATE purchases SET play_state = 'revoked' WHERE account_id = ?").bind(acc.accountId).run();
    expect((await entitlement(phone.token)).plan).toBe("free");
  });

  it("picks the Pro that runs longest, and ignores a longer one that is on hold", async () => {
    const rows = [
      { token_hash: "a", plan: "pro", play_state: "active", period_end: Date.now() + 10 * DAY, checked_at: 1 },
      { token_hash: "b", plan: "pro", play_state: "grace", period_end: Date.now() + 20 * DAY, checked_at: 2 },
      { token_hash: "c", plan: "pro", play_state: "on_hold", period_end: Date.now() + 90 * DAY, checked_at: 3 },
    ] as unknown as PurchaseRow[];
    expect(bestPurchase(rows, Date.now())?.token_hash).toBe("b");
  });

  it("holds Founder to the 3 phones too: the 4th phone of a Founder account is Free with phone_limit", async () => {
    const acc = await bare();
    await seed({ plan: "founder", state: "active", periodEnd: null, accountId: acc.accountId });
    const phones = [];
    const base = Date.now() - 100_000;
    for (let i = 0; i < 4; i++) {
      const p = await addDevice(acc, false);
      await env.DB.prepare("UPDATE devices SET added_at = ?, last_used_at = ? WHERE device_id = ?").bind(base + i, base + i, p.deviceId).run();
      phones.push(p);
    }
    expect((await entitlement(phones[2]!.token)).plan).toBe("founder");
    expect(await entitlement(phones[3]!.token)).toMatchObject({ plan: "free", reason: "phone_limit" });
  });
});

describe("one purchase token, two accounts", () => {
  it("grants Pro to the account Play names and to nobody else, whoever sends the token first", async () => {
    const a = await signIn(google, `reuse-a-${crypto.randomUUID()}`);
    const b = await signIn(google, `reuse-b-${crypto.randomUUID()}`);
    const token = purchaseToken();
    play.answers.set(token, subscription({ obfuscated: await obfuscatedAccountId(a.accountId), acknowledged: true }));
    // B sends A's token first.
    const early = await verify(google, { productId: "code_pro", purchaseToken: token, session: b.session });
    expect(openStatement((await early.json()) as { statement: string; sig: string; kid: string })).not.toHaveProperty("accountId");
    expect((await env.DB.prepare("SELECT account_id FROM purchases WHERE token_hash = ?").bind(await sha256Url(token)).first())?.account_id).toBeNull();
    expect(await planFor(env, b.accountId, Date.now())).toBe("free");
    // A sends it and gets it; B sends it again and gets nothing of it.
    await verify(google, { productId: "code_pro", purchaseToken: token, session: a.session });
    await verify(google, { productId: "code_pro", purchaseToken: token, session: b.session });
    expect(await planFor(env, a.accountId, Date.now())).toBe("pro");
    expect(await planFor(env, b.accountId, Date.now())).toBe("free");
    const rows = await env.DB.prepare("SELECT account_id FROM purchases WHERE token_hash = ?").bind(await sha256Url(token)).all();
    expect(rows.results).toEqual([{ account_id: a.accountId }]);
  });

  it("keeps the first account that links a token with no named account, and refuses a second account's claim", async () => {
    const a = await signIn(google, `first-${crypto.randomUUID()}`);
    const b = await signIn(google, `second-${crypto.randomUUID()}`);
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    await verify(google, { productId: "code_pro", purchaseToken: token, session: a.session });
    const second = await verify(google, { productId: "code_pro", purchaseToken: token, session: b.session });
    expect(openStatement((await second.json()) as { statement: string; sig: string; kid: string })).not.toHaveProperty("accountId");
    expect(await planFor(env, a.accountId, Date.now())).toBe("pro");
    expect(await planFor(env, b.accountId, Date.now())).toBe("free");
    const bPhone = await addDevice({ accountId: b.accountId, session: b.session }, false);
    expect((await entitlement(bPhone.token)).plan).toBe("free");
  });

  it("gives one Founder token to one account only", async () => {
    const a = await signIn(google, `founder-a-${crypto.randomUUID()}`);
    const b = await signIn(google, `founder-b-${crypto.randomUUID()}`);
    const token = purchaseToken();
    play.answers.set(token, product(0, { obfuscated: await obfuscatedAccountId(a.accountId), acknowledged: true }));
    await verify(google, { productId: "code_founder", purchaseToken: token, session: b.session });
    await verify(google, { productId: "code_founder", purchaseToken: token, session: a.session });
    await verify(google, { productId: "code_founder", purchaseToken: token, session: b.session });
    expect(await planFor(env, a.accountId, Date.now())).toBe("pro");
    expect(await planFor(env, b.accountId, Date.now())).toBe("free");
    const sold = await env.DB.prepare("SELECT COUNT(*) AS n FROM founder_sales WHERE token_hash = ?").bind(await sha256Url(token)).first<{ n: number }>();
    expect(sold?.n).toBe(1);
  });

  it("does not move a linked row to a second account when Play's obfuscated ID changes to that account's", async () => {
    const a = await signIn(google, `move-a-${crypto.randomUUID()}`);
    const b = await signIn(google, `move-b-${crypto.randomUUID()}`);
    const token = purchaseToken();
    play.answers.set(token, subscription({ obfuscated: await obfuscatedAccountId(a.accountId), acknowledged: true }));
    await verify(google, { productId: "code_pro", purchaseToken: token, session: a.session });
    play.answers.set(token, subscription({ obfuscated: await obfuscatedAccountId(b.accountId), acknowledged: true }));
    await verify(google, { productId: "code_pro", purchaseToken: token, session: b.session });
    expect((await env.DB.prepare("SELECT account_id FROM purchases WHERE token_hash = ?").bind(await sha256Url(token)).first())?.account_id).toBe(a.accountId);
    expect(await planFor(env, b.accountId, Date.now())).toBe("free");
  });
});

describe("staging seed rows", () => {
  it("are not written by any server code: every purchases insert seals the token, a seed row has x'00'", async () => {
    const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const writers = Object.entries(sources)
      .filter(([, text]) => /INSERT\s+(OR\s+\w+\s+)?INTO\s+purchases/i.test(text))
      .map(([file]) => file);
    expect(writers).toEqual(["../src/purchases/store.ts"]);
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    expect((await verify(google, { productId: "code_pro", purchaseToken: token })).status).toBe(200);
    const row = await env.DB.prepare("SELECT LENGTH(token_sealed) AS n FROM purchases WHERE token_hash = ?").bind(await sha256Url(token)).first<{ n: number }>();
    expect(row!.n).toBeGreaterThan(16);
  });

  it("are never extended by the Cron: a row that cannot be opened keeps its period end and is asked again in a day", async () => {
    const acc = await bare();
    const periodEnd = Date.now() + 5 * DAY;
    const hash = await seed({ state: "active", periodEnd, accountId: acc.accountId, hash: "staging-seed-row" });
    await env.DB.prepare("UPDATE purchases SET next_check_at = 0 WHERE token_hash = ?").bind(hash).run();
    play.calls.length = 0;
    const lines = await captureLogs(async () => {
      expect(await recheckDue(env, parseKeyring(env.SEAL_KEY)!, 20, Date.now())).toBeGreaterThanOrEqual(0);
    });
    expect(play.calls).toHaveLength(0);
    expect(lines).toContain(JSON.stringify({ event: "recheck_failed", code: "unseal" }));
    const after = await env.DB.prepare("SELECT period_end, play_state, next_check_at FROM purchases WHERE token_hash = ?").bind(hash).first<{ period_end: number; play_state: string; next_check_at: number }>();
    expect(after).toMatchObject({ period_end: periodEnd, play_state: "active" });
    expect(after!.next_check_at).toBeGreaterThan(Date.now() + DAY - 60_000);
    // After its period end and the renewal grace the seed grants nothing, whatever the Cron does.
    await env.DB.prepare("UPDATE purchases SET period_end = ? WHERE token_hash = ?").bind(Date.now() - RENEWAL_GRACE_MS - 1, hash).run();
    expect(await planFor(env, acc.accountId, Date.now())).toBe("free");
  });

  it("have no prod counterpart in wrangler.toml: prod names no staging resource and sets no entitlement key", async () => {
    const prod = config
      .slice(config.indexOf("[env.prod]"))
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    const staging = config.slice(config.indexOf("[env.staging]"), config.indexOf("[env.prod]"));
    const stagingApp = /^FIREBASE_APP_ID = "([^"]+)"$/m.exec(staging)?.[1];
    const stagingDb = /^database_name = "([^"]+)"$/m.exec(staging)?.[1];
    expect(stagingApp).toBeDefined();
    expect(stagingDb).toBeDefined();
    expect(prod).toContain('name = "tarrasmart-code-api"');
    expect(prod).not.toMatch(/staging|ent-stg|ENTITLEMENT_KEY/);
    expect(prod).not.toContain(stagingApp!);
    expect(prod).not.toContain(stagingDb!);
    expect(prod).toContain('database_name = "tarrasmart-code-prod"');
  });
});

describe("rows that cannot be unsealed", () => {
  type Mutable = { ENVIRONMENT?: string; SEAL_KEY?: string };
  const saved = { ENVIRONMENT: env.ENVIRONMENT, SEAL_KEY: env.SEAL_KEY };

  afterEach(() => {
    setEnvironment(saved.ENVIRONMENT);
    (env as Mutable).SEAL_KEY = saved.SEAL_KEY;
  });

  async function seen(acc: TestAccount, phone: { token: string }): Promise<{ plan: string; claim: string; statement: string }> {
    const claim = JSON.parse(Buffer.from(phone.token.split(".")[1]!, "base64url").toString()) as { plan: string };
    return { plan: await planFor(env, acc.accountId, Date.now()), claim: claim.plan, statement: String((await entitlement(phone.token)).plan) };
  }

  it("keeps staging's seed row granting Pro in the plan, the statement and the token, as the staging Worker is configured", async () => {
    expect(env.ENVIRONMENT).toBe("staging");
    const acc = await bare();
    await seed({ state: "active", periodEnd: Date.now() + DAY, accountId: acc.accountId });
    expect(await seen(acc, await addDevice(acc, false))).toEqual({ plan: "pro", claim: "pro", statement: "pro" });
    setEnvironment("dev");
    expect((await seen(acc, await addDevice(acc, false))).plan).toBe("pro");
  });

  it("grants nothing on prod, or where the environment is unknown, from a seed row, in all three places", async () => {
    for (const environment of ["prod", undefined, "", "production"]) {
      const acc = await bare();
      await seed({ state: "active", periodEnd: Date.now() + DAY, accountId: acc.accountId });
      await seed({ plan: "founder", state: "active", periodEnd: null, accountId: acc.accountId });
      setEnvironment(environment);
      const phone = await addDevice(acc, false);
      expect(await seen(acc, phone), String(environment)).toEqual({ plan: "free", claim: "free", statement: "free" });
      expect(await isTrial(env, acc.accountId, Date.now())).toBe(false);
    }
  });

  it("still grants on prod from a purchase the Worker sealed itself, and from none sealed with another key, row or missing key", async () => {
    setEnvironment("prod");
    const a = await signIn(google, `prod-real-${crypto.randomUUID()}`);
    const token = purchaseToken();
    play.answers.set(token, subscription({ obfuscated: await obfuscatedAccountId(a.accountId), acknowledged: true }));
    expect((await verify(google, { productId: "code_pro", purchaseToken: token, session: a.session })).status).toBe(200);
    const phone = await addDevice({ accountId: a.accountId, session: a.session }, false);
    expect(await seen({ accountId: a.accountId, session: a.session }, phone)).toEqual({ plan: "pro", claim: "pro", statement: "pro" });
    const real = await env.DB.prepare("SELECT token_hash, token_sealed FROM purchases WHERE token_hash = ?").bind(await sha256Url(token)).first<{ token_hash: string; token_sealed: ArrayBuffer }>();

    // The same sealed bytes moved to another row no longer open (the associated data names the row).
    const b = await signIn(google, `prod-moved-${crypto.randomUUID()}`);
    await env.DB.prepare(
      "INSERT INTO purchases (token_hash, token_sealed, product_id, base_plan, offer, plan, source, play_state, period_end, checked_at, next_check_at, account_id, state_since, created_at) " +
        "VALUES ('moved-row', ?, 'code_pro', NULL, NULL, 'pro', 'subscription', 'active', ?, ?, ?, ?, ?, ?)",
    )
      .bind(real!.token_sealed, Date.now() + DAY, Date.now(), Date.now() + DAY, b.accountId, Date.now(), Date.now())
      .run();
    const movedPhone = await addDevice({ accountId: b.accountId, session: b.session }, false);
    expect(await seen({ accountId: b.accountId, session: b.session }, movedPhone)).toEqual({ plan: "free", claim: "free", statement: "free" });

    // A missing seal key is a deployment fault: the plan read fails (500) instead of answering Free.
    (env as Mutable).SEAL_KEY = undefined;
    await expect(planFor(env, a.accountId, Date.now())).rejects.toThrow("internal");
  });

  // Outside staging and dev a missing or malformed SEAL_KEY must not turn every paying account into a
  // signed Free (each phone would accept it as newer and drop Pro). `GET /v1/entitlement` and `POST /v1/device/token` answer 500 internal with one
  // `config_missing seal_key` line, as `POST /v1/purchases/verify` does, so phones keep their last state and offline grace.
  it("answers 500 internal, never a signed Free, on GET /v1/entitlement and POST /v1/device/token when SEAL_KEY is missing or malformed on prod", async () => {
    setEnvironment("prod");
    const a = await signIn(google, `prod-nokey-${crypto.randomUUID()}`);
    const token = purchaseToken();
    play.answers.set(token, subscription({ obfuscated: await obfuscatedAccountId(a.accountId), acknowledged: true }));
    expect((await verify(google, { productId: "code_pro", purchaseToken: token, session: a.session })).status).toBe(200);
    const acc = { accountId: a.accountId, session: a.session };
    const phone = await addDevice(acc, false);
    expect(await seen(acc, phone)).toEqual({ plan: "pro", claim: "pro", statement: "pro" });

    for (const broken of [undefined, "", "   ", "not-a-keyring", "k1:dG9vLXNob3J0", `${saved.SEAL_KEY},${saved.SEAL_KEY}`]) {
      (env as Mutable).SEAL_KEY = broken;
      const lines = await captureLogs(async () => {
        const res = await api("/v1/entitlement", { headers: { Authorization: `Bearer ${phone.token}` } });
        expect(res.status, String(broken)).toBe(500);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body).not.toHaveProperty("statement");
        expect((body.error as { code: string }).code).toBe("internal");
      });
      expect(lines, String(broken)).toContain(JSON.stringify({ event: "config_missing", code: "seal_key" }));
      // `POST /v1/device/token`: no device token with a `free` claim either.
      const issued = await deviceToken(phone.device);
      expect(issued.status, String(broken)).toBe(500);
      expect(issued.body).not.toHaveProperty("deviceToken");
    }

    // The key back: Pro in all three places again; nothing was written while it was missing.
    (env as Mutable).SEAL_KEY = saved.SEAL_KEY;
    expect(await seen(acc, await addDevice(acc, false))).toEqual({ plan: "pro", claim: "pro", statement: "pro" });
  });

  it("still answers Free without the key for an account that holds no live purchase, and keeps staging's seed rows without it", async () => {
    setEnvironment("prod");
    const free = await bare();
    const phone = await addDevice(free, false);
    // `POST /v1/account/session` seals the Firebase UID, so both accounts exist before the key goes.
    const seeded = await bare();
    await seed({ state: "active", periodEnd: Date.now() + DAY, accountId: seeded.accountId });
    (env as Mutable).SEAL_KEY = undefined;
    expect((await entitlement(phone.token)).plan).toBe("free");
    expect(await planFor(env, free.accountId, Date.now())).toBe("free");

    setEnvironment("staging");
    expect(await planFor(env, seeded.accountId, Date.now())).toBe("pro");
  });

  it("logs a row that does not open under a valid key on prod, and it grants nothing", async () => {
    setEnvironment("prod");
    const acc = await bare();
    await seed({ state: "active", periodEnd: Date.now() + DAY, accountId: acc.accountId });
    const lines = await captureLogs(async () => {
      expect(await planFor(env, acc.accountId, Date.now())).toBe("free");
    });
    expect(lines).toContain(JSON.stringify({ event: "seal_open_failed", code: "purchase", count: 1 }));
  });
});

