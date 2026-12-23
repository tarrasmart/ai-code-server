// Regression tests of the Worker limits.
// Each checks one limit. The global Play ceiling fills one bucket for the whole Worker, so
// these tests live in their own file (their own workerd) and never slow another file's purchase checks.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { utcDay } from "../src/day";
import { ipSubject, ipv6Prefix48, PLAY_CALL_CEILING, PLAY_CALLS_SUBJECT, prefixSubject, SCOPES } from "../src/limits/limits";
import { clearPlayCache } from "../src/purchases/play";
import { clearStatementCache } from "../src/purchases/statement";
import type { RateLimiter } from "../src/limits/rate-limiter";
import { ipKey, nextIp, signIn, spend, spendMany } from "./accounts";
import { type Google, newGoogle, serveGoogle } from "./google";
import { errorCode } from "./link";
import { purchaseToken, servePlay, subscription, verify } from "./play";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  clearPlayCache();
  clearStatementCache();
  serveGoogle(google);
});

/** A fresh /64 per call: 2001:db8:<random>:<random>::/64 (documentation range). */
function nextPrefix(): string {
  const [a, b, c, d] = crypto.getRandomValues(new Uint8Array(4));
  return `2001:db8:${((a! << 8) | b!).toString(16)}:${((c! << 8) | d!).toString(16)}`;
}

describe("an IPv6 caller is one address per /64", () => {
  it("gives every address of one /64 the same bucket, and IPv4 its full address", async () => {
    const prefix = nextPrefix();
    const one = await ipSubject(env, `${prefix}::1`);
    expect(await ipSubject(env, `${prefix}:ffff:1:2:3`)).toBe(one);
    expect(await ipSubject(env, `${prefix.toUpperCase()}:0:0:0:9`)).toBe(one);
    expect(await ipSubject(env, `${nextPrefix()}::1`)).not.toBe(one);
    expect(await ipSubject(env, "::ffff:10.1.2.3")).toBe(await ipSubject(env, "10.1.2.3"));
    expect(await ipSubject(env, "10.1.2.3")).not.toBe(await ipSubject(env, "10.1.2.4"));
  });

  it(`stops a /64 at ${SCOPES.verifyIp.limit} purchase checks an hour, whatever address of it calls`, async () => {
    const play = servePlay(google);
    const prefix = nextPrefix();
    await spend("verifyIp", await ipKey(`${prefix}::1`), SCOPES.verifyIp.limit);
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    const res = await verify(google, { productId: "code_pro", purchaseToken: token, ip: `${prefix}:abcd:1234:5678:9abc` });
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
    expect(play.calls).toHaveLength(0);
    expect((await verify(google, { productId: "code_pro", purchaseToken: token, ip: `${nextPrefix()}::1` })).status).toBe(200);
  });
});

describe("purchase checks per IPv6 /48", () => {
  it("names the /48 of an IPv6 address and none for IPv4", () => {
    expect(ipv6Prefix48("2001:db8:12:3456::1")).toBe("2001:db8:12::/48");
    expect(ipv6Prefix48("2001:0DB8:0012:ffff:1:2:3:4")).toBe("2001:db8:12::/48");
    expect(ipv6Prefix48("10.1.2.3")).toBeNull();
    expect(ipv6Prefix48("::ffff:10.1.2.3")).toBeNull();
  });

  it(`stops rotating /64s of one /48 at ${SCOPES.verifyIp48.limit} checks an hour, and leaves other /48s alone`, async () => {
    const play = servePlay(google);
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    const [a, b] = crypto.getRandomValues(new Uint8Array(2));
    const wide = `2001:db8:${((a! << 8) | b!).toString(16)}`;
    await spend("verifyIp48", await prefixSubject(env, `${wide}::/48`), SCOPES.verifyIp48.limit);
    // A /64 of that /48 never used before: its own bucket is empty, the /48's is full.
    const res = await verify(google, { productId: "code_pro", purchaseToken: token, ip: `${wide}:beef::1` });
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
    expect(play.calls).toHaveLength(0);
    expect((await verify(google, { productId: "code_pro", purchaseToken: token, ip: `${nextPrefix()}::1` })).status).toBe(200);
    expect((await verify(google, { productId: "code_pro", purchaseToken: token, ip: nextIp() })).status).toBe(200);
    // The 429 is counted for the weekly check, a number per day and scope only.
    const row = await env.DB.prepare("SELECT value FROM usage_daily WHERE day = ? AND metric = 'limited_verifyIp48'")
      .bind(utcDay(Date.now()))
      .first<{ value: number }>();
    expect(row?.value).toBeGreaterThanOrEqual(1);
  });
});

/** Sets this hour's count of a Worker-wide Play pool to its limit (written where the limiter keeps it, then reloaded). */
async function fill(scope: "playCallsAnonymous" | "playCallsSigned"): Promise<void> {
  const rule = SCOPES[scope];
  const pool = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`${scope}:${PLAY_CALLS_SUBJECT}`));
  await runInDurableObject(pool, (o: RateLimiter) => o.flush());
  await runInDurableObject(pool, (_o, state) => state.storage.put(`rate:${scope}:${Math.floor(Date.now() / rule.windowMs)}`, rule.limit));
  await evictDurableObject(pool);
}

/** Empties a Worker-wide Play pool again, so the next test starts with room. */
async function empty(scope: "playCallsAnonymous" | "playCallsSigned"): Promise<void> {
  const rule = SCOPES[scope];
  const pool = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`${scope}:${PLAY_CALLS_SUBJECT}`));
  await runInDurableObject(pool, (o: RateLimiter) => o.flush());
  await runInDurableObject(pool, (_o, state) => state.storage.put(`rate:${scope}:${Math.floor(Date.now() / rule.windowMs)}`, 0));
  await evictDurableObject(pool);
}

describe("the hourly ceiling on Play calls keeps a share for signed-in callers", () => {
  it("gives callers without an account a quarter of the ceiling and signed-in callers the rest", () => {
    expect(SCOPES.playCallsAnonymous.limit).toBe(PLAY_CALL_CEILING / 4);
    expect(SCOPES.playCallsAnonymous.limit + SCOPES.playCallsSigned.limit).toBe(PLAY_CALL_CEILING);
  });

  it(`answers rate_limited without asking Play once ${SCOPES.playCallsAnonymous.limit} calls without an account reached Play`, async () => {
    const play = servePlay(google);
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    expect((await verify(google, { productId: "code_pro", purchaseToken: token, ip: nextIp() })).status).toBe(200);
    const asked = play.calls.length;
    await fill("playCallsAnonymous");
    const res = await verify(google, { productId: "code_pro", purchaseToken: token, ip: nextIp() });
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
    expect(play.calls).toHaveLength(asked);
    await empty("playCallsAnonymous");
  });

  it("still reaches Play for a signed-in caller after a flood without an account spent its share from rotating /64s", async () => {
    const play = servePlay(google);
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    // The flood: rotating /64s spend part of the anonymous share for real, the stored count then stands at its limit.
    for (let i = 0; i < 5; i++) {
      expect((await verify(google, { productId: "code_pro", purchaseToken: token, ip: `${nextPrefix()}::1` })).status).toBe(200);
    }
    await fill("playCallsAnonymous");
    const blocked = await verify(google, { productId: "code_pro", purchaseToken: token, ip: `${nextPrefix()}::1` });
    expect([blocked.status, await errorCode(blocked)]).toEqual([429, "rate_limited"]);
    const asked = play.calls.length;
    const { session } = await signIn(google, `rr2-13-${crypto.randomUUID()}`);
    const res = await verify(google, { productId: "code_pro", purchaseToken: purchaseToken(), session, ip: `${nextPrefix()}::1` });
    // A fresh token Play does not know: the call reached the Play stub, which answered 404.
    expect([res.status, await errorCode(res)]).toEqual([422, "play_invalid"]);
    expect(play.calls.length).toBeGreaterThan(asked);
    await empty("playCallsAnonymous");
  });

  it("stops a signed-in caller at the signed-in pool, and one account at its own hourly limit", async () => {
    const play = servePlay(google);
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    const one = await signIn(google, `rr2-13-${crypto.randomUUID()}`);
    await spendMany(`playCallsAccount:${one.accountId}`, [{ scope: "playCallsAccount", key: "h" }], SCOPES.playCallsAccount.limit);
    const own = await verify(google, { productId: "code_pro", purchaseToken: token, session: one.session });
    expect([own.status, await errorCode(own)]).toEqual([429, "rate_limited"]);
    const two = await signIn(google, `rr2-13-${crypto.randomUUID()}`);
    expect((await verify(google, { productId: "code_pro", purchaseToken: purchaseToken(), session: two.session })).status).toBe(422);
    const asked = play.calls.length;
    await fill("playCallsSigned");
    const pooled = await verify(google, { productId: "code_pro", purchaseToken: token, session: two.session });
    expect([pooled.status, await errorCode(pooled)]).toEqual([429, "rate_limited"]);
    expect(play.calls).toHaveLength(asked);
    // Callers without an account keep their own share.
    expect((await verify(google, { productId: "code_pro", purchaseToken: token })).status).toBe(200);
    await empty("playCallsSigned");
  });
});

describe("a full /48 bucket never stops a signed-in purchase check", () => {
  it("lets a signed-in call from a fresh /64 of a full /48 reach Play and stops an anonymous one", async () => {
    const play = servePlay(google);
    const [a, b] = crypto.getRandomValues(new Uint8Array(2));
    const wide = `2001:db8:${((a! << 8) | b!).toString(16)}`;
    await spend("verifyIp48", await prefixSubject(env, `${wide}::/48`), SCOPES.verifyIp48.limit);
    const { session } = await signIn(google, `rr3-13-${crypto.randomUUID()}`);
    const asked = play.calls.length;
    const signed = await verify(google, { productId: "code_pro", purchaseToken: purchaseToken(), session, ip: `${wide}:cafe::1` });
    // A fresh token Play does not know: the call reached the Play stub, which answered 404.
    expect([signed.status, await errorCode(signed)]).toEqual([422, "play_invalid"]);
    expect(play.calls.length).toBeGreaterThan(asked);
    const token = purchaseToken();
    play.answers.set(token, subscription({ acknowledged: true }));
    const anonymous = await verify(google, { productId: "code_pro", purchaseToken: token, ip: `${wide}:f00d::1` });
    expect([anonymous.status, await errorCode(anonymous)]).toEqual([429, "rate_limited"]);
  });

  it("still counts a call whose account session does not verify against its address", async () => {
    const prefix = nextPrefix();
    await spend("verifyIp", await ipKey(`${prefix}::1`), SCOPES.verifyIp.limit);
    const res = await verify(google, { productId: "code_pro", purchaseToken: purchaseToken(), session: "not-a-session", ip: `${prefix}::2` });
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
  });
});
