// `purchases` and `founder_sales` writes. Keyed by the purchase-token hash, so a repeated check is the
// same row. The token itself is sealed under SEAL_KEY and opened only for Play re-checks.
import { concat, sha256, toBase64Url, utf8 } from "../crypto/encoding";
import type { KeyEntry } from "../crypto/keyring";
import { seal } from "../crypto/seal";
import { ACK_RETRY_MS, grants, needsAcknowledgement, nextCheckAt, type PlayPurchase, type PlayState, RETENTION_MS, sourceOf } from "./state";

/** The Founder offer closes at this many sold licences. */
export const FOUNDER_LIMIT = 500;

/** `token_hash`: base64url SHA-256 of the purchase token (same as the app's `Hashes.tokenHash`). */
export async function tokenHash(purchaseToken: string): Promise<string> {
  return toBase64Url(await sha256(utf8(purchaseToken)));
}

/** The app's `setObfuscatedAccountId`: base64url(SHA-256("tarra-code/account/v1" || accountId)), first 22 characters. */
export async function obfuscatedAccountId(accountId: string): Promise<string> {
  return toBase64Url(await sha256(concat(utf8("tarra-code/account/v1"), utf8(accountId)))).slice(0, 22);
}

export interface PurchaseRow {
  token_hash: string;
  product_id: "code_pro" | "code_founder";
  base_plan: string | null;
  offer: string | null;
  plan: "pro" | "founder" | "team";
  source: "subscription" | "one_time" | "promo";
  play_state: PlayState;
  period_end: number | null;
  checked_at: number;
  next_check_at: number;
  acknowledged: number;
  account_id: string | null;
  state_since: number;
  created_at: number;
  /** 1 while the subscription is in the trial's free phase, cancelled or not. */
  trial: number;
  /** Play re-checks that failed in a row for this row alone; 0 after any answer (migration 0007). */
  check_failures?: number;
  /**
   * The keyed Google identity tag (`<kid>:<tag>`, `google-id.ts`) of the account whose deletion
   * unlinked this row; null otherwise, once it links again and once the row ends (migration 0007).
   */
  owner_gid_hash?: string | null;
}

/**
 * Play answered 400, 404 or 410 about a Founder licence the Worker holds as bought and
 * acknowledged. Play documents no retention limit for `purchases.products.get` and no 410 for one-time products, while a
 * refund or chargeback reaches the Worker through the voided-purchases list, which the Cron reads every day for one-time
 * products too (`revokeVoided` in `cron.ts`, `type=1`). So the licence keeps its last state: the Cron confirms the row as
 * held now (route 25's `checkedAt`, so no phone runs out of its offline grace) and asks again tomorrow, and route 24
 * answers the held state to the buying phone; both log the event by code. A pending or unacknowledged licence still ends.
 */
export function keepsLastState(row: PurchaseRow): boolean {
  return row.product_id === "code_founder" && row.play_state === "active" && row.acknowledged === 1;
}

export async function readRow(db: D1Database, hash: string): Promise<PurchaseRow | null> {
  return db.prepare("SELECT * FROM purchases WHERE token_hash = ?").bind(hash).first<PurchaseRow>();
}

/**
 * Writes the row of a verified Pro or Founder purchase in one batch: the purchase, and for a
 * Founder licence bought and not voided its `founder_sales` row, closing the offer on the 500th.
 * `accountId` is the account to keep on the row (null keeps none). `keepAccount` (the Cron) leaves the
 * row's stored account as it is now, so a route 24 call that linked it while Play was being asked is never undone, and
 * an account deletion that unlinked it meanwhile is never undone either.
 */
export async function writePurchase(
  db: D1Database,
  sealKeys: KeyEntry[],
  hash: string,
  purchaseToken: string,
  p: PlayPurchase,
  accountId: string | null,
  previous: PurchaseRow | null,
  now: number,
  keepAccount = false,
): Promise<void> {
  if (p.product === null) {
    return;
  }
  const stateSince = previous !== null && previous.play_state === p.playState ? previous.state_since : now;
  // An acknowledgement that failed is tried again by the next hourly run, well inside Play's 3 days.
  const due = nextCheckAt(p.playState, p.periodEnd, stateSince, now);
  const nextCheck = needsAcknowledgement(p) ? Math.min(due, now + ACK_RETRY_MS) : due;
  const sealed = await seal(sealKeys, "purchases.token_sealed", hash, utf8(purchaseToken));
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        "INSERT INTO purchases (token_hash, token_sealed, product_id, base_plan, offer, plan, source, play_state, period_end, " +
          "checked_at, next_check_at, acknowledged, account_id, state_since, created_at, trial) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (token_hash) DO UPDATE SET token_sealed = excluded.token_sealed, base_plan = excluded.base_plan, " +
          "offer = excluded.offer, source = excluded.source, play_state = excluded.play_state, period_end = excluded.period_end, checked_at = excluded.checked_at, " +
          "next_check_at = excluded.next_check_at, acknowledged = excluded.acknowledged, " +
          "account_id = CASE WHEN ? = 1 THEN purchases.account_id ELSE excluded.account_id END, " +
          "state_since = excluded.state_since, trial = excluded.trial, check_failures = 0, " +
          // The deleted owner's tag stays only while the row is unlinked and live; an
          // ended row grants nothing, and the row's own retention deletes the rest.
          "owner_gid_hash = CASE WHEN (CASE WHEN ? = 1 THEN purchases.account_id ELSE excluded.account_id END) IS NULL " +
          "AND excluded.play_state NOT IN ('expired', 'revoked') THEN purchases.owner_gid_hash ELSE NULL END",
      )
      .bind(
        hash,
        sealed,
        p.productId,
        p.basePlan,
        p.offer,
        p.product,
        sourceOf(p),
        p.playState,
        p.periodEnd,
        now,
        nextCheck,
        p.acknowledged ? 1 : 0,
        accountId,
        stateSince,
        previous?.created_at ?? now,
        p.trial ? 1 : 0,
        keepAccount ? 1 : 0,
        keepAccount ? 1 : 0,
      ),
  ];
  if (p.product === "founder") {
    statements.push(...founderStatements(db, hash, p.test || p.promoCode ? "test" : p.playState, now));
  }
  const replaced = p.linkedToken === null ? null : await tokenHash(p.linkedToken);
  // Only a replacement that grants ends the old row. Play keeps the old subscription while the new
  // one's payment is pending, and keeps it when that payment is cancelled (`PENDING_PURCHASE_CANCELED`).
  if (replaced !== null && replaced !== hash && grants(p.playState, p.periodEnd, now)) {
    // The subscription this one replaced (Play's `linkedPurchaseToken`, "Be sure to invalidate the token provided
    // in the linkedPurchaseToken", developer.android.com/google/play/billing/subscriptions) grants nothing from now on, so
    // route 25 never names the old base plan or "ends {date}" for the rest of its old period.
    statements.push(
      db
        .prepare(
          "UPDATE purchases SET play_state = 'expired', state_since = ?, next_check_at = ?, owner_gid_hash = NULL " +
            "WHERE token_hash = ? AND product_id = 'code_pro' AND play_state NOT IN ('expired', 'revoked')",
        )
        .bind(now, now + RETENTION_MS, replaced),
    );
  }
  await db.batch(statements);
}

/**
 * The Founder counter: first verified time, a void when Play says revoked, and the closing row. A
 * licence tester's purchase (`test`) is never counted. One D1 batch is one transaction, so the count and the closing
 * row of the 500th never race. A licence from a Play promo code is never counted either.
 */
function founderStatements(db: D1Database, hash: string, playState: PlayState | "test", now: number): D1PreparedStatement[] {
  if (playState === "revoked") {
    return [db.prepare("UPDATE founder_sales SET voided_at = ? WHERE token_hash = ? AND voided_at IS NULL").bind(now, hash)];
  }
  if (playState !== "active") {
    return [];
  }
  return [
    db.prepare("INSERT INTO founder_sales (token_hash, sold_at) VALUES (?, ?) ON CONFLICT (token_hash) DO NOTHING").bind(hash, now),
    db
      .prepare(
        "UPDATE founder_sales SET closes_offer = 1 WHERE token_hash = ? AND voided_at IS NULL " +
          "AND NOT EXISTS (SELECT 1 FROM founder_sales WHERE closes_offer = 1) " +
          "AND (SELECT COUNT(*) FROM founder_sales WHERE voided_at IS NULL) >= ?",
      )
      .bind(hash, FOUNDER_LIMIT),
  ];
}
