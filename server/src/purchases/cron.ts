// The hourly Cron's purchase jobs: due re-checks with Play, every hour the voided list,
// and the end of retention for expired and revoked rows. Real-time notifications are not used.
import { cronFailed } from "../quota/cron-failures";
import { parseKeyring, type KeyEntry } from "../crypto/keyring";
import { unseal } from "../crypto/seal";
import { blobBytes } from "../crypto/encoding";
import type { Env } from "../env";
import { ApiError } from "../http/errors";
import { logEvent } from "../log/redact";
import { utcDay } from "../day";
import { acknowledge, listVoided, playConfigured, PlayUnavailable } from "./play";
import { askPlay, refusesTestFounder } from "./route";
import { keepsSeedRows, RENEWING_STATES } from "../devices/plan";
import { DAY_MS, HELD_RECHECK_MS, HOUR_MS, isRenewing, needsAcknowledgement, type PlayPurchase, RENEWAL_GRACE_MS, RETENTION_MS } from "./state";
import { founderJustBought, markRenewalStops, type StopRow, stopRenewal, stopsRenewal } from "./renewal-stop";
import { keepsLastState, type PurchaseRow, revokeTestFounder, storedTestFounder, tokenHash, writePurchase } from "./store";
import { founderClosedFor, refuseClosedFounder } from "./founder";

/**
 * Play calls per [recheckDue] run outside the hourly purchase run, which re-checks [VOIDED_RECHECK_LIMIT] since it reads
 * the voided list every hour. The free plan allows 50 subrequests per invocation, D1 queries included (a
 * `batch()` is one); each re-check is one Play call (two with an acknowledgement) and one D1 batch, so 20 calls stay
 * under 50 with the run's own reads.
 */
export const RECHECK_LIMIT = 20;
/**
 * The Cron fires every minute (`* * * * *`) and the 59 runs between hours do re-checks
 * only ([runPurchaseRechecks]), each up to this many Play calls: 24 x 20 + 1,416 x 20 = 28,800 a day (the voided hour
 * gives up 5). A run takes only the rows that are due, so the spend grows with the live purchases (each due about
 * daily) and an idle minute costs one indexed query. Has the numbers for 10,000 live purchases.
 */
export const MINUTE_RECHECK_LIMIT = 20;
/**
 * The voided list's 3-day sweep is read from the run of this UTC hour. A sweep that fails (or stops at
 * [VOIDED_PAGES]) is tried again in every later hourly run of the same UTC day until one reads to the end; the day's
 * success is the `usage_daily` row `voided_read`. Every hourly run reads the list
 * (the other runs from the last complete read, `voided_upto`), so each re-checks [VOIDED_RECHECK_LIMIT] rows.
 */
export const VOIDED_HOUR = 3;
export const VOIDED_RECHECK_LIMIT = 15;
/** Each daily read looks back 3 days, so one failed run loses nothing. */
const VOIDED_LOOKBACK_MS = 3 * DAY_MS;
/**
 * Play keeps voids listed for 30 days and refuses an older start: after reads that failed for days, the next read starts
 * from the last complete one, at most this far back (an hour inside Play's 30 days for clock skew).
 */
export const VOIDED_MAX_LOOKBACK_MS = 30 * DAY_MS - HOUR_MS;
/**
 * An hourly read starts this long before the end of the last complete read (`voided_upto`), so a void
 * Play lists a little after its `voidedTimeMillis` is still read; the day's 3-day sweep catches later ones.
 */
export const VOIDED_OVERLAP_MS = HOUR_MS;
/**
 * Pages of 1,000 read while Play gives a next page, at most this many per run (each is one
 * subrequest, plus one D1 batch per 90 tokens); a list longer than that is logged `voided_truncated` and the next hourly
 * run goes on from Play's next page with the same start time; the day is marked as read only once a
 * read reaches the last page.
 */
export const VOIDED_PAGES = 10;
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
  await env.DB.batch([
    env.DB.prepare("DELETE FROM purchases WHERE play_state IN ('expired', 'revoked') AND state_since <= ?").bind(now - RETENTION_MS),
    // Rows stored on hold or paused before the hourly rule (daily then) are due within the hour too.
    // Not a row a per-row Play failure or a failed renewal stop backed off (up to 6 h): that wait stays.
    env.DB
      .prepare(
        "UPDATE purchases SET next_check_at = ? WHERE play_state IN ('on_hold', 'paused') AND next_check_at > ? " +
          "AND COALESCE(check_failures, 0) = 0 AND COALESCE(renewal_stop_failures, 0) = 0",
      )
      .bind(now + HELD_RECHECK_MS, now + HELD_RECHECK_MS),
  ]);
  if (!playConfigured(env)) {
    logEvent("cron_skipped", { code: "play_service_account" });
    // No re-check can run, so renewals would end unseen: counted for the ops route.
    await cronFailed(env.DB, "recheck_play_config");
    return;
  }
  const sealKeys = parseKeyring(env.SEAL_KEY);
  if (sealKeys === null) {
    logEvent("config_missing", { code: "seal_key" });
    await cronFailed(env.DB, "recheck_seal_key");
    return;
  }
  // Every hourly run reads the voided list, so a refund or chargeback ends its plan at most an hour
  // late. From VOIDED_HOUR on, the day's first run reads the whole 3-day look-back (Play may list a void late); every
  // other run reads from the last complete read less [VOIDED_OVERLAP_MS].
  const hour = new Date(now).getUTCHours();
  const resume = await voidedResume(env.DB, now);
  const sweep = hour >= VOIDED_HOUR && !(await voidedReadToday(env.DB, now));
  // The sweep reads at least the 3-day look-back, and from the last complete read when that is older.
  const since = resume === undefined ? await voidedSince(env.DB, now) : now;
  const startTime = resume?.startTime ?? (sweep ? Math.min(now - VOIDED_LOOKBACK_MS, since) : since);
  try {
    await revokeVoided(env, now, resume ?? { startTime });
    const day = utcDay(now);
    const done = [
      env.DB.prepare("DELETE FROM usage_daily WHERE day = ? AND metric LIKE 'voided_page:%'").bind(day),
      env.DB
        .prepare(
          "INSERT INTO usage_daily (day, metric, value) VALUES (?, 'voided_upto', ?) " +
            "ON CONFLICT (day, metric) DO UPDATE SET value = MAX(value, excluded.value)",
        )
        .bind(day, now),
    ];
    if (startTime <= now - VOIDED_LOOKBACK_MS + HOUR_MS) {
      // A read of the whole look-back (the sweep, or the first read after a gap) counts as the day's sweep.
      done.push(
        env.DB.prepare("INSERT INTO usage_daily (day, metric, value) VALUES (?, 'voided_read', 1) ON CONFLICT (day, metric) DO NOTHING").bind(day),
      );
    }
    await env.DB.batch(done);
  } catch (e) {
    if (e instanceof VoidedTruncated) {
      // The next run goes on from the next page, with the same start time the token belongs to.
      await saveVoidedResume(env.DB, now, e.resume);
    } else if (resume !== undefined && e instanceof ApiError && e.code === "play_invalid") {
      await saveVoidedResume(env.DB, now, undefined);
      logEvent("voided_resume_dropped", { code: "play_invalid" });
    }
    // The next hourly run of the day reads it again. A list longer than one run's pages goes on
    // from where it stopped by design, so it is logged and never counted as a failure.
    if (e instanceof VoidedTruncated) {
      logEvent("cron_failed", { code: "voided_truncated" });
    } else {
      await cronFailed(env.DB, e instanceof ApiError ? `voided_${e.code}` : "voided");
    }
  }
  await recheckLogged(env, sealKeys, VOIDED_RECHECK_LIMIT, now);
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
    await cronFailed(env.DB, e instanceof ApiError ? `recheck_${e.code}` : "recheck");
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
export async function revokeVoided(env: Env, now: number, resume?: { startTime: number; page?: string }): Promise<number> {
  const hashes: string[] = [];
  const startTime = resume?.startTime ?? now - VOIDED_LOOKBACK_MS;
  let page: string | undefined = resume?.page;
  for (let i = 0; i < VOIDED_PAGES; i++) {
    const answer = await listVoided(env, startTime, now, page);
    for (const token of answer.tokens) {
      hashes.push(await tokenHash(token));
    }
    page = answer.next;
    if (page === undefined) {
      break;
    }
  }
  const revoked = await applyVoided(env, hashes, now);
  if (page !== undefined) {
    // The entries read so far are applied; the day is not marked as read, so the next run reads again.
    throw new VoidedTruncated({ startTime, page });
  }
  return revoked;
}

/** Where a truncated voided read goes on: Play's page token and the start time it was issued for. */
export interface VoidedResume {
  startTime: number;
  page: string;
}

/** Play gave a next page after [VOIDED_PAGES] pages; [resume] is where the next run goes on. */
export class VoidedTruncated extends Error {
  constructor(readonly resume: VoidedResume) {
    super("voided list truncated");
  }
}

/** Play's page tokens are short opaque cursors; anything else is not kept (the next run starts from the first page). */
const PAGE_TOKEN = /^[A-Za-z0-9._~+/=-]{1,400}$/;

/**
 * Today's resume point, kept in `usage_daily` as metric `voided_page:<page token>` with the
 * start time as its value. Play's cursor holds no purchase or person, only a position in the list.
 */
async function voidedResume(db: D1Database, now: number): Promise<VoidedResume | undefined> {
  const row = await db
    .prepare("SELECT metric, value FROM usage_daily WHERE day = ? AND metric LIKE 'voided_page:%' LIMIT 1")
    .bind(utcDay(now))
    .first<{ metric: string; value: number }>();
  return row === null ? undefined : { startTime: row.value, page: row.metric.slice("voided_page:".length) };
}

async function saveVoidedResume(db: D1Database, now: number, resume: VoidedResume | undefined): Promise<void> {
  const day = utcDay(now);
  const statements = [db.prepare("DELETE FROM usage_daily WHERE day = ? AND metric LIKE 'voided_page:%'").bind(day)];
  if (resume !== undefined && PAGE_TOKEN.test(resume.page)) {
    statements.push(db.prepare("INSERT INTO usage_daily (day, metric, value) VALUES (?, ?, ?)").bind(day, `voided_page:${resume.page}`, resume.startTime));
  }
  await db.batch(statements);
}

/**
 * Where a read starts: the latest complete read's time (`voided_upto`, `usage_daily`) less
 * [VOIDED_OVERLAP_MS], never further back than Play's 30 days ([VOIDED_MAX_LOOKBACK_MS], also the start when no read is
 * on record), so a void listed while the reads failed for days is still read.
 */
async function voidedSince(db: D1Database, now: number): Promise<number> {
  const floor = now - VOIDED_MAX_LOOKBACK_MS;
  const row = await db
    .prepare("SELECT MAX(value) AS upto FROM usage_daily WHERE metric = 'voided_upto' AND day >= ?")
    .bind(utcDay(floor))
    .first<{ upto: number | null }>();
  const upto = row?.upto ?? null;
  return upto === null ? floor : Math.max(floor, Math.min(upto, now) - VOIDED_OVERLAP_MS);
}

/** True once a voided read reached the end of the list today (UTC). */
async function voidedReadToday(db: D1Database, now: number): Promise<boolean> {
  return (await db.prepare("SELECT 1 AS present FROM usage_daily WHERE day = ? AND metric = 'voided_read'").bind(utcDay(now)).first()) !== null;
}

async function applyVoided(env: Env, hashes: string[], now: number): Promise<number> {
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
      // A lapsed subscription is asked again daily while its row is kept (`lapsedRecheck`), so one that is live again in
      // Play is acknowledged without the app.
      "SELECT * FROM purchases WHERE next_check_at <= ?1 AND (play_state NOT IN ('expired', 'revoked') " +
        "OR (play_state = 'expired' AND product_id = 'code_pro' AND state_since > ?4)) ORDER BY " +
        `CASE WHEN play_state IN (${renewing}) AND period_end IS NOT NULL AND period_end <= ?1 AND period_end > ?1 - ?2 THEN 0 ELSE 1 END, ` +
        "next_check_at LIMIT ?3",
    )
    .bind(now, RENEWAL_GRACE_MS, budget, now - RETENTION_MS)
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
      const step = await stopRenewal(env, sealKeys, row, now);
      calls += step.calls;
      if (step.result !== "dropped" || step.calls > 0) {
        checked += 1;
        continue;
      }
      // A mark dropped without asking Play (the Founder licence ended, is unlinked or is a test purchase) leaves
      // the row due; its own re-check runs now.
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
      if (storedTestFounder(row, keepsSeedRows(env))) {
        // A test Founder licence Play no longer knows is never held outside staging and dev.
        await revokeTestFounder(env.DB, row.token_hash, now);
        logEvent("founder_test_refused", { code: "recheck" });
        checked += 1;
        continue;
      }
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
        unknownToPlay: true,
      };
    }
    lastFailure = undefined;
    sameFailures = 0;
    if (refusesTestFounder(env, p)) {
      // A licence tester's Founder purchase that reached a row before this rule (or a row Play now
      // marks as a test) grants nothing outside staging and dev: the row is revoked and keeps the test flag, never
      // acknowledged, never counted.
      p.playState = "revoked";
      await writePurchase(env.DB, sealKeys, row.token_hash, purchaseToken, p, row.account_id, row, now, true);
      logEvent("founder_test_refused", { code: "recheck" });
      checked += 1;
      continue;
    }
    const closed = await founderClosedFor(env, row.token_hash, p, row, now);
    if (closed !== null && closed !== "granted_late") {
      // A Founder purchase stored while pending, paid after the 500 were sold or bought after the end date: never
      // acknowledged, so Play refunds it.
      await refuseClosedFounder(env.DB, row.token_hash, closed, now);
      checked += 1;
      continue;
    }
    if (needsAcknowledgement(p) && calls < budget) {
      calls += 1;
      if (await acknowledge(env, p.kind, row.product_id, purchaseToken, now)) {
        p.acknowledged = true;
      }
    }
    // The row's account as it is now, never the one read before Play answered.
    await writePurchase(env.DB, sealKeys, row.token_hash, purchaseToken, p, row.account_id, row, now, true);
    if (founderJustBought(p, row)) {
      // A Founder licence bought or acknowledged since `POST /v1/purchases/verify` saw it ends the same account's renewals; the
      // marked rows are due now and the next run cancels them.
      await markRenewalStops(env.DB, row.token_hash, row.account_id, null, now);
    }
    checked += 1;
  }
  return checked;
}
