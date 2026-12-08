// The hourly Cron's purchase jobs: due re-checks with Play, once a day the voided list,
// and the end of retention for expired and revoked rows. Real-time notifications are not used.
import { parseKeyring, type KeyEntry } from "../crypto/keyring";
import { unseal } from "../crypto/seal";
import { blobBytes } from "../crypto/encoding";
import type { Env } from "../env";
import { ApiError } from "../http/errors";
import { logEvent } from "../log/redact";
import { acknowledge, listVoided, playConfigured, PlayUnavailable } from "./play";
import { askPlay } from "./route";
import { RENEWING_STATES } from "../devices/plan";
import { DAY_MS, isRenewing, needsAcknowledgement, type PlayPurchase, RENEWAL_GRACE_MS, RETENTION_MS } from "./state";
import { founderJustBought, markRenewalStops, type StopRow, stopRenewal, stopsRenewal } from "./renewal-stop";
import { keepsLastState, type PurchaseRow, tokenHash, writePurchase } from "./store";

/**
 * Play calls per run. The free plan allows 50 subrequests per invocation, D1 queries included (a `batch()` is one), and
 * in the hourly run the quota watch and the relay budget run in the same invocation; each re-check is one Play call
 * (two with an acknowledgement) and one D1 batch, so 20 calls stay under 50 with the run's own reads.
 */
export const RECHECK_LIMIT = 20;
/**
 * The Cron fires every minute (`* * * * *`) and the 59 runs between hours do re-checks
 * only ([runPurchaseRechecks]), each up to this many Play calls: 24 x 20 + 1,416 x 20 = 28,800 a day (the voided hour
 * gives up 5). A run takes only the rows that are due, so the spend grows with the live purchases (each due about
 * daily) and an idle minute costs one indexed query. Has the numbers for 10,000 live purchases.
 */
export const MINUTE_RECHECK_LIMIT = 20;
/** The voided list is read in the run of this UTC hour, which then re-checks fewer rows. */
export const VOIDED_HOUR = 3;
export const VOIDED_RECHECK_LIMIT = 15;
/** Each daily read looks back 3 days, so one failed run loses nothing. */
const VOIDED_LOOKBACK_MS = 3 * DAY_MS;
const VOIDED_PAGES = 2;
/**
 * A row Play keeps failing on alone waits this long after its first failure, doubling with each next
 * one up to [RECHECK_BACKOFF_MAX_MS], so it never holds the rows behind it (renewals inside their grace among them).
 */
export const RECHECK_BACKOFF_FIRST_MS = 15 * 60_000;
export const RECHECK_BACKOFF_MAX_MS = 6 * 3_600_000;
/** The same per-row failure on this many rows in a row means Play is down for everyone: the run stops. */
export const SAME_FAILURE_STOP = 3;
/** D1 binds at most 100 parameters per statement. */
const IN_CHUNK = 90;

export async function runPurchaseChecks(env: Env, now = Date.now()): Promise<void> {
  await env.DB.prepare("DELETE FROM purchases WHERE play_state IN ('expired', 'revoked') AND state_since <= ?").bind(now - RETENTION_MS).run();
  if (!playConfigured(env)) {
    logEvent("cron_skipped", { code: "play_service_account" });
    return;
  }
  const sealKeys = parseKeyring(env.SEAL_KEY);
  if (sealKeys === null) {
    logEvent("config_missing", { code: "seal_key" });
    return;
  }
  let budget = RECHECK_LIMIT;
  if (new Date(now).getUTCHours() === VOIDED_HOUR) {
    budget = VOIDED_RECHECK_LIMIT;
    try {
      await revokeVoided(env, now);
    } catch (e) {
      logEvent("cron_failed", { code: e instanceof ApiError ? `voided_${e.code}` : "voided" });
    }
  }
  await recheckLogged(env, sealKeys, budget, now);
}

/** The re-check runs between the hours: due rows only, renewals inside their grace first; no voided list, no retention. */
export async function runPurchaseRechecks(env: Env, now = Date.now()): Promise<void> {
  if (!playConfigured(env)) {
    return;
  }
  const sealKeys = parseKeyring(env.SEAL_KEY);
  if (sealKeys === null) {
    return;
  }
  await recheckLogged(env, sealKeys, MINUTE_RECHECK_LIMIT, now);
}

async function recheckLogged(env: Env, sealKeys: KeyEntry[], budget: number, now: number): Promise<void> {
  try {
    await recheckDue(env, sealKeys, budget, now);
  } catch (e) {
    logEvent("cron_failed", { code: e instanceof ApiError ? `recheck_${e.code}` : "recheck" });
  }
}

/**
 * The daily voided list. A one-time product (Founder) has one order per purchase token, so its entry revokes
 * the row and voids its sale at once, as before. A subscription token covers every renewal
 * order, and Play lists a refund of any one of them under the same token (an old renewal refunded, or the current period
 * refunded "without revoking"), so the entry alone says nothing about the subscription now. Its row is made due at once
 * instead (renewals inside their grace still go first) and the re-check lets Play's own subscription state decide: a
 * revoked subscription is `EXPIRED` in Play and ends there; one Play keeps active keeps Pro until Play ends it. Answers
 * the number of rows revoked.
 */
export async function revokeVoided(env: Env, now: number): Promise<number> {
  const hashes: string[] = [];
  let page: string | undefined;
  for (let i = 0; i < VOIDED_PAGES; i++) {
    const answer = await listVoided(env, now - VOIDED_LOOKBACK_MS, now, page);
    for (const token of answer.tokens) {
      hashes.push(await tokenHash(token));
    }
    page = answer.next;
    if (page === undefined) {
      break;
    }
  }
  let revoked = 0;
  let rechecks = 0;
  for (let i = 0; i < hashes.length; i += IN_CHUNK) {
    const chunk = hashes.slice(i, i + IN_CHUNK);
    const marks = chunk.map(() => "?").join(", ");
    const [purchases, subscriptions] = await env.DB.batch([
      env.DB
        .prepare(
          "UPDATE purchases SET play_state = 'revoked', state_since = ?, next_check_at = ?, owner_gid_hash = NULL " +
            `WHERE product_id <> 'code_pro' AND play_state != 'revoked' AND token_hash IN (${marks})`,
        )
        .bind(now, now + RETENTION_MS, ...chunk),
      env.DB
        .prepare(
          "UPDATE purchases SET next_check_at = MIN(next_check_at, ?) " +
            `WHERE product_id = 'code_pro' AND play_state NOT IN ('expired', 'revoked') AND token_hash IN (${marks})`,
        )
        .bind(now, ...chunk),
      env.DB.prepare(`UPDATE founder_sales SET voided_at = ? WHERE voided_at IS NULL AND token_hash IN (${marks})`).bind(now, ...chunk),
    ]);
    revoked += purchases?.meta.changes ?? 0;
    rechecks += subscriptions?.meta.changes ?? 0;
  }
  if (rechecks > 0) {
    logEvent("voided_subscription", { code: "recheck", count: rechecks });
  }
  return revoked;
}

type DueRow = StopRow;

/** The wait before a row's next re-check after its `failures`-th failure in a row (1 is the first): 15 min doubling, at most 6 h. */
export function recheckBackoff(failures: number): number {
  return Math.min(RECHECK_BACKOFF_FIRST_MS * 2 ** Math.min(Math.max(failures - 1, 0), 16), RECHECK_BACKOFF_MAX_MS);
}

/**
 * Play did not answer about a subscription past its stored period end. Inside the renewal grace it keeps
 * Pro and says so; once the grace ran out it is Free until Play answers, and that has its own line.
 */
function renewalUnconfirmed(row: PurchaseRow, now: number): void {
  if (row.period_end === null || row.period_end > now || !isRenewing(row.play_state)) {
    return;
  }
  logEvent("renewal_unconfirmed", { code: now < row.period_end + RENEWAL_GRACE_MS ? "in_grace" : "grace_ended" });
}

/**
 * Re-checks due rows: renewals inside their renewal grace first (a paid renewal is confirmed before the grace ends),
 * then the oldest due. Play not knowing a token any more ends it as `expired`, except a held Founder licence
 * ([keepsLastState]).
 *
 *Play failing on one row alone (a 4xx it does not document for unknown tokens, or a body it cannot
 * read) moves that row on by [recheckBackoff] and the run goes on to the next row; the row keeps its state and period
 * end, so this path never ends a plan (a renewal keeps its grace, which runs from its period end). Play or Google down
 * for everyone (network, auth, a 5xx, 403 or 429), or the same failure on [SAME_FAILURE_STOP] rows in a row, stops the
 * run and leaves the row and the rest due for the next one.
 */
export async function recheckDue(env: Env, sealKeys: KeyEntry[], budget: number, now: number): Promise<number> {
  const renewing = RENEWING_STATES.map((s) => `'${s}'`).join(", ");
  const due = await env.DB
    .prepare(
      "SELECT * FROM purchases WHERE next_check_at <= ?1 AND play_state NOT IN ('expired', 'revoked') ORDER BY " +
        `CASE WHEN play_state IN (${renewing}) AND period_end IS NOT NULL AND period_end <= ?1 AND period_end > ?1 - ?2 THEN 0 ELSE 1 END, ` +
        "next_check_at LIMIT ?3",
    )
    .bind(now, RENEWAL_GRACE_MS, budget)
    .all<DueRow>();
  let calls = 0;
  let checked = 0;
  let lastFailure: string | undefined;
  let sameFailures = 0;
  for (const row of due.results) {
    if (calls >= budget) {
      break;
    }
    if (stopsRenewal(row)) {
      // A subscription a Founder licence ends: Play is asked and, while it still renews, its renewal cancelled.
      if (calls + 2 > budget) {
        break;
      }
      calls += (await stopRenewal(env, sealKeys, row, now)).calls;
      checked += 1;
      continue;
    }
    const token = await unseal(sealKeys, "purchases.token_sealed", row.token_hash, blobBytes(row.token_sealed));
    if (token === null) {
      logEvent("recheck_failed", { code: "unseal" });
      await env.DB.prepare("UPDATE purchases SET next_check_at = ? WHERE token_hash = ?").bind(now + DAY_MS, row.token_hash).run();
      continue;
    }
    const purchaseToken = new TextDecoder().decode(token);
    calls += 1;
    let p: PlayPurchase;
    try {
      p = await askPlay({ env }, row.product_id, purchaseToken, now);
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== "play_invalid") {
        renewalUnconfirmed(row, now);
        if (!(e instanceof PlayUnavailable) || e.playWide) {
          throw e;
        }
        const failure = `${e.reason}_${e.status}`;
        sameFailures = failure === lastFailure ? sameFailures + 1 : 1;
        lastFailure = failure;
        if (sameFailures >= SAME_FAILURE_STOP) {
          throw e;
        }
        const failures = (row.check_failures ?? 0) + 1;
        logEvent("recheck_backoff", { code: e.reason, status: e.status, failures });
        await env.DB
          .prepare("UPDATE purchases SET next_check_at = ?, check_failures = ? WHERE token_hash = ?")
          .bind(now + recheckBackoff(failures), failures, row.token_hash)
          .run();
        continue;
      }
      lastFailure = undefined;
      sameFailures = 0;
      if (keepsLastState(row)) {
        logEvent("founder_unknown_to_play", { code: "kept" });
        await env.DB
          .prepare("UPDATE purchases SET checked_at = ?, next_check_at = ?, check_failures = 0 WHERE token_hash = ?")
          .bind(now, now + DAY_MS, row.token_hash)
          .run();
        checked += 1;
        continue;
      }
      p = {
        productId: row.product_id,
        // By product, not by `source`: a promo row is a subscription too.
        kind: row.product_id === "code_pro" ? "subscription" : "one_time",
        product: row.plan === "founder" ? "founder" : "pro",
        basePlan: row.base_plan,
        offer: row.offer,
        playState: "expired",
        periodEnd: row.period_end,
        acknowledged: row.acknowledged === 1,
        obfuscatedAccountId: null,
        promo: row.source === "promo",
        trial: false,
        linkedToken: null,
        test: false,
        promoCode: false,
      };
    }
    lastFailure = undefined;
    sameFailures = 0;
    if (needsAcknowledgement(p) && calls < budget) {
      calls += 1;
      if (await acknowledge(env, p.kind, row.product_id, purchaseToken, now)) {
        p.acknowledged = true;
      }
    }
    // The row's account as it is now, never the one read before Play answered.
    await writePurchase(env.DB, sealKeys, row.token_hash, purchaseToken, p, row.account_id, row, now, true);
    if (founderJustBought(p, row)) {
      // A Founder licence bought or acknowledged since route 24 saw it ends the same account's renewals; the
      // marked rows are due now and the next run cancels them.
      await markRenewalStops(env.DB, row.token_hash, row.account_id, null, now);
    }
    checked += 1;
  }
  return checked;
}
