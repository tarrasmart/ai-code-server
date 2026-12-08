// `POST /v1/purchases/verify` checks a purchase with Play and answers a signed
// entitlement statement; `GET /v1/entitlement` answers the same shape for the account's best purchase, with the
// 3-phone rule. 
import type { Context, Hono } from "hono";
import type { AppEnv } from "../app";
import { verifyAppCheckToken } from "../auth/firebase";
import { deviceOf, requireDeviceToken } from "../auth/middleware";
import { paidPhones, phoneHolders, recordPaidPhone } from "../devices/phones";
import { keepsSeedRows, openable } from "../devices/plan";
import type { D1Blob } from "../crypto/encoding";
import { bearer, verifyAccountSession, verifyDeviceToken } from "../auth/tokens";
import { requireKeyring } from "../crypto/keyring";
import { must, readObject } from "../http/body";
import { isId } from "../http/ids";
import { ApiError } from "../http/errors";
import { json } from "../http/json";
import { limitByAccount, limitPlayCalls, limitPlayCallsUnattested, limitVerify, limitVerifyIp, limitVerifyUnattestedIp, limitVerifyUnattestedToken } from "../limits/limits";
import { tagMatches } from "../account/google-id";
import { logEvent } from "../log/redact";
import { acknowledge, getProduct, getSubscription, PACKAGE_NAME, playConfigured } from "./play";
import { fromProduct, fromSubscription, grants, needsAcknowledgement, planOf, type PlayPurchase, type ProductId, isProduct, sourceOf, staysRevoked } from "./state";
import { requireSigningKey, signStatement, type Statement } from "./statement";
import { founderMarks, markRenewalStops, type StopRow, stopRenewal } from "./renewal-stop";
import { keepsLastState, obfuscatedAccountId, type PurchaseRow, readRow, tokenHash, writePurchase } from "./store";
import type { KeyEntry } from "../crypto/keyring";

const INSTALL_HASH = /^[A-Za-z0-9_-]{16,64}$/;
/** Play purchase tokens: letters, digits and `.`, `_`, `-`, `:` (never echoed). */
const PURCHASE_TOKEN = /^[A-Za-z0-9._:-]{8,2048}$/;

/** Asks Play about one purchase; `422 play_invalid` when Play does not know it for this package and product. */
export async function askPlay(c: { env: AppEnv["Bindings"] }, productId: ProductId, purchaseToken: string, now: number): Promise<PlayPurchase> {
  if (productId === "code_pro") {
    const answer = await getSubscription(c.env, purchaseToken, now);
    const p = answer.kind === "ok" ? fromSubscription(answer.body, now) : null;
    if (p === null) {
      throw new ApiError("play_invalid");
    }
    return p;
  }
  const answer = await getProduct(c.env, productId, purchaseToken, now);
  if (answer.kind === "invalid") {
    throw new ApiError("play_invalid");
  }
  return fromProduct(productId, answer.body);
}

/** The purchase a held Founder row stands for, as Play last answered it ([keepsLastState]). */
function heldPurchase(row: PurchaseRow): PlayPurchase {
  return {
    productId: "code_founder",
    kind: "one_time",
    product: "founder",
    basePlan: null,
    offer: null,
    playState: row.play_state,
    periodEnd: null,
    acknowledged: true,
    obfuscatedAccountId: null,
    promo: false,
    trial: false,
    linkedToken: null,
    test: false,
    promoCode: false,
  };
}

/**
 * [askPlay], except that a Founder token Play answers `play_invalid` about while the Worker holds it as bought and
 * acknowledged keeps its last state: `held` is that row. Any other `play_invalid` is thrown.
 */
async function askPlayOrHeld(
  c: { env: AppEnv["Bindings"] },
  productId: ProductId,
  purchaseToken: string,
  hash: string,
  now: number,
): Promise<{ p: PlayPurchase; held: PurchaseRow | null }> {
  try {
    return { p: await askPlay(c, productId, purchaseToken, now), held: null };
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "play_invalid" || productId !== "code_founder") {
      throw e;
    }
    const row = await readRow(c.env.DB, hash);
    if (row === null || !keepsLastState(row)) {
      throw e;
    }
    logEvent("founder_unknown_to_play", { code: "held" });
    return { p: heldPurchase(row), held: row };
  }
}

/**
 * In prod a Founder licence Play marks as a licence tester's test purchase (`purchaseType` 0) grants
 * nothing: it would be a free lifetime licence with Link and the relay. Route 24 answers `422 test_purchase` and writes
 * no row and no `founder_sales` row. Staging and dev keep granting it (testing needs it), as do any environment's test
 * subscriptions, which Play ends by itself. Testers who need Founder in prod get a Play promo code; such a licence is
 * real (`purchaseType` 1) and, by, never counts toward the 500. Same environment rule as seed rows
 * ([keepsSeedRows]): a Worker that does not know its environment refuses too.
 */
export function refusesTestFounder(env: AppEnv["Bindings"], p: PlayPurchase): boolean {
  return p.product === "founder" && p.test && !keepsSeedRows(env);
}

/** Route 24's optional proof of the calling phone: its own device token, without `Bearer`. */
export const DEVICE_TOKEN_HEADER = "X-Device-Token";

/**
 * The device the caller proved: the device of a valid device token issued to [caller]'s
 * account, and equal to the body's `deviceId` when one is sent. Anything else records nothing and never fails the
 * verify (the purchase is still checked and answered); a token that does not verify is logged by code.
 */
async function provenDevice(env: AppEnv["Bindings"], header: string | undefined, bodyDeviceId: string | undefined, caller: string): Promise<string | undefined> {
  if (header === undefined || header.length === 0 || header.length > 8192) {
    return undefined;
  }
  let token: Awaited<ReturnType<typeof verifyDeviceToken>>;
  try {
    token = await verifyDeviceToken(env, header);
  } catch (e) {
    logEvent("paid_phone_unproven", { code: e instanceof ApiError ? e.code : "device_token" });
    return undefined;
  }
  if (token.accountId !== caller || (bodyDeviceId !== undefined && bodyDeviceId !== token.deviceId)) {
    logEvent("paid_phone_unproven", { code: "other_device" });
    return undefined;
  }
  return token.deviceId;
}

/** Whether the call carries a valid App Check token; any other failure (a missing Firebase config) is thrown. */
async function appCheckPasses(c: Context<AppEnv>): Promise<boolean> {
  try {
    await verifyAppCheckToken(c.env, c.req.header("X-Firebase-AppCheck"));
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.code === "app_check_failed") {
      return false;
    }
    throw err;
  }
}

/** A signed-in caller of route 24: the account, and its Google identity hash (the session's `gid`) when it has one. */
interface Caller {
  accountId: string;
  gid: string | undefined;
}

/** The account session when the call carries one (optional). The connector's and the web page's are refused. */
async function optionalAccount(c: Context<AppEnv>): Promise<Caller | undefined> {
  const header = c.req.header("Authorization");
  if (header === undefined) {
    return undefined;
  }
  const session = await verifyAccountSession(c.env, bearer(header));
  if (session.cli !== undefined) {
    throw new ApiError("unauthenticated");
  }
  const row = await c.env.DB.prepare("SELECT 1 AS present FROM accounts WHERE account_id = ?").bind(session.accountId).first();
  if (row === null) {
    throw new ApiError("account_deleted");
  }
  await limitByAccount(c.env, session.accountId);
  return { accountId: session.accountId, gid: session.gid };
}

/**
 * Which account the row keeps and which the statement names (`accountId`). A linked row keeps
 * its account and names it only to that account. An unlinked row is linked to the signed-in caller when Play's
 * obfuscated account ID is absent (bought before signing in) or is the caller's; never to another account.
 *
 * A purchase bought without an account carries no obfuscated ID, so it links to the first
 * signed-in account that presents its token. That is the cost of buying without an account: nothing else ties
 * such a purchase to anyone, and presenting the token of someone else's purchase needs a rooted phone that holds it.
 *
 * Play keeps the obfuscated ID of the account that bought, and an account deletion unlinks the
 * row and loses that account for good, so the same person signing in again (a new account ID) never matched it: Link
 * and shares stayed off while the subscription kept charging, a Founder for life. The deletion keeps the deleted
 * account's keyed Google identity tag on the row (`owner_gid_hash`, `google-id.ts`), and the row links again to a caller
 * whose session `gid` holds the same tag, i.e. the same Google account; any other account still never gets it.
 *
 * Accepted gaps: a purchase that never reached route 24 before the deletion has no row, so nothing
 * keeps its owner; a held Founder licence (Play answers 400/404/410) is answered without a write, so it links
 * again only once Play answers about it.
 */
async function link(p: PlayPurchase, previous: PurchaseRow | null, caller: Caller | undefined): Promise<{ stored: string | null; named: string | undefined }> {
  const existing = previous?.account_id ?? null;
  if (caller === undefined || p.product === null) {
    return { stored: existing, named: undefined };
  }
  if (existing !== null) {
    return { stored: existing, named: existing === caller.accountId ? caller.accountId : undefined };
  }
  const matches =
    // No obfuscated ID (bought without an account): the first signed-in account that presents it.
    p.obfuscatedAccountId === null ||
    p.obfuscatedAccountId === (await obfuscatedAccountId(caller.accountId)) ||
    tagMatches(previous?.owner_gid_hash, caller.gid);
  return matches ? { stored: caller.accountId, named: caller.accountId } : { stored: null, named: undefined };
}

export function statementOf(p: PlayPurchase, hash: string, accountId: string | undefined, now: number): Statement {
  return {
    v: 1,
    plan: planOf(p.product, p.playState, p.periodEnd, now),
    source: sourceOf(p),
    productId: p.productId,
    basePlan: p.basePlan ?? undefined,
    offer: p.offer ?? undefined,
    playState: p.playState,
    periodEnd: p.periodEnd,
    checkedAt: now,
    tokenHash: hash,
    accountId,
  };
}

function statementOfRow(row: PurchaseRow, accountId: string, now: number): Statement {
  return {
    v: 1,
    plan: planOf(row.plan === "team" ? null : row.plan, row.play_state, row.period_end, now),
    source: row.source,
    productId: row.product_id,
    basePlan: row.base_plan ?? undefined,
    offer: row.offer ?? undefined,
    playState: row.play_state,
    periodEnd: row.period_end,
    checkedAt: row.checked_at,
    tokenHash: row.token_hash,
    accountId,
  };
}

/** The account's best purchase: a live Founder licence, else the live Pro that runs longest, else the latest checked. */
export function bestPurchase(rows: PurchaseRow[], now: number): PurchaseRow | undefined {
  const live = rows.filter((r) => grants(r.play_state, r.period_end, now));
  const founder = live.find((r) => r.plan === "founder");
  if (founder !== undefined) {
    return founder;
  }
  const byEnd = [...live].sort((a, b) => (b.period_end ?? 0) - (a.period_end ?? 0));
  return byEnd[0] ?? [...rows].sort((a, b) => b.checked_at - a.checked_at)[0];
}

/**
 * An app phone or tablet holds the account's Pro when it is one of the 3 oldest
 * counted phones, listed or guest ([phoneHolders]), or when its own Google account pays ([paidPhones]);
 * computers and connectors never count.
 */
async function overPhoneLimit(db: D1Database, accountId: string, deviceId: string, now: number): Promise<boolean> {
  const self = await db
    .prepare("SELECT kind, client FROM devices WHERE device_id = ? AND account_id = ?")
    .bind(deviceId, accountId)
    .first<{ kind: string; client: string }>();
  if (self === null || self.client !== "app" || (self.kind !== "phone" && self.kind !== "tablet")) {
    return false;
  }
  if ((await paidPhones(db, accountId, now)).includes(deviceId)) {
    return false;
  }
  return !(await phoneHolders(db, accountId, now)).includes(deviceId);
}

/**
 * A Founder purchase marks the same buyer's subscriptions ([markRenewalStops]) and, once it is bought and
 * acknowledged, cancels their renewal at once ([stopRenewal]); the Cron retries what did not go through. A subscription
 * token sent beside it that the Worker has no row for is checked with Play and stored first. Nothing here fails the
 * verify: each failure is logged by code and left to the Cron.
 */
async function endRenewals(
  c: { env: AppEnv["Bindings"] },
  sealKeys: KeyEntry[],
  founderHash: string,
  founderAccount: string | null,
  replaces: string | undefined,
  signedIn: Caller | undefined,
  now: number,
): Promise<void> {
  try {
    let sameCall: string | null = null;
    if (replaces !== undefined) {
      sameCall = await tokenHash(replaces);
      if ((await readRow(c.env.DB, sameCall)) === null) {
        const sub = await askPlay(c, "code_pro", replaces, now);
        const { stored } = await link(sub, null, signedIn);
        await writePurchase(c.env.DB, sealKeys, sameCall, replaces, sub, stored, null, now);
      }
    }
    const marked = await markRenewalStops(c.env.DB, founderHash, founderAccount, sameCall, now);
    for (const hash of marked) {
      const row = await c.env.DB.prepare("SELECT * FROM purchases WHERE token_hash = ?").bind(hash).first<StopRow>();
      if (row !== null) {
        await stopRenewal(c.env, sealKeys, row, now);
      }
    }
  } catch (e) {
    logEvent("renewal_stop_failed", { code: e instanceof ApiError ? e.code : "route" });
  }
}

export function purchaseRoutes(app: Hono<AppEnv>): void {
  // Route 24.
  app.post("/v1/purchases/verify", async (c) => {
    const body = await readObject(c);
    const packageName = must(typeof body.packageName === "string" && body.packageName.length <= 255 && body.packageName);
    const productId = must(isProduct(body.productId) && body.productId);
    const purchaseToken = must(typeof body.purchaseToken === "string" && PURCHASE_TOKEN.test(body.purchaseToken) && body.purchaseToken);
    must(body.installHash === undefined || (typeof body.installHash === "string" && INSTALL_HASH.test(body.installHash)));
    const installHash = body.installHash as string | undefined;
    // With a Founder purchase, the phone's `code_pro` purchase token it replaces (optional): the Worker ends that
    // subscription's renewal once the licence is bought and acknowledged. Never echoed or logged.
    must(body.replaces === undefined || (productId === "code_founder" && typeof body.replaces === "string" && PURCHASE_TOKEN.test(body.replaces)));
    const replaces = body.replaces as string | undefined;
    // The calling phone's own device ID (optional), recorded only for a signed-in call whose purchase
    // grants and is linked to that account, and only on a phone of that account. Only a
    // device the caller proves with its own device token (`X-Device-Token`) is recorded; a body `deviceId` alone, or
    // one that differs from the token's, records nothing.
    must(body.deviceId === undefined || isId(body.deviceId));
    const bodyDeviceId = body.deviceId as string | undefined;
    const deviceTokenHeader = c.req.header(DEVICE_TOKEN_HEADER);

    // A phone that cannot get an App Check token (old Play services, custom ROMs) is still checked, on
    // tighter buckets of its own. App Check only says the caller is the genuine app; the plan comes from Play's answer
    // about this purchase token for this package, never from the caller, so a paying user is never refused for it.
    const attested = await appCheckPasses(c);
    const hash = await tokenHash(purchaseToken);
    if (!attested) {
      await limitVerifyUnattestedIp(c.env, c.req.raw);
    }
    // The install hash is the caller's choice, so the address bounds it too. A verified signed-in
    // call skips the address buckets: its account's own hourly buckets bound it, so a flood without an account from one
    // carrier /48 never stops a signed-in purchase there. A call whose session does not verify
    // still spends its address's share before it is refused.
    let signedIn: Caller | undefined;
    try {
      signedIn = await optionalAccount(c);
    } catch (err) {
      await limitVerifyIp(c.env, c.req.raw);
      throw err;
    }
    const caller = signedIn?.accountId;
    if (caller === undefined) {
      await limitVerifyIp(c.env, c.req.raw);
    }
    // The stored per-token bucket of an unattested call comes after every address bucket.
    if (!attested) {
      await limitVerifyUnattestedToken(c.env, hash);
    }
    await limitVerify(c.env, installHash !== undefined ? `i:${installHash}` : `t:${hash}`);
    if (packageName !== PACKAGE_NAME) {
      throw new ApiError("play_invalid");
    }
    await requireSigningKey(c.env);
    if (!playConfigured(c.env)) {
      logEvent("config_missing", { code: "play_service_account" });
      throw new ApiError("not_configured");
    }
    const sealKeys = requireKeyring(c.env.SEAL_KEY, "SEAL_KEY");

    const now = Date.now();
    // Rotating callers must not spend Play's quota for everyone (RR-11), and callers without an account must not spend
    // the signed-in callers' share of it: the hourly ceiling comes first.
    if (!attested) {
      await limitPlayCallsUnattested(c.env);
    }
    await limitPlayCalls(c.env, caller);
    const asked = await askPlayOrHeld(c, productId, purchaseToken, hash, now);
    if (asked.held !== null) {
      // A held Founder licence Play no longer knows keeps its last state; nothing is written, so the
      // statement names only the account the row already keeps.
      const named = caller !== undefined && asked.held.account_id === caller ? caller : undefined;
      return json(await signStatement(c.env, statementOf(asked.p, hash, named, now)));
    }
    const p = asked.p;
    if (refusesTestFounder(c.env, p)) {
      // Nothing is acknowledged, stored or counted: Play refunds an unacknowledged test purchase by itself.
      logEvent("founder_test_refused", { code: "test_purchase" });
      throw new ApiError("test_purchase");
    }
    const previous = p.product === null ? null : await readRow(c.env.DB, hash);
    if (staysRevoked(previous, p)) {
      p.playState = "revoked";
    }
    if (needsAcknowledgement(p) && (await acknowledge(c.env, p.kind, productId, purchaseToken, now))) {
      p.acknowledged = true;
    }
    const { stored, named } = await link(p, previous, signedIn);
    await writePurchase(c.env.DB, sealKeys, hash, purchaseToken, p, stored, previous, now);
    const stopping = previous as StopRow | null;
    if (stopping !== null && typeof stopping.renewal_stop_for === "string") {
      // The phone's own check of a subscription whose renewal is being stopped never moves the retry later.
      await c.env.DB
        .prepare("UPDATE purchases SET next_check_at = MIN(next_check_at, ?) WHERE token_hash = ?")
        .bind(stopping.next_check_at, hash)
        .run();
    }
    if (founderMarks(p, previous)) {
      await endRenewals(c, sealKeys, hash, stored, replaces, signedIn, now);
    }
    if (caller !== undefined && stored === caller && p.product !== null && grants(p.playState, p.periodEnd, now)) {
      const deviceId = await provenDevice(c.env, deviceTokenHeader, bodyDeviceId, caller);
      if (deviceId !== undefined) {
        await recordPaidPhone(c.env.DB, caller, deviceId, hash);
      }
    }
    return json(await signStatement(c.env, statementOf(p, hash, named, now)));
  });

  // Route 25: the account's plan for Link and shares, signed the same way.
  app.get("/v1/entitlement", requireDeviceToken, async (c) => {
    const device = deviceOf(c);
    await requireSigningKey(c.env);
    const now = Date.now();
    const rows = await c.env.DB.prepare("SELECT * FROM purchases WHERE account_id = ?").bind(device.accountId).all<PurchaseRow & { token_sealed: D1Blob }>();
    const best = bestPurchase(await openable(c.env, rows.results), now);
    let statement: Statement = best === undefined ? { v: 1, plan: "free", checkedAt: now, accountId: device.accountId } : statementOfRow(best, device.accountId, now);
    if (statement.plan !== "free" && (await overPhoneLimit(c.env.DB, device.accountId, device.deviceId, now))) {
      statement = { ...statement, plan: "free", reason: "phone_limit" };
    }
    return json(await signStatement(c.env, statement));
  });
}
