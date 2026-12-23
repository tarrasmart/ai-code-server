// "During the 14-day trial the Link relay allowance is half of Pro's, 30 min and
// 500 MB a day". A trial cancelled in Play (stored `canceled` until its end) is still the trial: the row keeps a trial
// marker apart from the Play state, so `isTrial` and the relay ticket keep the half allowance; a paid subscription that
// was cancelled, and a promo code's free time, keep the full one.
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

/** A signed-in account whose Pro rests on one subscription in the given Play answer, verified through `POST /v1/purchases/verify`. */
async function accountWith(answer: Record<string, unknown>): Promise<{ acc: TestAccount; token: string; statement: Record<string, unknown> }> {
  const signed = await signIn(google, `trial-${crypto.randomUUID()}`);
  const acc: TestAccount = { accountId: signed.accountId, session: signed.session };
  const token = purchaseToken();
  play.answers.set(token, answer);
  const res = await verify(google, { productId: "code_pro", purchaseToken: token, session: acc.session });
  expect(res.status).toBe(200);
  return { acc, token, statement: await openStatement((await res.json()) as { statement: string; sig: string; kid: string }) };
}

async function todayLeft(acc: TestAccount): Promise<{ seconds: number; bytes: number }> {
  const a = await addDevice(acc);
  const b = await addDevice(acc);
  const res = await api("/v1/relay", {
    method: "POST",
    headers: { Authorization: `Bearer ${a.token}` },
    body: JSON.stringify({ peer: b.deviceId, room: "account" }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { todayLeft: { seconds: number; bytes: number } }).todayLeft;
}

const HALF = { seconds: 1800, bytes: 500_000_000 };
const FULL = { seconds: 3600, bytes: 1_000_000_000 };
const CANCELED = "SUBSCRIPTION_STATE_CANCELED";

describe("a trial cancelled in Play stays the trial until its end", () => {
  it("keeps the half relay allowance, with Pro and the canceled state", async () => {
    const { acc, token, statement } = await accountWith(subscription({ state: CANCELED, trial: true, offer: "trial14" }));
    expect(statement).toMatchObject({ plan: "pro", playState: "canceled" });
    const row = await env.DB.prepare("SELECT play_state, trial FROM purchases WHERE token_hash = ?")
      .bind(await sha256Url(token))
      .first<{ play_state: string; trial: number }>();
    expect(row).toEqual({ play_state: "canceled", trial: 1 });
    expect(await isTrial(env, acc.accountId, Date.now())).toBe(true);
    expect(await todayLeft(acc)).toEqual(HALF);
  });

  it("still halves the active trial", async () => {
    const { acc } = await accountWith(subscription({ trial: true, offer: "trial14" }));
    expect(await isTrial(env, acc.accountId, Date.now())).toBe(true);
    expect(await todayLeft(acc)).toEqual(HALF);
  });

  it("gives the full allowance to a paid subscription that was cancelled, even one bought through the trial offer", async () => {
    // Past the free phase Play reports the base price; the offer ID stays the one it was bought with.
    const { acc } = await accountWith(subscription({ state: CANCELED, offer: "trial14" }));
    expect(await isTrial(env, acc.accountId, Date.now())).toBe(false);
    expect(await todayLeft(acc)).toEqual(FULL);
  });

  it("gives the full allowance to a promo code's free time, cancelled or not", async () => {
    for (const state of ["SUBSCRIPTION_STATE_ACTIVE", CANCELED]) {
      const { acc } = await accountWith(subscription({ state, trial: true, promo: true }));
      expect(await isTrial(env, acc.accountId, Date.now()), state).toBe(false);
    }
  });

  it("leaves the marker when the trial converts to a paid period", async () => {
    const { acc, token } = await accountWith(subscription({ state: CANCELED, trial: true, offer: "trial14" }));
    play.answers.set(token, subscription({ offer: "trial14" }));
    expect((await verify(google, { productId: "code_pro", purchaseToken: token, session: acc.session })).status).toBe(200);
    expect(await isTrial(env, acc.accountId, Date.now())).toBe(false);
  });
});
