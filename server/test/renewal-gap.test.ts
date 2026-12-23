// A paying subscriber keeps Pro between Play's renewal at the period end and the server's next Play check, for a
// bounded renewal grace; any dead answer from Play ends it at once.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { parseKeyring } from "../src/crypto/keyring";
import { isTrial, planFor } from "../src/devices/plan";
import { recheckDue, runPurchaseChecks, VOIDED_HOUR } from "../src/purchases/cron";
import { clearPlayCache } from "../src/purchases/play";
import { grants, nextCheckAt, RENEWAL_GRACE_MS, RENEWAL_RECHECK_MS } from "../src/purchases/state";
import { clearStatementCache } from "../src/purchases/statement";
import { obfuscatedAccountId } from "../src/purchases/store";
import { signIn } from "./accounts";
import { api, captureLogs } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { addDevice, type TestAccount } from "./link";
import { openStatement, type PlayMock, purchaseToken, servePlay, sha256Url, subscription, setEnvironment, verify, markVoidedRead } from "./play";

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

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A time on the same day that is not the voided-list hour, so a run re-checks only. */
function notVoidedHour(t: number): number {
  return new Date(t).getUTCHours() === VOIDED_HOUR ? t + 2 * HOUR : t;
}

interface Buyer extends TestAccount {
  token: string;
  hash: string;
}

/** A signed-in account whose Play subscription the Worker verified (and sealed) itself. */
async function buyer(answer: Parameters<typeof subscription>[0] = {}): Promise<Buyer> {
  const { session, accountId } = await signIn(google, `renewal-${crypto.randomUUID()}`);
  const token = purchaseToken();
  play.answers.set(token, subscription({ acknowledged: true, obfuscated: await obfuscatedAccountId(accountId), ...answer }));
  expect((await verify(google, { productId: "code_pro", purchaseToken: token, session })).status).toBe(200);
  return { session, accountId, token, hash: await sha256Url(token) };
}

/** The stored period end moved to [periodEnd]: Play renewed (or not) after the Worker's last check. */
async function staleUntil(b: Buyer, periodEnd: number, playState?: string): Promise<void> {
  await env.DB.prepare("UPDATE purchases SET period_end = ?, play_state = COALESCE(?, play_state) WHERE token_hash = ?")
    .bind(periodEnd, playState ?? null, b.hash)
    .run();
}

async function onlyDue(hashes: string[]): Promise<void> {
  await env.DB.prepare("UPDATE purchases SET next_check_at = 9000000000000").run();
  for (const h of hashes) {
    await env.DB.prepare("UPDATE purchases SET next_check_at = 0 WHERE token_hash = ?").bind(h).run();
  }
}

async function row(hash: string): Promise<Record<string, unknown> | null> {
  return env.DB.prepare("SELECT * FROM purchases WHERE token_hash = ?").bind(hash).first();
}

/** What the server says about the account in all three places: the plan reads, a new device token, the statement. */
async function seen(acc: TestAccount): Promise<{ plan: string; claim: string; statement: string }> {
  const phone = await addDevice(acc, false);
  const claim = JSON.parse(Buffer.from(phone.token.split(".")[1]!, "base64url").toString()) as { plan: string };
  const res = await api("/v1/entitlement", { headers: { Authorization: `Bearer ${phone.token}` } });
  expect(res.status).toBe(200);
  const statement = await openStatement((await res.json()) as { statement: string; sig: string; kid: string });
  return { plan: await planFor(env, acc.accountId, Date.now()), claim: claim.plan, statement: String(statement.plan) };
}

const PRO = { plan: "pro", claim: "pro", statement: "pro" };
const FREE = { plan: "free", claim: "free", statement: "free" };

describe("renewal gap", () => {
  it("keeps a monthly subscriber Pro after the stored period end until the Cron hears Play's renewal", async () => {
    const b = await buyer({ basePlan: "monthly" });
    await staleUntil(b, Date.now() - MINUTE);
    expect(await seen(b)).toEqual(PRO);

    play.answers.set(b.token, subscription({ acknowledged: true, basePlan: "monthly", expiry: Date.now() + 30 * DAY }));
    await onlyDue([b.hash]);
    await runPurchaseChecks(env, notVoidedHour(Date.now()));
    const after = await row(b.hash);
    expect(after?.period_end as number).toBeGreaterThan(Date.now() + 29 * DAY);
    expect(after?.play_state).toBe("active");
    expect(await seen(b)).toEqual(PRO);
  });

  it("asks Play right at the period end, then at every hourly run while the renewal is not seen", async () => {
    const now = Date.now();
    expect(nextCheckAt("active", now + 5 * MINUTE, now, now)).toBe(now + 5 * MINUTE);
    expect(nextCheckAt("canceled", now + 3 * DAY, now, now)).toBe(now + DAY);
    // Play answered "active" with the old expiry (the renewal not settled yet): asked again at the next run, not in a day.
    expect(nextCheckAt("active", now - MINUTE, now, now)).toBe(now + RENEWAL_RECHECK_MS);
    expect(nextCheckAt("trial", now - HOUR, now, now)).toBe(now + RENEWAL_RECHECK_MS);
    // Past the grace, or a dead state: daily; expired and revoked wait for the end of retention.
    expect(nextCheckAt("active", now - RENEWAL_GRACE_MS - 1, now, now)).toBe(now + DAY);
    // On hold is asked every hour, so a fixed payment gives Pro back within the hour.
    expect(nextCheckAt("on_hold", now - MINUTE, now, now)).toBe(now + HOUR);

    const b = await buyer({ expiry: now + 5 * MINUTE });
    expect((await row(b.hash))?.next_check_at).toBe(now + 5 * MINUTE);
  });

  it("keeps Pro when Play answers active with an expiry not yet moved, and re-checks it at the next run", async () => {
    const b = await buyer();
    // The expiry is taken from the run's own time; inside the voided hour `notVoidedHour` moves the run 2 h on,
    // which put an expiry taken from the wall clock past the 10-minute step (the test failed between 03:00 and 04:00 UTC).
    const at = notVoidedHour(Date.now());
    play.answers.set(b.token, subscription({ acknowledged: true, expiry: at - 5 * MINUTE }));
    await onlyDue([b.hash]);
    await runPurchaseChecks(env, at);
    expect((await row(b.hash))?.next_check_at).toBe(at + RENEWAL_RECHECK_MS);
    expect(await seen(b)).toEqual(PRO);
  });

  it("carries a trial that Play converted to paid: Pro through the gap, then a full account at the re-check", async () => {
    const b = await buyer({ trial: true, offer: "trial14" });
    await staleUntil(b, Date.now() - 2 * MINUTE);
    expect(await seen(b)).toEqual(PRO);
    expect(await isTrial(env, b.accountId, Date.now())).toBe(true);

    play.answers.set(b.token, subscription({ acknowledged: true, expiry: Date.now() + 30 * DAY }));
    await onlyDue([b.hash]);
    await runPurchaseChecks(env, notVoidedHour(Date.now()));
    expect((await row(b.hash))?.play_state).toBe("active");
    expect(await isTrial(env, b.accountId, Date.now())).toBe(false);
    expect(await seen(b)).toEqual(PRO);
  });

  // Play never renews a canceled subscription, so it gets no grace: Free at its period end, before any re-check.
  it("ends a canceled subscription at its period end, without waiting for the re-check, and a canceled trial too", async () => {
    for (const trial of [false, true]) {
      const b = await buyer({ state: "SUBSCRIPTION_STATE_CANCELED", expiry: Date.now() + DAY, trial });
      expect((await row(b.hash))?.play_state).toBe("canceled");
      expect(await seen(b)).toEqual(PRO);
      await staleUntil(b, Date.now() - 1_000);
      expect(await seen(b), `trial ${trial}`).toEqual(FREE);
      expect(grants("canceled", 1_000, 1_001)).toBe(false);
      play.answers.set(b.token, subscription({ acknowledged: true, state: "SUBSCRIPTION_STATE_CANCELED", expiry: Date.now() - MINUTE }));
      await onlyDue([b.hash]);
      await runPurchaseChecks(env, notVoidedHour(Date.now()));
      expect((await row(b.hash))?.play_state).toBe("expired");
      expect(await seen(b)).toEqual(FREE);
    }
  });

  it("ends Pro at once, inside the grace, when Play answers expired, on hold, paused, pending or no longer knows the token", async () => {
    const answers: [string | null, string][] = [
      ["SUBSCRIPTION_STATE_EXPIRED", "expired"],
      ["SUBSCRIPTION_STATE_ON_HOLD", "on_hold"],
      ["SUBSCRIPTION_STATE_PAUSED", "paused"],
      ["SUBSCRIPTION_STATE_PENDING", "pending"],
      [null, "expired"],
    ];
    for (const [state, stored] of answers) {
      const b = await buyer();
      await staleUntil(b, Date.now() - MINUTE);
      if (state === null) {
        play.answers.delete(b.token);
      } else {
        play.answers.set(b.token, subscription({ acknowledged: true, state, expiry: Date.now() - MINUTE }));
      }
      await onlyDue([b.hash]);
      await runPurchaseChecks(env, notVoidedHour(Date.now()));
      expect((await row(b.hash))?.play_state, String(state)).toBe(stored);
      expect(await seen(b), String(state)).toEqual(FREE);
    }
  });

  // A refund inside the grace reaches the Worker as a voided entry, which makes the row due; the
  // re-check in the same run lets Play decide. Revoked in Play: Free at once. Refunded without revoking: Pro stays.
  it("ends Pro at once for a refund Play revoked inside the grace, and keeps it for a refund without revoking", async () => {
    const hour3 = new Date();
    hour3.setUTCHours(VOIDED_HOUR, 5, 0, 0);
    const revoked = await buyer();
    const end = Date.now() - MINUTE;
    await staleUntil(revoked, end);
    await onlyDue([]);
    play.voided = [revoked.token];
    play.answers.set(revoked.token, subscription({ state: "SUBSCRIPTION_STATE_EXPIRED", acknowledged: true, expiry: end }));
    await runPurchaseChecks(env, hour3.getTime());
    expect((await row(revoked.hash))?.play_state).toBe("expired");
    expect(await seen(revoked)).toEqual(FREE);
    const s = await openStatement((await (await verify(google, { productId: "code_pro", purchaseToken: revoked.token, session: revoked.session })).json()) as {
      statement: string;
      sig: string;
      kid: string;
    });
    expect([s.plan, s.playState]).toEqual(["free", "expired"]);

    const kept = await buyer();
    await staleUntil(kept, end);
    await onlyDue([]);
    play.voided = [kept.token];
    play.answers.set(kept.token, subscription({ acknowledged: true, expiry: Date.now() + 30 * DAY }));
    await runPurchaseChecks(env, hour3.getTime());
    expect((await row(kept.hash))?.play_state).toBe("active");
    expect(await seen(kept)).toEqual(PRO);
  });

  it("bounds the grace: 48 hours after the stored period end the account is Free in all three places", async () => {
    const inside = await buyer();
    await staleUntil(inside, Date.now() - RENEWAL_GRACE_MS + 10 * MINUTE);
    expect(await seen(inside)).toEqual(PRO);
    const outside = await buyer();
    await staleUntil(outside, Date.now() - RENEWAL_GRACE_MS - MINUTE);
    expect(await seen(outside)).toEqual(FREE);
    expect(grants("active", 1_000, 1_000 + RENEWAL_GRACE_MS - 1)).toBe(true);
    expect(grants("active", 1_000, 1_000 + RENEWAL_GRACE_MS)).toBe(false);
    for (const dead of ["on_hold", "paused", "pending", "expired", "revoked"] as const) {
      expect(grants(dead, 1_000, 999), dead).toBe(false);
      expect(grants(dead, 1_000, 1_001), dead).toBe(false);
    }
  });

  it("keeps Pro while Play is down inside the grace, says so, then Free with its own line once the grace ran out", async () => {
    const b = await buyer();
    await staleUntil(b, Date.now() - HOUR);
    await onlyDue([b.hash]);
    play.status = 503;
    const lines = await captureLogs(() => runPurchaseChecks(env, notVoidedHour(Date.now())));
    expect(lines).toContain(JSON.stringify({ event: "renewal_unconfirmed", code: "in_grace" }));
    expect(lines).toContain(JSON.stringify({ event: "cron_failed", code: "recheck_play_unavailable" }));
    expect((await row(b.hash))?.next_check_at).toBe(0);
    expect(await seen(b)).toEqual(PRO);

    await staleUntil(b, Date.now() - RENEWAL_GRACE_MS - HOUR);
    const later = await captureLogs(() => runPurchaseChecks(env, notVoidedHour(Date.now())));
    expect(later).toContain(JSON.stringify({ event: "renewal_unconfirmed", code: "grace_ended" }));
    expect(await seen(b)).toEqual(FREE);

    // A subscription whose period has not ended yet is no renewal question: only the run's own line.
    play.status = undefined;
    const fresh = await buyer();
    await onlyDue([fresh.hash]);
    play.status = 503;
    const quiet = await captureLogs(() => runPurchaseChecks(env, notVoidedHour(Date.now())));
    expect(quiet.some((l) => l.includes("renewal_unconfirmed"))).toBe(false);
  });

  it("never lets the grace pass Pro to a forged token, or to another account's purchase", async () => {
    const forger = await signIn(google, `forger-${crypto.randomUUID()}`);
    const forged = purchaseToken();
    const res = await verify(google, { productId: "code_pro", purchaseToken: forged, session: forger.session });
    expect(res.status).toBe(422);
    expect(await row(await sha256Url(forged))).toBeNull();
    expect(await planFor(env, forger.accountId, Date.now())).toBe("free");

    // The victim's purchase is in its renewal grace; the thief replays its token while signed in.
    const victim = await buyer();
    await staleUntil(victim, Date.now() - MINUTE);
    const thief = await signIn(google, `thief-${crypto.randomUUID()}`);
    const s = await openStatement((await (await verify(google, { productId: "code_pro", purchaseToken: victim.token, session: thief.session })).json()) as {
      statement: string;
      sig: string;
      kid: string;
    });
    expect(s).not.toHaveProperty("accountId");
    expect((await row(victim.hash))?.account_id).toBe(victim.accountId);
    expect(await seen({ accountId: thief.accountId, session: thief.session })).toEqual(FREE);
  });

  // The grace never revives a row whose token cannot be unsealed on prod.
  it("grants nothing on prod from a row that cannot be unsealed, inside the grace too", async () => {
    const saved = env.ENVIRONMENT;
    try {
      const b = await buyer();
      await staleUntil(b, Date.now() - MINUTE);
      await env.DB.prepare("UPDATE purchases SET token_sealed = x'00' WHERE token_hash = ?").bind(b.hash).run();
      setEnvironment("prod");
      expect(await seen(b)).toEqual(FREE);
      // The Cron cannot ask Play about it either: it says why and waits a day, never granting.
      await onlyDue([b.hash]);
      const lines = await captureLogs(async () => {
        await recheckDue(env, parseKeyring(env.SEAL_KEY)!, 5, Date.now());
      });
      expect(lines).toContain(JSON.stringify({ event: "recheck_failed", code: "unseal" }));
      expect(await seen(b)).toEqual(FREE);
    } finally {
      setEnvironment(saved);
    }
  });

  it("measures the grace on the server's clock from Play's period end only, whatever the row's check time says", async () => {
    const b = await buyer();
    // Another Worker instance with a clock ahead wrote the check time: it neither extends nor shortens the grace.
    await env.DB.prepare("UPDATE purchases SET checked_at = ?, period_end = ? WHERE token_hash = ?")
      .bind(Date.now() + 10 * MINUTE, Date.now() - RENEWAL_GRACE_MS - MINUTE, b.hash)
      .run();
    expect(await seen(b)).toEqual(FREE);
    await env.DB.prepare("UPDATE purchases SET checked_at = ?, period_end = ? WHERE token_hash = ?")
      .bind(Date.now() - 3 * DAY, Date.now() - MINUTE, b.hash)
      .run();
    expect(await seen(b)).toEqual(PRO);

    // Play's clock a few seconds behind the Worker's: an active answer whose expiry just passed still grants.
    const skewed = await buyer({ expiry: Date.now() - 5_000 });
    expect(await seen(skewed)).toEqual(PRO);
  });
});

async function entitlementOf(token: string): Promise<Record<string, unknown>> {
  const res = await api("/v1/entitlement", { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return openStatement((await res.json()) as { statement: string; sig: string; kid: string });
}

function claimOf(token: string): string {
  return (JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { plan: string }).plan;
}

/** A phone that registered, got its token and used it once (`GET /v1/entitlement`), so it is counted from now on. */
async function usedPhone(acc: TestAccount): Promise<{ deviceId: string; token: string; first: Record<string, unknown> }> {
  const p = await addDevice(acc, false);
  return { deviceId: p.deviceId, token: p.token, first: await entitlementOf(p.token) };
}

describe("renewal grace and the statement", () => {
  it("keeps checkedAt at the last real Play answer, never the time of the grace answer", async () => {
    const b = await buyer();
    const checked = (await row(b.hash))?.checked_at as number;
    await staleUntil(b, Date.now() - MINUTE);
    const s = await entitlementOf((await addDevice(b, false)).token);
    expect(s.plan).toBe("pro");
    expect(s.checkedAt).toBe(checked);
    expect(s.periodEnd as number).toBeLessThan(Date.now());
  });

  it("applies the 3-phone limit inside the grace, in GET /v1/entitlement and in the device token claim", async () => {
    const b = await buyer();
    await staleUntil(b, Date.now() - MINUTE);
    const phones = [await usedPhone(b), await usedPhone(b), await usedPhone(b)];
    for (const p of phones) {
      expect(p.first.plan).toBe("pro");
      expect(claimOf(p.token)).toBe("pro");
    }
    const fourth = await usedPhone(b);
    expect(fourth.first).toMatchObject({ plan: "free", reason: "phone_limit" });
    expect(claimOf(fourth.token)).toBe("free");
  });
});
