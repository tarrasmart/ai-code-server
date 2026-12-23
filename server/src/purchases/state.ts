// Play's answers turned into the `purchases` row and the statement fields of, and the Cron
// due times. Pure functions: no I/O, so every mapping is tested without Play.
import { LIVE_STATES, RENEWAL_GRACE_MS, RENEWING_STATES } from "../devices/plan";

/** Products. Only Pro and Founder are stored; tips grant nothing and are not. */
export const PRODUCTS = ["code_pro", "code_founder", "code_coffee_small", "code_coffee_medium", "code_coffee_large"] as const;
export type ProductId = (typeof PRODUCTS)[number];

export type PlayState = "active" | "trial" | "grace" | "on_hold" | "paused" | "canceled" | "expired" | "revoked" | "pending";
export type Plan = "free" | "pro" | "founder" | "team";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** `expired` and `revoked` rows stay 30 days so late refunds still match. */
export const RETENTION_MS = 30 * DAY_MS;
/** The renewal grace of (defined beside `LIVE_STATES`, which the plan reads share). */
export { RENEWAL_GRACE_MS };
/**
 * How soon a subscription inside its renewal grace is asked again: every 10 minutes for the first 2 hours after its
 * period end, when Play usually shows the renewal, then hourly until the grace ends (the Cron runs every minute,
 * so the hourly step bounds a renewal that is not paid to 12 + 46 Play calls).
 */
export const RENEWAL_RECHECK_MS = 10 * 60_000;
export const RENEWAL_RECHECK_FIRST_MS = 2 * HOUR_MS;
export const RENEWAL_RECHECK_LATER_MS = HOUR_MS;

export interface PlayPurchase {
  productId: ProductId;
  kind: "subscription" | "one_time";
  /** The plan the product sells; null for tips. */
  product: "pro" | "founder" | null;
  basePlan: string | null;
  offer: string | null;
  playState: PlayState;
  /** Unix ms; null for one-time products (Founder has no expiry). */
  periodEnd: number | null;
  acknowledged: boolean;
  /** Play's copy of `setObfuscatedAccountId`, when the purchase carried one. */
  obfuscatedAccountId: string | null;
  /**
   * Pro time from a Play promo code: a subscription signed up with a promotion code, in its free phase.
   * The statement's `source` is then `promo`, so the plan line reads "Pro · free until {date}".
   */
  promo: boolean;
  /**
   * The subscription is in the 14-day trial's free phase (Play's `offerPhase.freeTrial`, not a promo code's free time),
   * whatever its state: a trial cancelled in Play stays a trial until its end, so Link's relay keeps half the allowance
   * Stored as `purchases.trial`.
   */
  trial: boolean;
  /**
   * Play's `linkedPurchaseToken`: the subscription this one replaced (a base-plan switch or a re-signup). Play
   * invalidates that token ("the old subscription is invalidated and a new subscription is created with a new purchase
   * token", developer.android.com/google/play/billing/lifecycle/subscriptions), so its row ends here.
   */
  linkedToken: string | null;
  /**
   * A licence tester's purchase (`purchaseType` 0 on a product, `testPurchase` on a subscription): it grants its plan like
   * any other but is never a sold Founder licence, so closed-track tests never move the counter.
   */
  test: boolean;
  /**
   * A one-time product redeemed with a Play promo code (`purchaseType` 1): it grants its plan, but a Founder licence
   * from a promo code is never a sold licence, so it never counts toward the 500.
   */
  promoCode: boolean;
  /** Play's purchase time (unix ms) of a one-time product, when Play gave one; the Founder end date is read against it. */
  purchaseTime?: number | null;
  /**
   * Play no longer knows the token (the re-check's `play_invalid`), so the row ends `expired` without Play saying so; a
   * lapsed subscription Play answered about is asked again daily ([LAPSED_RECHECK_MS]), this one is not.
   */
  unknownToPlay?: boolean;
}

export function isProduct(value: unknown): value is ProductId {
  return typeof value === "string" && (PRODUCTS as readonly string[]).includes(value);
}

/** Play IDs that may be stored: base plans and offers are short lowercase IDs (Play Console rules). */
const PLAY_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** `setObfuscatedAccountId` values this app sends: 22 base64url characters; anything else is ignored. */
const OBFUSCATED = /^[A-Za-z0-9_-]{22}$/;

function playId(value: unknown): string | null {
  return typeof value === "string" && PLAY_ID.test(value) ? value : null;
}

function obfuscated(value: unknown): string | null {
  return typeof value === "string" && OBFUSCATED.test(value) ? value : null;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const SUBSCRIPTION_STATES: Record<string, PlayState> = {
  SUBSCRIPTION_STATE_ACTIVE: "active",
  SUBSCRIPTION_STATE_IN_GRACE_PERIOD: "grace",
  SUBSCRIPTION_STATE_ON_HOLD: "on_hold",
  SUBSCRIPTION_STATE_PAUSED: "paused",
  SUBSCRIPTION_STATE_CANCELED: "canceled",
  SUBSCRIPTION_STATE_EXPIRED: "expired",
  SUBSCRIPTION_STATE_PENDING: "pending",
  SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED: "expired",
};

/**
 * A `SubscriptionPurchaseV2` for `code_pro`; null when no line item is `code_pro` (the token belongs to another
 * product: `play_invalid`). An unknown state grants nothing (`pending`). A line item in a free-trial phase is `trial`.
 * `canceled` past its expiry is `expired`.
 */
export function fromSubscription(body: Record<string, unknown>, now: number): PlayPurchase | null {
  const items = Array.isArray(body.lineItems) ? body.lineItems.map(record) : [];
  const item = items.find((i) => i.productId === "code_pro");
  if (item === undefined) {
    return null;
  }
  const expiry = typeof item.expiryTime === "string" ? Date.parse(item.expiryTime) : Number.NaN;
  const periodEnd = Number.isFinite(expiry) ? Math.trunc(expiry) : null;
  let playState = SUBSCRIPTION_STATES[String(body.subscriptionState)] ?? "pending";
  const freePhase = "freeTrial" in record(item.offerPhase);
  // A promo code's free time is not the 14-day trial (halves the relay for the trial only). Play sets
  // `signupPromotion` on the line item ("Only set if a promotion was applied during signup",
  // SubscriptionPurchaseLineItem); the top level is read too, as before.
  const promo = freePhase && ("signupPromotion" in item || "signupPromotion" in body);
  if (playState === "active" && freePhase && !promo) {
    playState = "trial";
  }
  if (playState === "canceled" && (periodEnd === null || periodEnd <= now)) {
    playState = "expired";
  }
  const offerDetails = record(item.offerDetails);
  return {
    productId: "code_pro",
    kind: "subscription",
    product: "pro",
    basePlan: playId(offerDetails.basePlanId),
    offer: playId(offerDetails.offerId),
    playState,
    periodEnd,
    acknowledged: body.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
    obfuscatedAccountId: obfuscated(record(body.externalAccountIdentifiers).obfuscatedExternalAccountId),
    promo,
    trial: freePhase && !promo,
    linkedToken: typeof body.linkedPurchaseToken === "string" && body.linkedPurchaseToken.length > 0 ? body.linkedPurchaseToken : null,
    test: "testPurchase" in body,
    promoCode: false,
  };
}

/**
 * A `ProductPurchase`: `purchaseState` 0 purchased, 1 canceled (refunded or voided), 2 pending; `purchaseType` 0 is a
 * licence tester's test purchase (1 promo code and 2 rewarded are real grants; absent is a normal purchase).
 */
export function fromProduct(productId: ProductId, body: Record<string, unknown>): PlayPurchase {
  const state = body.purchaseState;
  const playState: PlayState = state === 0 ? "active" : state === 1 ? "revoked" : "pending";
  const bought = typeof body.purchaseTimeMillis === "string" || typeof body.purchaseTimeMillis === "number" ? Number(body.purchaseTimeMillis) : Number.NaN;
  return {
    productId,
    kind: "one_time",
    product: productId === "code_founder" ? "founder" : null,
    basePlan: null,
    offer: null,
    playState,
    periodEnd: null,
    acknowledged: body.acknowledgementState === 1,
    obfuscatedAccountId: obfuscated(body.obfuscatedExternalAccountId),
    promo: false,
    trial: false,
    linkedToken: null,
    test: body.purchaseType === 0,
    promoCode: body.purchaseType === 1,
    purchaseTime: Number.isSafeInteger(bought) && bought > 0 ? bought : null,
  };
}

/** A Play state that grants its plan while its period lasts. */
function isLive(playState: PlayState): boolean {
  return (LIVE_STATES as readonly string[]).includes(playState);
}

/** A Play state that renews at its period end (not `canceled`). */
export function isRenewing(playState: PlayState): boolean {
  return (RENEWING_STATES as readonly string[]).includes(playState);
}

/**
 * Whether a state grants its product's plan now: a live state, and when there is a period end, before it, or for a
 * renewing state inside the renewal grace after it ([RENEWAL_GRACE_MS]).
 */
export function grants(playState: PlayState, periodEnd: number | null, now: number): boolean {
  if (!isLive(playState)) {
    return false;
  }
  return periodEnd === null || now < periodEnd || (isRenewing(playState) && now < periodEnd + RENEWAL_GRACE_MS);
}

/** The plan a purchase grants now (`plan`): its product's plan while live, otherwise Free. */
export function planOf(product: "pro" | "founder" | null, playState: PlayState, periodEnd: number | null, now: number): Plan {
  return product !== null && grants(playState, periodEnd, now) ? product : "free";
}

/**
 * A pending purchase is asked again every 6 hours, so once its payment settles the Cron acknowledges it
 * well inside Play's 3 days even when the app is never opened (the app now sends pending tokens to `POST /v1/purchases/verify`).
 */
export const PENDING_RECHECK_MS = 6 * HOUR_MS;

/**
 * A subscription Play answered as expired is asked again once a day for its 30 days of retention, so a subscriber who
 * returns through the Play Store (the same token live again) is acknowledged by the Cron even when AI Code stays closed.
 */
export const LAPSED_RECHECK_MS = DAY_MS;

/** On hold and paused rows are asked every hour, so Play's change reaches the plan at most an hour late. */
export const HELD_RECHECK_MS = HOUR_MS;

/**
 * When the Cron checks the row again: a live purchase about daily and right at its period end, then
 * while it is inside its renewal grace every 10 minutes for 2 hours and hourly after ([RENEWAL_RECHECK_MS]); on hold and paused hourly ([HELD_RECHECK_MS]), pending every 6 hours ([PENDING_RECHECK_MS]); `expired` and
 * `revoked` are not asked again and leave at the end of retention.
 */
export function nextCheckAt(playState: PlayState, periodEnd: number | null, stateSince: number, now: number): number {
  if (playState === "expired" || playState === "revoked") {
    return stateSince + RETENTION_MS;
  }
  const daily = now + DAY_MS;
  if (playState === "pending") {
    return now + PENDING_RECHECK_MS;
  }
  if (playState === "on_hold" || playState === "paused") {
    // A fixed payment or a resumed pause gives Pro back at most an hour late, not a day.
    return now + HELD_RECHECK_MS;
  }
  if (periodEnd === null || !grants(playState, periodEnd, now)) {
    return daily;
  }
  if (periodEnd > now) {
    return Math.min(daily, periodEnd);
  }
  return now + (now < periodEnd + RENEWAL_RECHECK_FIRST_MS ? RENEWAL_RECHECK_MS : RENEWAL_RECHECK_LATER_MS);
}

/** Play states that must be acknowledged: anything bought and not pending. */
export function needsAcknowledgement(p: PlayPurchase): boolean {
  return p.product !== null && !p.acknowledged && p.playState !== "pending" && p.playState !== "expired" && p.playState !== "revoked";
}

/**
 * A purchase the voided list revoked stays revoked when it is checked again: a one-time product
 * (Founder) has one order per token, so a refund or chargeback ends it for good even if Play still answers purchased.
 * A subscription's own state in Play decides. The voided list no longer revokes a subscription
 * (it makes the row due, `revokeVoided`); a row an earlier release revoked follows Play from its next check, so a
 * refund "without revoking" keeps Pro until Play ends the subscription, and a revoked one is `EXPIRED` in Play.
 */
export function staysRevoked(
  previous: { play_state: PlayState; period_end: number | null } | null,
  p: PlayPurchase,
): boolean {
  return previous !== null && previous.play_state === "revoked" && p.kind === "one_time";
}

/** How soon the Cron asks again while a bought purchase is still unacknowledged: Play refunds after 3 days. */
export const ACK_RETRY_MS = HOUR_MS;

/** The statement's and the row's `source`. */
export function sourceOf(p: PlayPurchase): "subscription" | "one_time" | "promo" {
  return p.promo ? "promo" : p.kind;
}
