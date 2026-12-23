// Founder ends the Pro renewal. When a Founder licence is bought (purchased, not pending, not
// a test purchase refused on prod) and acknowledged, the Worker cancels the renewal of the same buyer's Pro subscription
// through `purchases.subscriptions.cancel`, which stops the renewal only: the paid period runs to its end and nothing is
// refunded. Same buyer: the subscription the phone sent in the Founder licence's own verify call (`replaces`),
// so it is on the Google account that bought the licence, and either the call is signed in with the Founder row linked
// to that account and the subscription naming no other account, or neither side names any account (both rows unlinked,
// no deleted owner's tag, no obfuscated ID from Play). A subscription of the same AI Code account that the phone did not
// send is paid by another Google account (often a phone outside the account's three) and keeps renewing. The cancel is
// idempotent (Play is asked first, a subscription that no longer renews is left alone) and the Cron retries it until
// Play answers the subscription as no longer renewing. Every failure is logged by code without the token or the
// account. A Founder licence later refunded or revoked restarts nothing (Play cannot); its marks drop. The verify answer
// about the licence says whether a stop is under way ([renewalAnswer]), so the phone promises only what will happen.
import type { KeyEntry } from "../crypto/keyring";
import { unseal } from "../crypto/seal";
import { blobBytes, type D1Blob } from "../crypto/encoding";
import type { Env } from "../env";
import { ApiError } from "../http/errors";
import { logEvent } from "../log/redact";
import { cancelSubscription, PlayUnavailable } from "./play";
import { askPlay } from "./route";
import type { PlayPurchase, PlayState } from "./state";
import { keepsSeedRows } from "../devices/plan";
import { obfuscatedAccountId, type PurchaseRow, readRow, revokeTestFounder, storedTestFounder, writePurchase } from "./store";

/** Subscription states whose renewal a Founder licence ends: renewing, or charging later (on hold, paused, pending). */
export const RENEWAL_STOP_STATES: readonly PlayState[] = ["active", "trial", "grace", "on_hold", "paused", "pending"];
/** The states Play can cancel now; a pending subscription waits until it is bought. */
const CANCELABLE: readonly PlayState[] = ["active", "trial", "grace", "on_hold", "paused"];
/** After Play took the cancel, the Cron asks again this soon to confirm the subscription no longer renews. */
export const RENEWAL_CONFIRM_MS = 10 * 60_000;
export const RENEWAL_RETRY_FIRST_MS = 15 * 60_000;
export const RENEWAL_RETRY_MAX_MS = 6 * 3_600_000;

export type StopRow = PurchaseRow & { token_sealed: D1Blob; renewal_stop_for?: string | null; renewal_stop_failures?: number };

/** The wait after the `failures`-th failed cancel in a row: 15 minutes, doubling, at most 6 hours. */
export function renewalRetry(failures: number): number {
  return Math.min(RENEWAL_RETRY_FIRST_MS * 2 ** Math.min(Math.max(failures - 1, 0), 16), RENEWAL_RETRY_MAX_MS);
}

/** True when this write of a Founder row is its purchase becoming bought and acknowledged (not a later re-check). */
export function founderJustBought(p: PlayPurchase, previous: PurchaseRow | null): boolean {
  return p.product === "founder" && p.playState === "active" && p.acknowledged && !founderBought(previous);
}

function founderBought(row: PurchaseRow | null): boolean {
  return row !== null && row.play_state === "active" && row.acknowledged === 1;
}

/**
 * True when `POST /v1/purchases/verify`'s check of a Founder purchase marks the buyer's subscriptions: bought and acknowledged just now, or
 * not bought yet (pending, or bought and not yet acknowledged), so the subscription the phone sent beside it is kept in
 * mind; [stopRenewal] waits until the licence is bought and acknowledged before it cancels anything. A row the claim
 * of its place inserted whose claim is still open (`claim_open`: no verify has yet marked the subscription sent beside
 * it, because the Cron finished the row first, or a verify sent none, was stopped by the same-buyer checks or failed to
 * mark) counts as not checked yet, so this verify marks it as the first one would have.
 */
export function founderMarks(p: PlayPurchase, previous: PurchaseRow | null): boolean {
  if (p.product !== "founder" || (founderBought(previous) && previous?.claim_open !== 1)) {
    return false;
  }
  return p.playState === "pending" || p.playState === "active";
}

/**
 * Marks the Pro rows of the same buyer whose renewal the Founder licence [founderHash] ends and makes them due at once:
 * the row of [sameCallHash] (the subscription the phone sent beside the licence) unless it names another account, and
 * rows this licence marked before. Other subscriptions of [founderAccount] are never marked: the phone that bought the
 * licence did not list them, so another Google account pays for them. Answers the marked hashes.
 */
export async function markRenewalStops(
  db: D1Database,
  founderHash: string,
  founderAccount: string | null,
  sameCallHash: string | null,
  now: number,
): Promise<string[]> {
  const states = RENEWAL_STOP_STATES.map((_, i) => `?${i + 3}`).join(", ");
  const rows = await db
    .prepare(
      `SELECT token_hash FROM purchases WHERE product_id = 'code_pro' AND play_state IN (${states}) AND (` +
        // The row sent beside it only when the Founder row names an account and the row names the
        // same one or none; [stopRenewal] also checks Play's obfuscated ID before it cancels.
        "(?1 IS NOT NULL AND token_hash = ?2 AND (account_id IS NULL OR account_id = ?1)) " +
        // Without an account (`POST /v1/purchases/verify` checked that the Founder names none): only a row that names none either.
        "OR (?1 IS NULL AND token_hash = ?2 AND account_id IS NULL AND owner_gid_hash IS NULL) " +
        `OR renewal_stop_for = ?${RENEWAL_STOP_STATES.length + 3})`,
    )
    .bind(founderAccount, sameCallHash, ...RENEWAL_STOP_STATES, founderHash)
    .all<{ token_hash: string }>();
  const hashes = rows.results.map((r) => r.token_hash);
  for (const hash of hashes) {
    await db
      .prepare("UPDATE purchases SET renewal_stop_for = ?, renewal_stop_failures = 0, next_check_at = MIN(next_check_at, ?) WHERE token_hash = ?")
      .bind(founderHash, now, hash)
      .run();
  }
  if (hashes.length > 0) {
    logEvent("renewal_stop_marked", { code: sameCallHash !== null && hashes.includes(sameCallHash) ? "same_call" : "same_account", count: hashes.length });
  }
  return hashes;
}

async function drop(db: D1Database, hash: string, code: string): Promise<"dropped"> {
  await db.prepare("UPDATE purchases SET renewal_stop_for = NULL, renewal_stop_failures = 0 WHERE token_hash = ?").bind(hash).run();
  logEvent("renewal_stop_dropped", { code });
  return "dropped";
}

async function failed(db: D1Database, row: StopRow, code: string, status: number, now: number): Promise<"retry"> {
  const failures = (row.renewal_stop_failures ?? 0) + 1;
  await db
    .prepare("UPDATE purchases SET renewal_stop_failures = ?, next_check_at = ? WHERE token_hash = ?")
    .bind(failures, now + renewalRetry(failures), row.token_hash)
    .run();
  logEvent("renewal_stop_failed", { code, status, failures });
  return "retry";
}

/**
 * One step for a marked Pro row: Play is asked about the subscription (one call) and the row written from the answer;
 * one that still renews is cancelled (a second call). Answers what happened, and how many Play calls it made:
 * `off` Play shows no renewal (done), `sent` Play took the cancel (confirmed by the next step), `waiting` still pending,
 * `retry` a failure (logged, retried later), `dropped` the Founder licence no longer grants or the accounts differ.
 */
export async function stopRenewal(env: Env, sealKeys: KeyEntry[], row: StopRow, now: number): Promise<{ result: "off" | "sent" | "waiting" | "retry" | "dropped"; calls: number }> {
  const db = env.DB;
  const founder = row.renewal_stop_for ? await readRow(db, row.renewal_stop_for) : null;
  if (founder === null || (founder.play_state !== "active" && founder.play_state !== "pending")) {
    return { result: await drop(db, row.token_hash, "founder_ended"), calls: 0 };
  }
  if (storedTestFounder(founder, keepsSeedRows(env))) {
    // A test Founder licence grants nothing outside staging and dev, so it ends no renewal; the
    // licence row itself is revoked here, the same as the re-check would.
    await revokeTestFounder(db, founder.token_hash, now);
    logEvent("founder_test_refused", { code: "renewal_stop" });
    return { result: await drop(db, row.token_hash, "founder_test"), calls: 0 };
  }
  if (!founderBought(founder)) {
    // A pending Founder purchase (or one not yet acknowledged) cancels nothing; the Founder row's own check marks again.
    await db
      .prepare("UPDATE purchases SET next_check_at = ? WHERE token_hash = ?")
      .bind(Math.max(founder.next_check_at, now + RENEWAL_CONFIRM_MS), row.token_hash)
      .run();
    return { result: "waiting", calls: 0 };
  }
  if (founder.account_id === null && (row.account_id !== null || (row.owner_gid_hash ?? null) !== null)) {
    // A Founder licence linked to no account ends only a renewal that names no account.
    return { result: await drop(db, row.token_hash, "founder_unlinked"), calls: 0 };
  }
  if (row.account_id !== null && row.account_id !== founder.account_id) {
    return { result: await drop(db, row.token_hash, "other_account"), calls: 0 };
  }
  const token = await unseal(sealKeys, "purchases.token_sealed", row.token_hash, blobBytes(row.token_sealed));
  if (token === null) {
    return { result: await failed(db, row, "unseal", 0, now), calls: 0 };
  }
  const purchaseToken = new TextDecoder().decode(token);
  let p: PlayPurchase;
  try {
    p = await askPlay({ env }, "code_pro", purchaseToken, now);
  } catch (e) {
    if (e instanceof ApiError && e.code === "play_invalid") {
      // Play no longer knows the subscription: nothing renews. The re-check path ends the row.
      logEvent("renewal_stopped", { code: "unknown_to_play" });
      await db.prepare("UPDATE purchases SET next_check_at = ? WHERE token_hash = ?").bind(now, row.token_hash).run();
      return { result: "off", calls: 1 };
    }
    if (e instanceof PlayUnavailable) {
      return { result: await failed(db, row, "play_unavailable", e.status, now), calls: 1 };
    }
    throw e;
  }
  // A row linked to the Founder licence's own account is the same buyer whatever account ID Play kept: it links that way
  // only through the Worker's own rules (Play's ID, or the same Google account after a deleted account was made again).
  const sameAccount = row.account_id !== null && row.account_id === founder.account_id;
  if (!sameAccount && p.obfuscatedAccountId !== null && (founder.account_id === null || p.obfuscatedAccountId !== (await obfuscatedAccountId(founder.account_id)))) {
    // Play ties the subscription to an account: only that account's Founder licence ends it.
    await writePurchase(db, sealKeys, row.token_hash, purchaseToken, p, row.account_id, row, now, true);
    return { result: await drop(db, row.token_hash, "other_account"), calls: 1 };
  }
  await writePurchase(db, sealKeys, row.token_hash, purchaseToken, p, row.account_id, row, now, true);
  if (p.playState === "pending") {
    return { result: "waiting", calls: 1 };
  }
  if (!CANCELABLE.includes(p.playState)) {
    await db.prepare("UPDATE purchases SET renewal_stop_failures = 0 WHERE token_hash = ?").bind(row.token_hash).run();
    logEvent("renewal_stopped", { code: "off" });
    return { result: "off", calls: 1 };
  }
  const status = await cancelSubscription(env, purchaseToken, now);
  if (status >= 200 && status < 300) {
    await db
      .prepare("UPDATE purchases SET renewal_stop_failures = 0, next_check_at = ? WHERE token_hash = ?")
      .bind(now + RENEWAL_CONFIRM_MS, row.token_hash)
      .run();
    logEvent("renewal_stop_sent", { code: "cancel" });
    return { result: "sent", calls: 2 };
  }
  const code = status === 0 ? "play_unavailable" : status === 403 ? "permission" : "refused";
  return { result: await failed(db, row, code, status, now), calls: 2 };
}

/** What the verify answer about a Founder licence says of the subscription beside it (`renewal`). */
export type RenewalAnswer = "stopping" | "skipped" | "none";

/** Failed stop steps in a row after which the phone no longer says the renewal is being stopped. */
export const RENEWAL_STOP_DOUBT = 3;

/**
 * Whether the Worker is stopping a renewal for the Founder licence [founderHash]: `stopping` while a subscription it
 * marked still renews and its stop has not failed [RENEWAL_STOP_DOUBT] times in a row ([uncertain]: marked rows whose
 * stop step in this call could not ask Play yet, so Play's account check is still to come); else `skipped` when the
 * phone sent a subscription ([replacesHash]) that still renews or that the Worker does not hold; else `none`.
 */
export async function renewalAnswer(db: D1Database, founderHash: string, replacesHash: string | null, uncertain: ReadonlySet<string> = new Set()): Promise<RenewalAnswer> {
  const states = RENEWAL_STOP_STATES.map((_, i) => `?${i + 3}`).join(", ");
  const marked = await db
    .prepare(
      `SELECT token_hash FROM purchases WHERE renewal_stop_for = ?1 AND product_id = 'code_pro' AND play_state IN (${states}) ` +
        "AND COALESCE(renewal_stop_failures, 0) < ?2",
    )
    .bind(founderHash, RENEWAL_STOP_DOUBT, ...RENEWAL_STOP_STATES)
    .all<{ token_hash: string }>();
  if (marked.results.some((r) => !uncertain.has(r.token_hash))) {
    return "stopping";
  }
  if (replacesHash === null) {
    return "none";
  }
  const sent = await readRow(db, replacesHash);
  return sent === null || RENEWAL_STOP_STATES.includes(sent.play_state) ? "skipped" : "none";
}

/** True when the Cron's re-check of [row] is a renewal stop step instead: a marked Pro row whose renewal may still run. */
export function stopsRenewal(row: StopRow): boolean {
  return row.product_id === "code_pro" && typeof row.renewal_stop_for === "string" && RENEWAL_STOP_STATES.includes(row.play_state);
}
