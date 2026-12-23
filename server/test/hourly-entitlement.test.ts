// Entitlement changes from Play reach the Worker at most one hour late, not daily. A refund or
// chargeback is read from Play's voided list in every hourly purchase run (not only the day's run at VOIDED_HOUR), and
// an on-hold or paused subscription is asked again every hour, so a fixed payment gives Pro back within the hour. Every
// step runs through `POST /v1/purchases/verify` and the Cron's real purchase run (`runPurchaseChecks`); Play is the test stand-in.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { runPurchaseChecks, VOIDED_HOUR, VOIDED_MAX_LOOKBACK_MS, VOIDED_OVERLAP_MS } from "../src/purchases/cron";
import { clearPlayCache } from "../src/purchases/play";
import { HELD_RECHECK_MS, HOUR_MS, nextCheckAt } from "../src/purchases/state";
import { clearStatementCache } from "../src/purchases/statement";
import { type Google, newGoogle, serveGoogle } from "./google";
import { type PlayMock, product, purchaseToken, servePlay, sha256Url, subscription, verify } from "./play";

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
  await env.DB.prepare("DELETE FROM purchases").run();
  await env.DB.prepare("DELETE FROM founder_sales").run();
  await env.DB.prepare("DELETE FROM usage_daily WHERE metric IN ('voided_read', 'voided_upto') OR metric LIKE 'voided_page:%'").run();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Today (UTC) at `hour`:04, the minute the hourly purchase run takes (slot 4). */
function at(hour: number, base = Date.now()): number {
  const d = new Date(base);
  d.setUTCHours(hour, 4, 0, 0);
  return d.getTime();
}

/** An hour of the day other than VOIDED_HOUR and the hour after it, so only the new hourly read can apply a void. */
const LATER = (VOIDED_HOUR + 7) % 24;

async function row(token: string): Promise<{ play_state: string; next_check_at: number } | null> {
  return env.DB.prepare("SELECT play_state, next_check_at FROM purchases WHERE token_hash = ?")
    .bind(await sha256Url(token))
    .first<{ play_state: string; next_check_at: number }>();
}

/** The `startTime` of every voided-list call Play saw. */
function voidedStarts(): number[] {
  return play.calls
    .filter((c) => c.url.includes("/purchases/voidedpurchases"))
    .map((c) => Number(new URL(c.url).searchParams.get("startTime")));
}

async function buyFounder(): Promise<string> {
  const token = purchaseToken();
  play.answers.set(token, product(0, { acknowledged: true }));
  const res = await verify(google, { productId: "code_founder", purchaseToken: token });
  expect(res.status).toBe(200);
  expect((await row(token))?.play_state).toBe("active");
  return token;
}

describe("refunds and chargebacks reach the plan within the hour", () => {
  it("revokes a refunded Founder licence in the next hourly run, after the day's sweep already ran", async () => {
    const token = await buyFounder();
    // The day's 3-day sweep ran at VOIDED_HOUR with nothing voided.
    await runPurchaseChecks(env, at(VOIDED_HOUR));
    expect((await row(token))?.play_state).toBe("active");

    // The buyer is refunded later in the day: Play lists the void.
    play.voided = [token];
    await runPurchaseChecks(env, at(LATER));

    expect((await row(token))?.play_state).toBe("revoked");
    const sale = await env.DB.prepare("SELECT voided_at FROM founder_sales WHERE token_hash = ?").bind(await sha256Url(token)).first<{ voided_at: number | null }>();
    expect(sale?.voided_at).not.toBeNull();
  });

  it("makes a refunded subscription due at once, so Play's own state ends it in the same run", async () => {
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    expect((await verify(google, { productId: "code_pro", purchaseToken: token })).status).toBe(200);
    await runPurchaseChecks(env, at(VOIDED_HOUR));

    // Refunded and revoked in Play: the subscription is EXPIRED there.
    play.answers.set(token, subscription({ acknowledged: true, state: "SUBSCRIPTION_STATE_EXPIRED", expiry: Date.now() - 1000 }));
    play.voided = [token];
    await runPurchaseChecks(env, at(LATER));
    expect((await row(token))?.play_state).toBe("expired");
  });

  it("reads each hour from the last complete read less the overlap, and the whole look-back once a day", async () => {
    // A `POST /v1/purchases/verify` call first: Google's access token is then cached, so a run at another time of today never signs its
    // token request with a time the stand-in's clock check refuses (a run more than an hour in the past).
    await buyFounder();
    const sweepAt = at(VOIDED_HOUR);
    play.calls.length = 0;
    await runPurchaseChecks(env, sweepAt);
    // No complete read on record: the first read covers all 30 days Play keeps; a sweep after one reads 3 days.
    expect(voidedStarts()).toEqual([sweepAt - VOIDED_MAX_LOOKBACK_MS]);
    await runPurchaseChecks(env, sweepAt + 86_400_000);
    expect(voidedStarts().at(-1)).toBe(sweepAt + 86_400_000 - 3 * 86_400_000);

    const next = sweepAt + 86_400_000 + HOUR_MS;
    await runPurchaseChecks(env, next);
    expect(voidedStarts().at(-1)).toBe(sweepAt + 86_400_000 - VOIDED_OVERLAP_MS);
    expect(await env.DB.prepare("SELECT MAX(value) AS value FROM usage_daily WHERE metric = 'voided_upto'").first<{ value: number }>()).toEqual({ value: next });
  });

  it("covers a failed hourly read: the next run starts from the last read that worked", async () => {
    // Bought first, so Google's access token is cached (see above); the list voids it only in the third run.
    const token = await buyFounder();
    const first = at(LATER);
    await runPurchaseChecks(env, first);
    play.voidedStatus = 500;
    await runPurchaseChecks(env, first + HOUR_MS);
    play.voidedStatus = undefined;
    play.voided = [token];
    await runPurchaseChecks(env, first + 2 * HOUR_MS);
    expect(voidedStarts().at(-1)).toBe(first - VOIDED_OVERLAP_MS);
    expect((await row(token))?.play_state).toBe("revoked");
  });
});

describe("on hold and paused subscriptions are asked every hour", () => {
  it("schedules an on-hold or paused row an hour ahead, not a day", () => {
    const now = Date.now();
    for (const state of ["on_hold", "paused"] as const) {
      expect(nextCheckAt(state, now - 1000, now, now)).toBe(now + HELD_RECHECK_MS);
    }
    expect(HELD_RECHECK_MS).toBeLessThanOrEqual(HOUR_MS);
  });

  it("gives Pro back within the hour once the payment is fixed", async () => {
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true, state: "SUBSCRIPTION_STATE_ON_HOLD", expiry: Date.now() - 60_000 }));
    expect((await verify(google, { productId: "code_pro", purchaseToken: token })).status).toBe(200);
    const held = await row(token);
    expect(held?.play_state).toBe("on_hold");
    expect(held!.next_check_at).toBeLessThanOrEqual(Date.now() + HOUR_MS);

    // The user fixes the payment in Play; the next hourly run (or the minute re-checks) asks Play again.
    play.answers.set(token, subscription({ acknowledged: true, expiry: Date.now() + 30 * 86_400_000 }));
    await runPurchaseChecks(env, held!.next_check_at);
    expect((await row(token))?.play_state).toBe("active");
  });

  it("pulls an on-hold row stored under the old daily rule into the hour", async () => {
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true, state: "SUBSCRIPTION_STATE_ON_HOLD", expiry: Date.now() - 60_000 }));
    expect((await verify(google, { productId: "code_pro", purchaseToken: token })).status).toBe(200);
    const now = Date.now();
    // A row written with the older schedule: due a day later.
    await env.DB.prepare("UPDATE purchases SET next_check_at = ? WHERE token_hash = ?").bind(now + 86_400_000, await sha256Url(token)).run();
    await runPurchaseChecks(env, now);
    expect((await row(token))!.next_check_at).toBeLessThanOrEqual(now + HOUR_MS);
  });

  // The hourly pull-forward undid the 2 to 6 hour backoff of every failing on-hold or paused row.
  it("keeps the failure backoff of an on-hold or paused row (negative)", async () => {
    const now = Date.now();
    const rows: { token: string; column: string; state: string }[] = [];
    for (const [state, column] of [
      ["SUBSCRIPTION_STATE_ON_HOLD", "check_failures"],
      ["SUBSCRIPTION_STATE_PAUSED", "check_failures"],
      ["SUBSCRIPTION_STATE_ON_HOLD", "renewal_stop_failures"],
    ] as const) {
      const token = purchaseToken();
      play.answers.set(token, subscription({ acknowledged: true, state, expiry: now - 60_000 }));
      expect((await verify(google, { productId: "code_pro", purchaseToken: token })).status).toBe(200);
      // As the Cron leaves a row Play answered a row-specific failure about (or a failed renewal stop): 4 hours out.
      await env.DB.prepare(`UPDATE purchases SET next_check_at = ?, ${column} = 2 WHERE token_hash = ?`)
        .bind(now + 4 * HOUR_MS, await sha256Url(token))
        .run();
      rows.push({ token, column, state });
    }
    await runPurchaseChecks(env, now);
    for (const r of rows) {
      expect((await row(r.token))!.next_check_at, `${r.state} ${r.column}`).toBe(now + 4 * HOUR_MS);
    }
  });
});
