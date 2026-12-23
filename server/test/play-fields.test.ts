// Answers from Google's Play Developer API reference
// (developers.google.com/android-publisher/api-ref/rest/v3/purchases.subscriptionsv2):
// Replaced plan: a base-plan switch or re-signup names the replaced subscription in `linkedPurchaseToken`, and "the old
//     subscription is invalidated" (developer.android.com/google/play/billing/lifecycle/subscriptions); its row ends at
//     once, so `GET /v1/entitlement` never names the old base plan for the rest of its old period.
// Promo code: `signupPromotion` is a field of the line item ("Only set if a promotion was applied during signup"), so a promo
//     code's free time is `source: "promo"`, not the trial.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { isTrial } from "../src/devices/plan";
import { clearStatementCache } from "../src/purchases/statement";
import { signIn } from "./accounts";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { addDevice, type TestAccount } from "./link";
import { openStatement, type PlayMock, purchaseToken, servePlay, sha256Url, subscription, verify } from "./play";

let google: Google;
let play: PlayMock;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  clearStatementCache();
  serveGoogle(google);
  play = servePlay(google);
});

afterEach(() => {
  vi.restoreAllMocks();
});

type Signed = { statement: string; sig: string; kid: string };

async function signedIn(): Promise<TestAccount> {
  const s = await signIn(google, `fields-${crypto.randomUUID()}`);
  return { accountId: s.accountId, session: s.session };
}

async function verified(acc: TestAccount, token: string): Promise<Record<string, unknown>> {
  const res = await verify(google, { productId: "code_pro", purchaseToken: token, session: acc.session });
  expect(res.status).toBe(200);
  return openStatement((await res.json()) as Signed);
}

async function stateOf(token: string): Promise<string | undefined> {
  const row = await env.DB.prepare("SELECT play_state FROM purchases WHERE token_hash = ?")
    .bind(await sha256Url(token))
    .first<{ play_state: string }>();
  return row?.play_state;
}

describe("Play's subscription fields", () => {
  it("ends the subscription a base-plan switch replaced, so GET /v1/entitlement names the new plan at once", async () => {
    const acc = await signedIn();
    const monthly = purchaseToken();
    // The monthly row runs longer than the yearly one would for `GET /v1/entitlement`'s longest-period pick, as a switch can leave it.
    play.answers.set(monthly, subscription({ basePlan: "monthly", expiry: Date.now() + 400 * 86_400_000 }));
    await verified(acc, monthly);
    const yearly = purchaseToken();
    play.answers.set(yearly, { ...subscription({ basePlan: "yearly" }), linkedPurchaseToken: monthly });
    expect(await verified(acc, yearly)).toMatchObject({ plan: "pro", basePlan: "yearly" });
    expect(await stateOf(monthly)).toBe("expired");
    expect(await stateOf(yearly)).toBe("active");

    const phone = await addDevice(acc);
    const res = await api("/v1/entitlement", { headers: { Authorization: `Bearer ${phone.token}` } });
    expect(await openStatement((await res.json()) as Signed)).toMatchObject({ plan: "pro", basePlan: "yearly" });
  });

  it("ignores an empty link and a link to a token it never saw", async () => {
    const acc = await signedIn();
    const lone = purchaseToken();
    play.answers.set(lone, { ...subscription(), linkedPurchaseToken: "" });
    expect(await verified(acc, lone)).toMatchObject({ plan: "pro" });
    expect(await stateOf(lone)).toBe("active");
    // A link naming a token the Worker never saw changes nothing.
    const other = purchaseToken();
    play.answers.set(other, { ...subscription(), linkedPurchaseToken: purchaseToken() });
    expect(await verified(acc, other)).toMatchObject({ plan: "pro" });
    expect(await stateOf(lone)).toBe("active");
  });

  it("reads a promo code from the line item: source promo, never the halved trial", async () => {
    const acc = await signedIn();
    const token = purchaseToken();
    play.answers.set(token, subscription({ promo: true, trial: true }));
    expect(await verified(acc, token)).toMatchObject({ plan: "pro", source: "promo", playState: "active" });
    expect(await isTrial(env, acc.accountId, Date.now())).toBe(false);
  });
});
