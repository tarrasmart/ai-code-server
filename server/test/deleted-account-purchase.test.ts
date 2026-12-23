// A purchase bought while signed in carries the buying account's obfuscated ID in Play for good.
// An account deletion unlinks the row, so the same person signing in again (a new account, and a new Firebase UID because
// the Cron deletes the Firebase user) never matched it. The deletion keeps the Google identity hash on the row, and the
// row links again only to an account of the same Google account (`DELETE /v1/account`).
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { googleIdClaim, googleIdTag, storedTag, tagMatches } from "../src/account/google-id";
import { clearJwksCache } from "../src/auth/jwks";
import { parseKeyring } from "../src/crypto/keyring";
import { planFor } from "../src/devices/plan";
import { runPurchaseChecks, VOIDED_HOUR } from "../src/purchases/cron";
import { clearPlayCache } from "../src/purchases/play";
import { clearStatementCache } from "../src/purchases/statement";
import { obfuscatedAccountId } from "../src/purchases/store";
import { nextIp } from "./accounts";
import { api } from "./client";
import { appCheckToken, type Google, idToken, newGoogle, serveGoogle } from "./google";
import { addDevice } from "./link";
import { openStatement, type PlayMock, product, purchaseToken, servePlay, sha256Url, subscription, verify, markVoidedRead } from "./play";

let google: Google;
let play: PlayMock;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(async () => {
  clearJwksCache();
  clearPlayCache();
  clearStatementCache();
  serveGoogle(google);
  play = servePlay(google);
  // Runs after VOIDED_HOUR take no 3-day sweep; they still read the hourly voided window.
  await markVoidedRead();
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface Person {
  sub: string;
  googleId: string | undefined;
  session: string;
  accountId: string;
}

/** `POST /v1/account/session` as the app: Firebase user `sub` of Google account `googleId` (none: an ID token that names no Google identity). */
async function signInAs(sub: string, googleId: string | undefined): Promise<Person> {
  const firebase = googleId === undefined ? { sign_in_provider: "google.com" } : { sign_in_provider: "google.com", identities: { "google.com": [googleId] } };
  const res = await api("/v1/account/session", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await idToken(google.firebase[0]!, { sub, firebase })}`,
      "X-Firebase-AppCheck": await appCheckToken(google.appCheck[0]!),
      "CF-Connecting-IP": nextIp(),
    },
    body: JSON.stringify({}),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { accountSession: string; accountId: string };
  return { sub, googleId, session: body.accountSession, accountId: body.accountId };
}

/** A new Google account (a fresh Google ID) signing in for the first time. */
function newPerson(): Promise<Person> {
  return signInAs(`firebase-${crypto.randomUUID()}`, String(100_000_000_000 + Math.floor(Math.random() * 1e11)));
}

/**
 * `DELETE /v1/account`, then what the hourly Cron and a day do: the Firebase user is deleted and the 24 h marker
 * lapses. The same Google account signing in again is a new Firebase user, so a new UID and a new AI Code account.
 */
async function deleteAndReturn(p: Person): Promise<Person> {
  const fuid = await env.DB.prepare("SELECT fuid_hash FROM accounts WHERE account_id = ?").bind(p.accountId).first<{ fuid_hash: string }>();
  const res = await api("/v1/account", {
    method: "DELETE",
    headers: { Authorization: `Bearer ${p.session}`, "X-Firebase-AppCheck": await appCheckToken(google.appCheck[0]!) },
    body: JSON.stringify({ confirm: "DELETE" }),
  });
  expect(res.status).toBe(204);
  await env.DB.prepare("DELETE FROM deletions WHERE fuid_hash = ?").bind(fuid!.fuid_hash).run();
  await env.DB.prepare("DELETE FROM deletion_markers WHERE fuid_hash = ?").bind(fuid!.fuid_hash).run();
  const again = await signInAs(`firebase-${crypto.randomUUID()}`, p.googleId);
  expect(again.accountId).not.toBe(p.accountId);
  return again;
}

async function statement(res: Response): Promise<Record<string, unknown>> {
  expect(res.status).toBe(200);
  return openStatement((await res.json()) as { statement: string; sig: string; kid: string });
}

async function row(token: string): Promise<Record<string, unknown> | null> {
  return env.DB.prepare("SELECT * FROM purchases WHERE token_hash = ?").bind(await sha256Url(token)).first();
}

/** The tag a deletion stores for [googleId]: under the newest key of the test Worker's SEAL_KEY. */
function tagOf(googleId: string): Promise<string> {
  return googleIdTag(parseKeyring(env.SEAL_KEY)![0]!, googleId);
}

/** A time on the same day that is not the voided-list hour, so a run re-checks only. */
function notVoidedHour(t: number): number {
  return new Date(t).getUTCHours() === VOIDED_HOUR ? t + 2 * 3_600_000 : t;
}

/** What `GET /v1/entitlement` answers a new phone of the account. */
async function entitlement(p: Person): Promise<Record<string, unknown>> {
  const phone = await addDevice({ accountId: p.accountId, session: p.session }, false);
  return statement(await api("/v1/entitlement", { headers: { Authorization: `Bearer ${phone.token}` } }));
}

describe("a purchase of a deleted account", () => {
  it("links again to the same Google account's new account, for Pro and for Founder", async () => {
    const a = await newPerson();
    const pro = purchaseToken();
    const founder = purchaseToken();
    const obfuscated = await obfuscatedAccountId(a.accountId);
    play.answers.set(pro, subscription({ obfuscated, acknowledged: true }));
    play.answers.set(founder, product(0, { obfuscated, acknowledged: true }));
    expect((await statement(await verify(google, { productId: "code_pro", purchaseToken: pro, session: a.session }))).accountId).toBe(a.accountId);
    expect((await statement(await verify(google, { productId: "code_founder", purchaseToken: founder, session: a.session }))).accountId).toBe(a.accountId);

    const a2 = await deleteAndReturn(a);
    expect(await row(pro)).toMatchObject({ account_id: null, owner_gid_hash: await tagOf(a.googleId!) });
    expect(await entitlement(a2)).toMatchObject({ plan: "free", accountId: a2.accountId });

    // Play still names the deleted account's obfuscated ID; the same Google account links it again.
    const s = await statement(await verify(google, { productId: "code_pro", purchaseToken: pro, session: a2.session }));
    expect(s).toMatchObject({ plan: "pro", accountId: a2.accountId });
    expect(await row(pro)).toMatchObject({ account_id: a2.accountId, owner_gid_hash: null });
    const f = await statement(await verify(google, { productId: "code_founder", purchaseToken: founder, session: a2.session }));
    expect(f).toMatchObject({ plan: "founder", accountId: a2.accountId });
    expect(await entitlement(a2)).toMatchObject({ plan: "founder", accountId: a2.accountId });
    expect(await planFor(env, a2.accountId, Date.now())).toBe("pro");

    // A second deletion and return: Play still names the first account; the same Google account links it once more.
    const a3 = await deleteAndReturn(a2);
    expect((await statement(await verify(google, { productId: "code_pro", purchaseToken: pro, session: a3.session }))).accountId).toBe(a3.accountId);
  });

  it("never links it to another Google account, and leaves it for its own Google account after the refusal", async () => {
    const a = await newPerson();
    const pro = purchaseToken();
    play.answers.set(pro, subscription({ obfuscated: await obfuscatedAccountId(a.accountId), acknowledged: true }));
    await statement(await verify(google, { productId: "code_pro", purchaseToken: pro, session: a.session }));
    const a2 = await deleteAndReturn(a);

    const stranger = await newPerson();
    const s = await statement(await verify(google, { productId: "code_pro", purchaseToken: pro, session: stranger.session }));
    expect(s).not.toHaveProperty("accountId");
    expect(await row(pro)).toMatchObject({ account_id: null, owner_gid_hash: await tagOf(a.googleId!) });
    expect(await planFor(env, stranger.accountId, Date.now())).toBe("free");
    expect(await entitlement(stranger)).toMatchObject({ plan: "free", accountId: stranger.accountId });

    // A session whose ID token named no Google identity never matches either.
    const unnamed = await signInAs(`firebase-${crypto.randomUUID()}`, undefined);
    expect(await statement(await verify(google, { productId: "code_pro", purchaseToken: pro, session: unnamed.session }))).not.toHaveProperty("accountId");
    expect((await row(pro))?.account_id).toBeNull();

    expect((await statement(await verify(google, { productId: "code_pro", purchaseToken: pro, session: a2.session }))).accountId).toBe(a2.accountId);
    // Linked now: the stranger still never gets it.
    expect(await statement(await verify(google, { productId: "code_pro", purchaseToken: pro, session: stranger.session }))).not.toHaveProperty("accountId");
    expect((await row(pro))?.account_id).toBe(a2.accountId);
  });

  it("keeps on the row only a one-way hash: no account ID, email, Firebase UID or Google ID", async () => {
    const a = await newPerson();
    const pro = purchaseToken();
    play.answers.set(pro, subscription({ obfuscated: await obfuscatedAccountId(a.accountId), acknowledged: true }));
    await statement(await verify(google, { productId: "code_pro", purchaseToken: pro, session: a.session }));
    await deleteAndReturn(a);
    const stored = await row(pro);
    const text = JSON.stringify(stored);
    for (const value of [a.accountId, a.sub, a.googleId!, "person@example.com", "Canary Person", pro]) {
      expect(text).not.toContain(value);
    }
    expect(stored?.owner_gid_hash).toBe(await tagOf(a.googleId!));
    expect(stored?.owner_gid_hash).toMatch(/^[a-z0-9]{1,8}:[A-Za-z0-9_-]{43}$/);
    // Keyed, so a Google ID alone does not give it: not a plain or prefixed SHA-256 of the ID.
    const tag = String(stored?.owner_gid_hash).split(":")[1];
    expect(tag).not.toBe(await sha256Url(a.googleId!));
    expect(tag).not.toBe(await sha256Url(`tarra-code/google/v1${a.googleId!}`));
    expect(tag).not.toBe(await sha256Url(`tarra-code/google/v1\u0000${a.googleId!}`));
  });

  it("tags with a subkey of SEAL_KEY: another key gives another tag, and a tag from before a rotation still matches", async () => {
    const old = parseKeyring(env.SEAL_KEY)!;
    const fresh = parseKeyring(`k9:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`)!;
    const id = "123456789012345678901";
    const before = await googleIdTag(old[0]!, id);
    expect(await googleIdTag(fresh[0]!, id)).not.toBe(before);
    // Rotated ring: newest first, the old key still listed.
    const claim = await googleIdClaim([...fresh, ...old], id);
    expect(storedTag(claim)).toBe(await googleIdTag(fresh[0]!, id));
    expect(tagMatches(before, claim)).toBe(true);
    expect(tagMatches(before, await googleIdClaim([...fresh, ...old], "123456789012345678902"))).toBe(false);
    // The old key dropped: an old tag no longer matches (the ring keeps a key until every sealed row was re-sealed).
    expect(tagMatches(before, await googleIdClaim(fresh, id))).toBe(false);
    expect(tagMatches(null, claim)).toBe(false);
    expect(tagMatches(before, undefined)).toBe(false);
    expect(tagMatches("junk", "junk")).toBe(false);
  });

  // Nothing of the deleted owner outlives the purchase record.
  it("clears the tag when the purchase ends, keeps none on an ended row, and leaves nothing after the retention", async () => {
    const a = await newPerson();
    const [pro, founder, ended] = [purchaseToken(), purchaseToken(), purchaseToken()];
    const obfuscated = await obfuscatedAccountId(a.accountId);
    play.answers.set(pro, subscription({ obfuscated, acknowledged: true }));
    play.answers.set(founder, product(0, { obfuscated, acknowledged: true }));
    play.answers.set(ended, subscription({ obfuscated, acknowledged: true, state: "SUBSCRIPTION_STATE_EXPIRED", expiry: Date.now() - 60_000 }));
    for (const [t, productId] of [[pro, "code_pro"], [founder, "code_founder"], [ended, "code_pro"]] as const) {
      expect((await verify(google, { productId, purchaseToken: t, session: a.session })).status).toBe(200);
    }
    const tag = await tagOf(a.googleId!);
    await deleteAndReturn(a);
    expect((await row(pro))?.owner_gid_hash).toBe(tag);
    expect((await row(founder))?.owner_gid_hash).toBe(tag);
    // Already expired at the deletion: no tag.
    expect((await row(ended))?.owner_gid_hash).toBeNull();

    // Play ends the subscription at a re-check: the tag goes with it.
    play.answers.set(pro, subscription({ obfuscated, acknowledged: true, state: "SUBSCRIPTION_STATE_EXPIRED", expiry: Date.now() - 60_000 }));
    await env.DB.prepare("UPDATE purchases SET next_check_at = 9000000000000").run();
    await env.DB.prepare("UPDATE purchases SET next_check_at = 0 WHERE token_hash = ?").bind(await sha256Url(pro)).run();
    await runPurchaseChecks(env, notVoidedHour(Date.now()));
    expect(await row(pro)).toMatchObject({ play_state: "expired", owner_gid_hash: null });

    // A refunded Founder licence (the voided list): revoked, the tag goes too.
    play.voided = [founder];
    const hour3 = new Date();
    hour3.setUTCHours(VOIDED_HOUR, 5, 0, 0);
    await runPurchaseChecks(env, hour3.getTime());
    expect(await row(founder)).toMatchObject({ play_state: "revoked", owner_gid_hash: null });

    // The end of the retention deletes the rows; no table holds the tag any more.
    await runPurchaseChecks(env, Math.max(hour3.getTime(), Date.now()) + 31 * 86_400_000 + 3_600_000);
    expect(await row(pro)).toBeNull();
    expect(await row(founder)).toBeNull();
    for (const table of ["purchases", "founder_sales", "accounts", "deletions", "deletion_markers", "devices"]) {
      const { results } = await env.DB.prepare(`SELECT * FROM ${table}`).all();
      expect(JSON.stringify(results), table).not.toContain(tag.split(":")[1]!);
    }
  });

  // A purchase bought without an account still links to the first account that presents it.
  it("still links a purchase bought without an account to the first account that presents it, also after a deletion", async () => {
    const a = await newPerson();
    const pro = purchaseToken();
    play.answers.set(pro, subscription({ acknowledged: true }));
    await statement(await verify(google, { productId: "code_pro", purchaseToken: pro, session: a.session }));
    expect((await row(pro))?.account_id).toBe(a.accountId);
    await deleteAndReturn(a);
    const other = await newPerson();
    expect((await statement(await verify(google, { productId: "code_pro", purchaseToken: pro, session: other.session }))).accountId).toBe(other.accountId);
  });
});
