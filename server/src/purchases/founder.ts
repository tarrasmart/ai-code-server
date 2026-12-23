// `GET /v1/founder`: `GET /v1/founder`, the Founder counter and whether the offer is open. Public, no
// body, no account: it answers counts only. The count is read from `founder_sales` at most once every
// 60 s per isolate and the answer is cacheable at the edge for 60 s.
import type { Hono } from "hono";
import type { AppEnv } from "../app";
import type { Env } from "../env";
import { ApiError } from "../http/errors";
import { json } from "../http/json";
import type { Alert } from "../quota/watch";
import { logEvent } from "../log/redact";
import { utcDay } from "../day";
import { YESTERDAY_UNTIL_HOUR } from "../quota/cron-failures";
import { type PlayPurchase, RETENTION_MS } from "./state";
import { FOUNDER_LIMIT, type PurchaseRow } from "./store";

/** Sold licences at which the ops alert opens, so the Play product is turned off before the 500th. */
export const FOUNDER_ALERT_AT = 490;

/** How long one read of `founder_sales` serves. */
export const FOUNDER_CACHE_MS = 60_000;

export interface FounderAnswer {
  open: boolean;
  sold: number;
  limit: number;
  endsAt: number;
}

let cached: { answer: FounderAnswer; readAt: number; endsAt: number } | undefined;

/** The configured end of the window: 23:59 UTC, 30 days after launch. */
function endsAtOf(env: Env): number {
  const endsAt = Number(env.FOUNDER_ENDS_AT);
  if (!Number.isSafeInteger(endsAt) || endsAt <= 0) {
    throw new ApiError("internal");
  }
  return endsAt;
}

/**
 * `sold` counts licences not refunded or revoked (`voided_at` NULL); `open` is true while `sold` is below 500 and
 * `endsAt` has not passed. A refunded or revoked licence returns its slot before the end date, so
 * buying the last licences and refunding them cannot close the offer for good. `closes_offer` stays a record of the
 * first time the count reached 500 and no longer decides `open`. The end date never moves.
 */
export async function founderAnswer(env: Env, now: number): Promise<FounderAnswer> {
  const endsAt = endsAtOf(env);
  const held = cached;
  if (held !== undefined && held.endsAt === endsAt && now - held.readAt >= 0 && now - held.readAt < FOUNDER_CACHE_MS) {
    return { ...held.answer, open: held.answer.open && now < endsAt };
  }
  const row = await env.DB.prepare("SELECT COUNT(*) AS sold FROM founder_sales WHERE voided_at IS NULL").first<{
    sold: number;
  }>();
  const sold = row?.sold ?? 0;
  const answer = { open: sold < FOUNDER_LIMIT && now < endsAt, sold, limit: FOUNDER_LIMIT, endsAt };
  cached = { answer, readAt: now, endsAt };
  return answer;
}

/** The configured end, or null when it is not set right (a purchase is then never refused for the date). */
function configuredEnd(env: Env): number | null {
  const endsAt = Number(env.FOUNDER_ENDS_AT);
  return Number.isSafeInteger(endsAt) && endsAt > 0 ? endsAt : null;
}

/**
 * Why a Founder purchase is refused: the 500 were sold before it, it was bought after the end date, or it was refused
 * before (its row revoked without a sale while Play still lists it, until Play's refund).
 */
export type FounderClosed = "sold_out" | "ended" | "refused";

/**
 * The offer's close for one Founder purchase about to be granted for the first time. A purchase that does not count
 * (a test purchase, a promo code, not bought yet) or that already holds its sale, or whose stored row already grants,
 * passes. One bought after `FOUNDER_ENDS_AT` (Play's purchase time, else now) is `ended`. Otherwise its sale is
 * claimed in one statement that inserts only while fewer than 500 sales stand, so two purchases racing for the last
 * licence never both get it. A claim that changed nothing is read again: a sale for this hash now present was
 * claimed by a second call for the same purchase running at the same moment, which passes; only a missing sale is
 * `sold_out`. A refused purchase is never acknowledged, so Play refunds it. A revoked row without a sale that Play still
 * lists active was refused before: `refused`, and no place is claimed for it later (a refunded licence keeps its voided
 * sale, so it is not one of them).
 *
 * A closed purchase Play already answers as acknowledged (the app's own 24-hour acknowledgement while the Worker
 * gave no answer) will never be refunded by Play, so refusing it would keep the money and deliver nothing. It is
 * granted and counted past the cap or the end date instead, logged `founder_closed_acknowledged` with the reason it
 * would have been refused, and counted for today's ops alert ([founderAlerts]). The answer is then `granted_late`, so
 * the caller lets a row refused before live again instead of keeping it revoked ([staysRevoked]). A revoked row
 * beside a live sale, answered acknowledged, is such a grant half written (or read before it was written) and is
 * `granted_late` too, so the grant never ends revoked with its sale voided.
 *
 * [claimRow], when given (`POST /v1/purchases/verify`, which writes the purchase's row only after
 * Play's acknowledgement), builds a `pending` row for this purchase that the claim's own batch inserts beside the sale when it has no row yet
 * ([founderClaimRow]). A call that stops between the claim and its row write (CPU limit, a D1 error, a lost
 * connection) so never leaves a live sale with no row: the Cron asks Play about the pending row and acknowledges and
 * writes it as any pending Founder purchase, and the phone's next check finds it. The Cron's own call has a row already.
 */
export async function founderClosedFor(
  env: Env,
  hash: string,
  p: PlayPurchase,
  previous: PurchaseRow | null,
  now: number,
  claimRow?: () => Promise<D1PreparedStatement>,
): Promise<FounderClosed | "granted_late" | null> {
  if (p.product !== "founder" || p.test || p.promoCode || p.playState !== "active") {
    return null;
  }
  if (previous !== null && previous.play_state === "active") {
    return null;
  }
  const sale = await saleOf(env.DB, hash);
  if (sale !== null) {
    // A revoked row beside a live sale is a late grant whose sale is written and whose row is not yet: the
    // call that granted it stopped between its two writes, or this call read the row before that call wrote it (two
    // phones on one Google account). Answered acknowledged it ends granted, never kept revoked with its sale voided; its
    // sale and alert count were written together by that call, so nothing is counted again. An answer that is not
    // acknowledged yet (read before the phone acknowledged) is refused as before, and nothing is written, so the sale
    // stays for the next acknowledged answer. A refunded licence has its sale voided in the same batch that revokes its
    // row, so it is not one of them and stays revoked.
    if (previous !== null && previous.play_state === "revoked" && sale.live) {
      return p.acknowledged ? "granted_late" : "refused";
    }
    return null;
  }
  let closed: FounderClosed | null;
  if (previous !== null && previous.play_state === "revoked") {
    closed = "refused";
  } else {
    const endsAt = configuredEnd(env);
    closed = endsAt !== null && (p.purchaseTime ?? now) >= endsAt ? "ended" : await claimSale(env.DB, hash, now, claimRow);
  }
  if (closed === null || !p.acknowledged) {
    return closed;
  }
  await grantAcknowledged(env.DB, hash, closed, now, claimRow);
  return "granted_late";
}

async function hasSale(db: D1Database, hash: string): Promise<boolean> {
  return (await saleOf(db, hash)) !== null;
}

/** This purchase's sale, and whether it still counts (not refunded or revoked); null when it has none. */
async function saleOf(db: D1Database, hash: string): Promise<{ live: boolean } | null> {
  const row = await db.prepare("SELECT 1 AS present, voided_at FROM founder_sales WHERE token_hash = ?").bind(hash).first<{ voided_at: number | null }>();
  return row === null ? null : { live: row.voided_at === null };
}

/**
 * Claims this purchase's sale while fewer than 500 stand; null when it holds one now, whoever claimed it.
 * [claimRow]'s pending row goes in the same batch (one transaction), so the sale never stands without a row.
 */
async function claimSale(db: D1Database, hash: string, now: number, claimRow?: () => Promise<D1PreparedStatement>): Promise<FounderClosed | null> {
  const claim = db
    .prepare(
      "INSERT INTO founder_sales (token_hash, sold_at) SELECT ?1, ?2 WHERE (SELECT COUNT(*) FROM founder_sales WHERE voided_at IS NULL) < ?3 " +
        "ON CONFLICT (token_hash) DO NOTHING",
    )
    .bind(hash, now, FOUNDER_LIMIT);
  const [claimed] = claimRow === undefined ? [await claim.run()] : await db.batch([claim, await claimRow()]);
  if ((claimed?.meta.changes ?? 0) > 0) {
    return null;
  }
  // No change: the 500 stand, or another call for this same purchase claimed it a moment ago.
  return (await hasSale(db, hash)) ? null : "sold_out";
}

/** The `usage_daily` metric prefix that counts today's late grants, per reason, for the ops alert. */
const LATE_GRANT_PREFIX = "founder_closed_acknowledged:";

const DAY_MS = 86_400_000;

/**
 * Counts an acknowledged closed purchase as sold (past the cap if need be), logs it and counts it for today's alert. The
 * count is added in the sale's own batch (one transaction), before the sale and only while it has none, so
 * two calls granting the same purchase at once count it once.
 */
async function grantAcknowledged(db: D1Database, hash: string, why: FounderClosed, now: number, claimRow?: () => Promise<D1PreparedStatement>): Promise<void> {
  const row = claimRow === undefined ? [] : [await claimRow()];
  await db.batch([
    db
      .prepare(
        "INSERT INTO usage_daily (day, metric, value) SELECT ?1, ?2, 1 WHERE NOT EXISTS (SELECT 1 FROM founder_sales WHERE token_hash = ?3) " +
          "ON CONFLICT (day, metric) DO UPDATE SET value = value + 1",
      )
      .bind(utcDay(now), `${LATE_GRANT_PREFIX}${why}`, hash),
    db.prepare("INSERT INTO founder_sales (token_hash, sold_at) VALUES (?, ?) ON CONFLICT (token_hash) DO NOTHING").bind(hash, now),
    // The row beside the sale, in the same transaction.
    ...row,
  ]);
  logEvent("founder_closed_acknowledged", { code: why });
}

/**
 * Ends a Founder row the offer's close refused: revoked (it keeps its retention like any revoked row) and never
 * acknowledged, so Play refunds the purchase within its 3 days.
 */
export async function refuseClosedFounder(db: D1Database, hash: string, why: FounderClosed, now: number): Promise<void> {
  await db
    .prepare("UPDATE purchases SET play_state = 'revoked', state_since = ?, next_check_at = ?, owner_gid_hash = NULL WHERE token_hash = ? AND product_id = 'code_founder'")
    .bind(now, now + RETENTION_MS, hash)
    .run();
  logEvent("founder_closed_refused", { code: why });
}

/**
 * The ops alerts: one once [FOUNDER_ALERT_AT] licences are sold and not voided, so the Play product is turned off in
 * time; and one per reason for closed purchases granted late because Play answered them acknowledged, for
 * today and, before [YESTERDAY_UNTIL_HOUR] UTC, yesterday, as failed Cron jobs are reported.
 */
export async function founderAlerts(db: D1Database, now: number = Date.now()): Promise<Alert[]> {
  const row = await db.prepare("SELECT COUNT(*) AS sold FROM founder_sales WHERE voided_at IS NULL").first<{ sold: number }>();
  const sold = row?.sold ?? 0;
  const alerts: Alert[] = [];
  if (sold >= FOUNDER_ALERT_AT) {
    alerts.push({
      key: `founder:${FOUNDER_ALERT_AT}`,
      kind: "founder",
      metric: "founder_sales",
      level: FOUNDER_ALERT_AT,
      percent: Math.floor((sold * 1000) / FOUNDER_LIMIT) / 10,
      next: `Founder sales reached ${sold} of ${FOUNDER_LIMIT}: turn the code_founder product off in Play Console now; the Worker refuses licences past ${FOUNDER_LIMIT} and Play refunds them`,
    });
  }
  const yesterday = new Date(now).getUTCHours() < YESTERDAY_UNTIL_HOUR ? utcDay(now - DAY_MS) : utcDay(now);
  const { results } = await db
    .prepare("SELECT day, metric, value FROM usage_daily WHERE day IN (?, ?) AND metric LIKE ? ORDER BY day, metric LIMIT 20")
    .bind(yesterday, utcDay(now), `${LATE_GRANT_PREFIX}%`)
    .all<{ day: string; metric: string; value: number }>();
  for (const r of results) {
    const why = r.metric.slice(LATE_GRANT_PREFIX.length);
    alerts.push({
      key: `${r.day}:${r.metric}`,
      kind: "founder",
      metric: r.metric,
      level: r.value,
      percent: 0,
      next:
        `${r.value} Founder purchase(s) on ${r.day} came after the offer closed (${why}) but were already acknowledged, so Play keeps the payment: ` +
        `the Worker granted and counted them. Turn the code_founder product off in Play Console if it is still on`,
    });
  }
  return alerts;
}

export function founderRoutes<E extends AppEnv>(app: Hono<E>): void {
  app.get("/v1/founder", async (c) => {
    const answer = await founderAnswer(c.env, Date.now());
    return json(answer, 200, { "Cache-Control": `public, max-age=${FOUNDER_CACHE_MS / 1000}` });
  });
}

/** Forgets the held count (tests). */
export function clearFounderCache(): void {
  cached = undefined;
}
