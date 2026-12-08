// A stand-in for Google's token endpoint and the Play Developer API, recording every call. No test ever
// reaches Google. Statements are checked with the run's generated public key (vitest.config.ts).
import { env } from "cloudflare:workers";
import { importSPKI, jwtVerify } from "jose";
import { nextIp } from "./accounts";
import { api } from "./client";
import { appCheckToken, type Google } from "./google";

export const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
export const PLAY = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.tarrasmart.code";
export const ENTITLEMENT_CONTEXT = "tarra-code/entitlement/v1";

export interface PlayMock {
  /** Answers by purchase token: subscriptions and products alike. A missing token is Play's 404. */
  answers: Map<string, Record<string, unknown>>;
  /** Voided purchase tokens returned by `voidedpurchases.list`. */
  voided: string[];
  /** Status for every Play call when set (500: Play down). */
  status?: number;
  /** Status for `:acknowledge` calls only when set (a failed acknowledgement). */
  ackStatus?: number;
  /** Status for `:cancel` calls only when set (403: the service account lacks the permission; 500: Play failed). */
  cancelStatus?: number;
  /** When true, a cancel Play took leaves the subscription renewing (Play not yet showing it). */
  cancelLags?: boolean;
  /** Status for one purchase token's GET when set (400, 404 or 410: Play does not know it any more). */
  tokenStatus?: Map<string, number>;
  calls: { method: string; url: string; authorization: string | null }[];
  tokenRequests: number;
  scopes: string[];
}

export function servePlay(google: Google): PlayMock {
  const mock: PlayMock = { answers: new Map(), voided: [], calls: [], tokenRequests: 0, scopes: [] };
  const publicKey = importSPKI(env.TEST_PLAY_PUBLIC_KEY, "RS256");
  google.extra = async (request) => {
    if (request.url === GOOGLE_TOKEN && request.method === "POST") {
      const form = Object.fromEntries(new URLSearchParams(await request.text()));
      const { payload } = await jwtVerify(form.assertion ?? "", await publicKey, {
        issuer: "play-verify@tarra-code-test.iam.gserviceaccount.com",
        audience: GOOGLE_TOKEN,
      });
      mock.tokenRequests += 1;
      mock.scopes.push(String(payload.scope));
      return Response.json({ access_token: `ya29.play-${mock.tokenRequests}`, expires_in: 3599 });
    }
    if (!request.url.startsWith(PLAY)) {
      return undefined;
    }
    mock.calls.push({ method: request.method, url: request.url, authorization: request.headers.get("Authorization") });
    if (mock.status !== undefined) {
      return new Response("{}", { status: mock.status });
    }
    const path = request.url.slice(PLAY.length);
    if (path.startsWith("/purchases/voidedpurchases")) {
      return Response.json({ voidedPurchases: mock.voided.map((purchaseToken) => ({ purchaseToken, voidedTimeMillis: String(Date.now()) })) });
    }
    if (request.method === "POST" && path.endsWith(":cancel")) {
      if (mock.cancelStatus !== undefined) {
        return new Response("{}", { status: mock.cancelStatus });
      }
      const cancelled = decodeURIComponent((path.split("/tokens/")[1] ?? "").slice(0, -":cancel".length));
      const answer = mock.answers.get(cancelled);
      if (answer === undefined) {
        return Response.json({ error: { code: 404 } }, { status: 404 });
      }
      if (mock.cancelLags !== true) {
        mock.answers.set(cancelled, { ...answer, subscriptionState: "SUBSCRIPTION_STATE_CANCELED" });
      }
      return new Response(null, { status: 204 });
    }
    if (request.method === "POST" && path.endsWith(":acknowledge")) {
      return mock.ackStatus !== undefined ? new Response("{}", { status: mock.ackStatus }) : new Response(null, { status: 204 });
    }
    const token = decodeURIComponent(path.split("/tokens/")[1] ?? "");
    const forToken = mock.tokenStatus?.get(token);
    if (forToken !== undefined) {
      return Response.json({ error: { code: forToken } }, { status: forToken });
    }
    const answer = mock.answers.get(token);
    return answer === undefined ? Response.json({ error: { code: 404 } }, { status: 404 }) : Response.json(answer);
  };
  return mock;
}

/** A `SubscriptionPurchaseV2` for `code_pro`. */
export function subscription(overrides: {
  state?: string;
  expiry?: number;
  basePlan?: string;
  offer?: string;
  trial?: boolean;
  acknowledged?: boolean;
  obfuscated?: string;
  promo?: boolean;
  test?: boolean;
} = {}): Record<string, unknown> {
  return {
    kind: "androidpublisher#subscriptionPurchaseV2",
    subscriptionState: overrides.state ?? "SUBSCRIPTION_STATE_ACTIVE",
    acknowledgementState: overrides.acknowledged === true ? "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED" : "ACKNOWLEDGEMENT_STATE_PENDING",
    latestOrderId: "GPA.0000-0000-0000-00000",
    regionCode: "ID",
    ...(overrides.obfuscated !== undefined ? { externalAccountIdentifiers: { obfuscatedExternalAccountId: overrides.obfuscated } } : {}),
    ...(overrides.test === true ? { testPurchase: {} } : {}),
    lineItems: [
      {
        productId: "code_pro",
        expiryTime: new Date(overrides.expiry ?? Date.now() + 30 * 86_400_000).toISOString(),
        offerDetails: { basePlanId: overrides.basePlan ?? "monthly", ...(overrides.offer !== undefined ? { offerId: overrides.offer } : {}) },
        ...(overrides.trial === true ? { offerPhase: { freeTrial: {} } } : { offerPhase: { basePrice: {} } }),
        // Play sets it on the line item (SubscriptionPurchaseLineItem.signupPromotion).
        ...(overrides.promo === true ? { signupPromotion: { oneTimeCode: {} } } : {}),
      },
    ],
  };
}

/** A `ProductPurchase`: state 0 purchased, 1 canceled, 2 pending. */
export function product(state = 0, overrides: { acknowledged?: boolean; obfuscated?: string; test?: boolean; promoCode?: boolean } = {}): Record<string, unknown> {
  return {
    kind: "androidpublisher#productPurchase",
    purchaseState: state,
    consumptionState: 0,
    acknowledgementState: overrides.acknowledged === true ? 1 : 0,
    orderId: "GPA.1111-1111-1111-11111",
    regionCode: "ID",
    ...(overrides.obfuscated !== undefined ? { obfuscatedExternalAccountId: overrides.obfuscated } : {}),
    ...(overrides.test === true ? { purchaseType: 0 } : {}),
    ...(overrides.promoCode === true ? { purchaseType: 1 } : {}),
  };
}

let tokenCounter = 0;

/** A fresh Play-like purchase token. */
export function purchaseToken(): string {
  tokenCounter += 1;
  return `opaque.${tokenCounter}.${crypto.randomUUID().replaceAll("-", "")}`;
}

export interface VerifyCall {
  productId: string;
  purchaseToken: string;
  packageName?: string;
  installHash?: string;
  session?: string;
  appCheck?: string | null;
  /** Client IP (`CF-Connecting-IP`); a fresh one per call by default, so the per-IP limit never couples tests. */
  ip?: string;
  /** The `code_pro` token a Founder purchase replaces. */
  replaces?: string;
}

export async function verify(google: Google, call: VerifyCall): Promise<Response> {
  const headers: Record<string, string> = { "CF-Connecting-IP": call.ip ?? nextIp() };
  const appCheck = call.appCheck === undefined ? await appCheckToken(google.appCheck[0]!) : call.appCheck;
  if (appCheck !== null) {
    headers["X-Firebase-AppCheck"] = appCheck;
  }
  if (call.session !== undefined) {
    headers.Authorization = `Bearer ${call.session}`;
  }
  return api("/v1/purchases/verify", {
    method: "POST",
    headers,
    body: JSON.stringify({
      packageName: call.packageName ?? "com.tarrasmart.code",
      productId: call.productId,
      purchaseToken: call.purchaseToken,
      installHash: call.installHash ?? `install${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
      ...(call.replaces !== undefined ? { replaces: call.replaces } : {}),
    }),
  });
}

/** Checks the signature with the run's public key and returns the statement; throws on a bad signature. */
export async function openStatement(answer: { statement: string; sig: string; kid: string }): Promise<Record<string, unknown>> {
  const bytes = Buffer.from(answer.statement, "base64url");
  const key = await crypto.subtle.importKey("raw", Buffer.from(env.TEST_ENTITLEMENT_PUBLIC_KEY, "base64url"), { name: "Ed25519" }, false, ["verify"]);
  const message = new Uint8Array([...new TextEncoder().encode(ENTITLEMENT_CONTEXT), 0, ...bytes]);
  if (!(await crypto.subtle.verify({ name: "Ed25519" }, key, Buffer.from(answer.sig, "base64url"), message))) {
    throw new Error("bad statement signature");
  }
  return JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
}

export async function sha256Url(text: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("base64url");
}
