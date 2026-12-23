import { env } from "cloudflare:workers";
import { importSPKI, jwtVerify } from "jose";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  deleteUserUrl,
  DELETION_BLOCKS_MS,
  DELETION_LIMIT,
  DELETION_PARK_AFTER,
  MARKER_KEEP_MS,
  PARKED_HOUR,
  resetDeletionAuth,
  runDeletionJobs,
} from "../src/account/deletion-jobs";
import { EXPORT_FOOTER } from "../src/account/export";
import { clearJwksCache } from "../src/auth/jwks";
import { SCOPES } from "../src/limits/limits";
import { ipKey, nextIp, spend } from "./accounts";
import { api, captureLogs } from "./client";
import { appCheckToken, type Google, idToken, newGoogle, serveGoogle } from "./google";
import { addDevice, errorCode, everyRow, GOOGLE_TOKEN, join, setPushToken, type TestAccount } from "./link";

let google: Google;
let counter = 0;

const WEB = "https://code.tarrasmart.com";
const nowS = (): number => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  resetDeletionAuth();
  google.calls.clear();
  google.extra = undefined;
  serveGoogle(google);
});

interface Person extends TestAccount {
  sub: string;
}

/**
 * `POST /v1/account/session` for a Firebase user `sub`; `authAgeS` sets how long ago the Google sign-in was, `iatS` when the ID token was
 * issued (default 5 s ago).
 */
async function sessionFor(sub: string, client: "app" | "web" | "connector" = "app", authAgeS = 20, iatS?: number): Promise<Response> {
  const t = nowS();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${await idToken(google.firebase[0]!, { sub, auth_time: Math.min(t - authAgeS, iatS ?? t), iat: iatS ?? t - 5 })}`,
    "CF-Connecting-IP": nextIp(),
  };
  if (client === "app") {
    headers["X-Firebase-AppCheck"] = await appCheckToken(google.appCheck[0]!);
  }
  return api("/v1/account/session", { method: "POST", headers, body: JSON.stringify(client === "app" ? { client: "app" } : { client }) });
}

async function person(authAgeS = 20): Promise<Person> {
  counter += 1;
  const sub = `account-data-${counter}-${crypto.randomUUID()}`;
  const res = await sessionFor(sub, "app", authAgeS);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { accountSession: string; accountId: string };
  return { sub, session: body.accountSession, accountId: body.accountId };
}

async function webSession(sub: string): Promise<string> {
  const res = await sessionFor(sub, "web");
  expect(res.status).toBe(200);
  return ((await res.json()) as { accountSession: string }).accountSession;
}

async function addPurchase(accountId: string, hash: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO purchases (token_hash, token_sealed, product_id, base_plan, offer, plan, source, play_state, period_end, " +
      "checked_at, next_check_at, account_id, state_since, created_at) " +
      "VALUES (?, x'0102', 'code_pro', 'monthly', NULL, 'pro', 'subscription', 'active', ?, ?, ?, ?, ?, ?)",
  )
    .bind(hash, now + 86_400_000, now, now, accountId, now, now)
    .run();
}

async function addShare(owner: TestAccount, ownerDevice: string, memberAccount?: TestAccount, memberDevice?: string): Promise<string> {
  const shareId = `0${Array.from(crypto.getRandomValues(new Uint8Array(25)), (b) => "0123456789abcdefghjkmnpqrstvwxyz"[b % 32]).join("")}`;
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO shares (share_id, owner_account_id, owner_device_id, role, state, created_at, expires_at) VALUES (?, ?, ?, 'view', 'active', ?, ?)",
  )
    .bind(shareId, owner.accountId, ownerDevice, now, now + 3_600_000)
    .run();
  if (memberAccount !== undefined && memberDevice !== undefined) {
    await env.DB.prepare(
      "INSERT INTO share_members (share_id, account_id, device_id, state, requested_at, allowed_at) VALUES (?, ?, ?, 'allowed', ?, ?)",
    )
      .bind(shareId, memberAccount.accountId, memberDevice, now, now)
      .run();
  }
  return shareId;
}

async function addListEntry(accountId: string, signer: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO device_lists (account_id, chain, version, op, signer, entry, entry_hash, created_at) VALUES (?, 0, 1, 'genesis', ?, x'7b7d', ?, ?)",
  )
    .bind(accountId, signer, new Uint8Array(32), Date.now())
    .run();
  await env.DB.prepare("UPDATE accounts SET list_head = 1 WHERE account_id = ?").bind(accountId).run();
}

function exportOf(session: string, origin?: string): Promise<Response> {
  return api("/v1/account/export", { headers: { Authorization: `Bearer ${session}`, ...(origin ? { Origin: origin } : {}) } });
}

async function remove(session: string, options: { appCheck?: boolean; body?: unknown; origin?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${session}` };
  if (options.appCheck ?? true) {
    headers["X-Firebase-AppCheck"] = await appCheckToken(google.appCheck[0]!);
  }
  if (options.origin !== undefined) {
    headers.Origin = options.origin;
  }
  return api("/v1/account", { method: "DELETE", headers, body: JSON.stringify(options.body ?? { confirm: "DELETE" }) });
}

/** Every value in D1 that names the account, by table. */
async function rowsNaming(accountId: string): Promise<string[]> {
  const found: string[] = [];
  for (const table of ["accounts", "devices", "push_tokens", "device_lists", "shares", "share_members", "purchases", "deletions"]) {
    const { results } = await env.DB.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>();
    for (const row of results) {
      if (Object.values(row).some((v) => v === accountId)) {
        found.push(table);
      }
    }
  }
  return found;
}

interface IdentityToolkitMock {
  calls: { url: string; localId: unknown; authorization: string | null }[];
  status: number;
  body: string;
  scopes: string[];
}

function serveIdentityToolkit(): IdentityToolkitMock {
  const mock: IdentityToolkitMock = { calls: [], status: 200, body: "{}", scopes: [] };
  const publicKey = importSPKI(env.TEST_PLAY_PUBLIC_KEY, "RS256");
  google.extra = async (request) => {
    if (request.url === GOOGLE_TOKEN && request.method === "POST") {
      const form = Object.fromEntries(new URLSearchParams(await request.text()));
      const { payload } = await jwtVerify(form.assertion ?? "", await publicKey, {
        issuer: "auth-delete@example.invalid",
        audience: GOOGLE_TOKEN,
      });
      mock.scopes.push(String(payload.scope));
      return Response.json({ access_token: "ya29.auth-admin", expires_in: 3599 });
    }
    if (request.url === deleteUserUrl("tarra-code-test")) {
      const body = (await request.json()) as { localId?: unknown };
      mock.calls.push({ url: request.url, localId: body.localId, authorization: request.headers.get("Authorization") });
      return new Response(mock.body, { status: mock.status });
    }
    return undefined;
  };
  return mock;
}

describe("web sessions (the deletion page)", () => {
  it("need no App Check, never create an account, and open only export and delete", async () => {
    const stranger = await sessionFor(`web-stranger-${crypto.randomUUID()}`, "web");
    expect(stranger.status).toBe(404);
    expect(await errorCode(stranger)).toBe("not_found");

    const p = await person();
    const res = await sessionFor(p.sub, "web");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { accountSession: string; accountId: string; created: boolean };
    expect(body.accountId).toBe(p.accountId);
    expect(body.created).toBe(false);
    const web = body.accountSession;

    expect((await exportOf(web)).status).toBe(200);
    const register = await api("/v1/devices/register", { method: "POST", headers: { Authorization: `Bearer ${web}` }, body: "{}" });
    expect(register.status).toBe(401);
    const verify = await api("/v1/purchases/verify", {
      method: "POST",
      headers: { Authorization: `Bearer ${web}`, "X-Firebase-AppCheck": await appCheckToken(google.appCheck[0]!) },
      body: JSON.stringify({ packageName: "com.tarrasmart.code", productId: "code_pro", purchaseToken: "token-abcdefghij" }),
    });
    expect(verify.status).toBe(401);
  });

  it(`are limited to ${SCOPES.sessionWeb.limit} per hour per IP`, async () => {
    const p = await person();
    const ip = nextIp();
    const token = await idToken(google.firebase[0]!, { sub: p.sub });
    const call = () =>
      api("/v1/account/session", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "CF-Connecting-IP": ip },
        body: JSON.stringify({ client: "web" }),
      });
    await spend("sessionWeb", await ipKey(ip), SCOPES.sessionWeb.limit - 1);
    expect((await call()).status).toBe(200);
    const over = await call();
    expect(over.status).toBe(429);
    expect(over.headers.get("Retry-After")).not.toBeNull();
  });

  it("answer CORS only for the public pages' origin", async () => {
    const preflight = await api("/v1/account", {
      method: "OPTIONS",
      headers: { Origin: WEB, "Access-Control-Request-Method": "DELETE", "Access-Control-Request-Headers": "authorization,content-type" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(WEB);
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("DELETE");
    expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBeNull();

    const p = await person();
    const ok = await exportOf(p.session, WEB);
    expect(ok.headers.get("Access-Control-Allow-Origin")).toBe(WEB);
    const other = await exportOf(p.session, "https://evil.example");
    expect(other.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const devices = await api("/v1/devices", { headers: { Origin: WEB } });
    expect(devices.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("GET /v1/account/export", () => {
  it("lists every row the server holds for the account and no secret", async () => {
    const p = await person();
    const phone = await addDevice(p);
    await setPushToken(phone, "fcm-token-canary-AAAA");
    await addListEntry(p.accountId, phone.deviceId);
    const other = await person();
    const otherPhone = await addDevice(other);
    const owned = await addShare(p, phone.deviceId, other, otherPhone.deviceId);
    const joined = await addShare(other, otherPhone.deviceId, p, phone.deviceId);
    await addPurchase(p.accountId, `hash-export-${p.accountId}`);

    const res = await exportOf(p.session);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const text = await res.text();
    const doc = JSON.parse(text) as Record<string, any>;
    expect(Object.keys(doc).sort()).toEqual(
      ["account", "deviceList", "deviceListEntriesEncrypted", "devices", "exportedAt", "footer", "purchases", "relay", "resetPending", "shares", "sharesJoined", "signIn"].sort(),
    );
    expect(doc.account.accountId).toBe(p.accountId);
    expect(doc.signIn.provider).toBe("google.com");
    expect(doc.devices).toHaveLength(1);
    expect(doc.devices[0]).toMatchObject({ deviceId: phone.deviceId, kind: "phone", client: "app", status: "listed", pushToken: true });
    expect(doc.devices[0].identityKey).toBe(Buffer.from(phone.device.identityKey).toString("base64url"));
    expect(doc.deviceList).toMatchObject({ version: 1, entries: [{ version: 1, op: "genesis", signer: phone.deviceId }] });
    expect(doc.shares).toEqual([expect.objectContaining({ shareId: owned, role: "view", members: 1 })]);
    expect(doc.sharesJoined).toEqual([expect.objectContaining({ shareId: joined, state: "allowed", deviceId: phone.deviceId })]);
    expect(doc.purchases).toEqual([expect.objectContaining({ productId: "code_pro", state: "active", linked: true })]);
    expect(doc.purchases[0]).toMatchObject({ trial: false, renewalStopPending: false });
    expect(doc.devices[0].keySignaturePresent).toBe(true);
    expect(Object.keys(doc.relay)).toHaveLength(2);
    expect(Object.values(doc.relay)[0]).toEqual({ seconds: 0, bytes: 0 });
    expect(doc.footer).toBe(EXPORT_FOOTER);
    for (const secret of ["fcm-token-canary-AAAA", p.sub, "person@example.com", "Canary Person", `hash-export-${p.accountId}`, otherPhone.deviceId]) {
      expect(text).not.toContain(secret);
    }
  });

  it("refuses the connector's session and a deleted account", async () => {
    const p = await person();
    const connector = await sessionFor(p.sub, "connector");
    const cs = ((await connector.json()) as { accountSession: string }).accountSession;
    expect((await exportOf(cs)).status).toBe(401);
    expect((await remove(p.session)).status).toBe(204);
    const gone = await exportOf(p.session);
    expect(gone.status).toBe(410);
    expect(await errorCode(gone)).toBe("account_deleted");
  });
});

describe("DELETE /v1/account", () => {
  it("removes every server row of the account at once and keeps the other accounts' rows", async () => {
    const p = await person();
    const fuidHash = (await env.DB.prepare("SELECT fuid_hash FROM accounts WHERE account_id = ?").bind(p.accountId).first<string>("fuid_hash"))!;
    const phone = await addDevice(p);
    const tablet = await addDevice(p, false);
    await setPushToken(phone, "fcm-token-delete");
    await addListEntry(p.accountId, phone.deviceId);
    const other = await person();
    const otherPhone = await addDevice(other);
    const owned = await addShare(p, phone.deviceId, other, otherPhone.deviceId);
    const joined = await addShare(other, otherPhone.deviceId, p, tablet.deviceId);
    const hash = `hash-delete-${p.accountId}`;
    await addPurchase(p.accountId, hash);

    const res = await remove(p.session);
    expect(res.status).toBe(204);
    expect(await rowsNaming(p.accountId)).toEqual([]);
    for (const id of [phone.deviceId, tablet.deviceId]) {
      expect(await env.DB.prepare("SELECT 1 FROM devices WHERE device_id = ?").bind(id).first()).toBeNull();
    }
    expect(await env.DB.prepare("SELECT 1 FROM shares WHERE share_id = ?").bind(owned).first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM shares WHERE share_id = ?").bind(joined).first()).not.toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM share_members WHERE share_id = ?").bind(joined).first("n")).toBe(0);
    const purchase = await env.DB.prepare("SELECT account_id FROM purchases WHERE token_hash = ?").bind(hash).first<{ account_id: string | null }>();
    expect(purchase).toEqual({ account_id: null });
    expect(await rowsNaming(other.accountId)).toContain("accounts");
    expect(await env.DB.prepare("SELECT 1 FROM devices WHERE device_id = ?").bind(otherPhone.deviceId).first()).not.toBeNull();

    expect(await env.DB.prepare("SELECT attempts, last_error FROM deletions WHERE fuid_hash = ?").bind(fuidHash).first()).toEqual({
      attempts: 0,
      last_error: null,
    });
    const all = await everyRow();
    for (const secret of [p.sub, "fcm-token-delete", "person@example.com"]) {
      expect(all).not.toContain(secret);
    }

    const again = await remove(p.session);
    expect(again.status).toBe(410);
    const signInAgain = await sessionFor(p.sub);
    expect(signInAgain.status).toBe(410);
    expect(await errorCode(signInAgain)).toBe("account_deleted");
    const token = await api("/v1/devices", { headers: { Authorization: `Bearer ${phone.token}` } });
    expect([401, 410]).toContain(token.status);
  });

  it("closes the account's rooms and its owned shares' rooms, and takes it out of joined shares", async () => {
    const p = await person();
    await addPurchase(p.accountId, `hash-rooms-${p.accountId}`);
    const phone = await addDevice(p);
    const other = await person();
    await addPurchase(other.accountId, `hash-rooms-${other.accountId}`);
    const otherPhone = await addDevice(other);
    const owned = await addShare(p, phone.deviceId, other, otherPhone.deviceId);
    const joined = await addShare(other, otherPhone.deviceId, p, phone.deviceId);

    const accountSock = (await join(phone, "account")).client;
    const ownedOwner = (await join(phone, `share:${owned}`)).client;
    const ownedMember = (await join(otherPhone, `share:${owned}`)).client;
    const joinedOwner = (await join(otherPhone, `share:${joined}`)).client;
    const joinedMember = (await join(phone, `share:${joined}`)).client;

    expect((await remove(p.session)).status).toBe(204);
    for (const client of [accountSock, ownedOwner, ownedMember, joinedMember]) {
      expect(await client.closed).toEqual({ code: 4410, reason: "account_deleted" });
    }
    expect(await joinedOwner.nextOfType("member_removed")).toEqual({ type: "member_removed", shareId: joined, accountId: p.accountId });
    joinedOwner.ws.close(1000, "done");
  });

  it("needs a sign-in from the last 5 minutes, App Check from the app, and the confirm word", async () => {
    const stale = await person(400);
    const res = await remove(stale.session);
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("reauth_required");
    expect(await rowsNaming(stale.accountId)).toEqual(["accounts"]);

    const p = await person();
    const noAppCheck = await remove(p.session, { appCheck: false });
    expect(noAppCheck.status).toBe(403);
    expect(await errorCode(noAppCheck)).toBe("app_check_failed");
    for (const body of [{}, { confirm: "delete" }, { confirm: "DELETE", extra: 1 }]) {
      expect((await remove(p.session, { body })).status).toBe(400);
    }
    expect(await rowsNaming(p.accountId)).toEqual(["accounts"]);

    const connector = ((await (await sessionFor(p.sub, "connector")).json()) as { accountSession: string }).accountSession;
    expect((await remove(connector)).status).toBe(401);
    expect(await rowsNaming(p.accountId)).toEqual(["accounts"]);
  });

  it("works from the web page with its session and no App Check, ending in the same state as in the app", async () => {
    const p = await person();
    const phone = await addDevice(p);
    await addPurchase(p.accountId, `hash-web-${p.accountId}`);
    const web = await webSession(p.sub);
    const res = await remove(web, { appCheck: false, origin: WEB });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(WEB);
    expect(await rowsNaming(p.accountId)).toEqual([]);
    expect(await env.DB.prepare("SELECT 1 FROM devices WHERE device_id = ?").bind(phone.deviceId).first()).toBeNull();
    expect((await sessionFor(p.sub, "web")).status).toBe(410);
  });
});

describe("deletion jobs (hourly Cron)", () => {
  async function deleted(): Promise<{ sub: string; fuidHash: string }> {
    const p = await person();
    const before = await env.DB.prepare("SELECT fuid_hash FROM accounts WHERE account_id = ?").bind(p.accountId).first<{ fuid_hash: string }>();
    expect((await remove(p.session)).status).toBe(204);
    return { sub: p.sub, fuidHash: before!.fuid_hash };
  }

  async function jobOf(fuidHash: string): Promise<{ attempts: number; last_error: string | null } | null> {
    return env.DB.prepare("SELECT attempts, last_error FROM deletions WHERE fuid_hash = ?").bind(fuidHash).first();
  }

  it("deletes the Firebase Auth user, then the job row; a user already gone counts as done", async () => {
    await env.DB.prepare("DELETE FROM deletions").run();
    const mock = serveIdentityToolkit();
    const a = await deleted();
    const b = await deleted();
    mock.body = JSON.stringify({ error: { code: 400, message: "USER_NOT_FOUND" } });
    mock.status = 200;
    const logs = await captureLogs(async () => {
      expect(await runDeletionJobs(env)).toBe(2);
    });
    expect(mock.calls.map((c) => c.localId)).toEqual([a.sub, b.sub]);
    expect(mock.calls.every((c) => c.authorization === "Bearer ya29.auth-admin")).toBe(true);
    expect(mock.scopes).toEqual(["https://www.googleapis.com/auth/identitytoolkit"]);
    expect(await jobOf(a.fuidHash)).toBeNull();
    expect(await jobOf(b.fuidHash)).toBeNull();
    expect(logs.join("\n")).not.toContain(a.sub);

    const c = await deleted();
    mock.status = 400;
    expect(await runDeletionJobs(env)).toBe(1);
    expect(await jobOf(c.fuidHash)).toBeNull();
    // The job row is gone, but an ID token minted before the deletion still refuses.
    expect((await sessionFor(c.sub)).status).toBe(410);
  });

  it("refuses an ID token issued before the deletion after the job row is gone, for every client", async () => {
    await env.DB.prepare("DELETE FROM deletions").run();
    const mock = serveIdentityToolkit();
    const p = await person();
    const fuid = (await env.DB.prepare("SELECT fuid_hash FROM accounts WHERE account_id = ?").bind(p.accountId).first<{ fuid_hash: string }>())!.fuid_hash;
    const issuedBefore = nowS() - 30;
    expect((await remove(p.session)).status).toBe(204);
    mock.status = 200;
    expect(await runDeletionJobs(env)).toBe(1);
    expect(await jobOf(fuid)).toBeNull();
    for (const client of ["app", "web", "connector"] as const) {
      const res = await sessionFor(p.sub, client, 40, issuedBefore);
      expect(res.status).toBe(410);
      expect(await errorCode(res)).toBe("account_deleted");
    }
    // No account row came back from the cached token.
    expect(await env.DB.prepare("SELECT 1 FROM accounts WHERE fuid_hash = ?").bind(fuid).first()).toBeNull();
    const marker = await env.DB.prepare("SELECT deleted_at FROM deletion_markers WHERE fuid_hash = ?").bind(fuid).first<{ deleted_at: number }>();
    expect(marker).not.toBeNull();
    // A token issued after the deletion (a new sign-in) is not refused by the marker.
    expect((await sessionFor(p.sub, "app", 1, nowS() + 2)).status).toBe(200);
  });

  it("keeps a marker 24 h, and while its job still waits on Google", async () => {
    await env.DB.prepare("DELETE FROM deletions").run();
    const mock = serveIdentityToolkit();
    const a = await deleted();
    const b = await deleted();
    await env.DB.prepare("UPDATE deletion_markers SET deleted_at = ? WHERE fuid_hash IN (?, ?)").bind(Date.now() - MARKER_KEEP_MS - 1000, a.fuidHash, b.fuidHash).run();
    // Google down: both jobs stay, so both markers stay although older than 24 h.
    mock.status = 500;
    await captureLogs(async () => {
      expect(await runDeletionJobs(env)).toBe(0);
    });
    const markers = async (): Promise<number> =>
      (await env.DB.prepare("SELECT count(*) AS n FROM deletion_markers WHERE fuid_hash IN (?, ?)").bind(a.fuidHash, b.fuidHash).first<{ n: number }>())!.n;
    expect(await markers()).toBe(2);
    expect((await sessionFor(a.sub)).status).toBe(410);
    // Jobs done: this run removes the job rows, the next drops the markers past 24 h.
    mock.status = 200;
    expect(await runDeletionJobs(env)).toBe(2);
    await runDeletionJobs(env);
    expect(await markers()).toBe(0);
    // A marker younger than 24 h stays without a job.
    const c = await deleted();
    expect(await runDeletionJobs(env)).toBe(1);
    await runDeletionJobs(env);
    expect(await env.DB.prepare("SELECT 1 FROM deletion_markers WHERE fuid_hash = ?").bind(c.fuidHash).first()).not.toBeNull();
  });

  it("keeps a failed job with an error code and tries again next hour", async () => {
    await env.DB.prepare("DELETE FROM deletions").run();
    const mock = serveIdentityToolkit();
    const a = await deleted();
    mock.status = 500;
    const logs = await captureLogs(async () => {
      expect(await runDeletionJobs(env)).toBe(0);
    });
    expect(await jobOf(a.fuidHash)).toEqual({ attempts: 1, last_error: "http_500" });
    expect(logs.join("\n")).toContain("deletion_job_failed");
    expect(logs.join("\n")).not.toContain(a.sub);
    mock.status = 200;
    expect(await runDeletionJobs(env)).toBe(1);
    expect(await jobOf(a.fuidHash)).toBeNull();
  });

  it("does at most the per-run limit and waits without the service account", async () => {
    await env.DB.prepare("DELETE FROM deletions").run();
    const mock = serveIdentityToolkit();
    for (let i = 0; i < DELETION_LIMIT + 1; i++) {
      await deleted();
    }
    const logs = await captureLogs(async () => {
      expect(await runDeletionJobs({ ...env, AUTH_SERVICE_ACCOUNT: undefined })).toBe(0);
    });
    expect(logs.join("\n")).toContain("auth_service_account");
    expect(mock.calls).toHaveLength(0);
    expect(await runDeletionJobs(env)).toBe(DELETION_LIMIT);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM deletions").first("n")).toBe(1);
  });

  // A job that fails for its own reason never holds back the queue or locks its person out.
  /** A time today outside the parked hour, so a run tries fresh jobs only. */
  function notParkedHour(): number {
    const t = Date.now();
    return new Date(t).getUTCHours() === PARKED_HOUR ? t + 2 * 3_600_000 : t;
  }

  it("runs jobs with fewer failures first, so 10 failing jobs never hold back a newer one", async () => {
    await env.DB.prepare("DELETE FROM deletions").run();
    const mock = serveIdentityToolkit();
    const stuck = [];
    for (let i = 0; i < DELETION_LIMIT; i++) {
      stuck.push(await deleted());
    }
    await env.DB.prepare("UPDATE deletions SET attempts = 3, last_error = 'http_403'").run();
    const fresh = await deleted();
    mock.status = 200;
    expect(await runDeletionJobs(env, notParkedHour())).toBe(DELETION_LIMIT);
    expect(await jobOf(fresh.fuidHash)).toBeNull();
    expect(mock.calls[0]?.localId).toBe(fresh.sub);
  });

  it("parks a job after DELETION_PARK_AFTER failures, counts it in usage_daily and tries it only in the parked hour", async () => {
    await env.DB.prepare("DELETE FROM deletions").run();
    const mock = serveIdentityToolkit();
    const a = await deleted();
    await env.DB.prepare("UPDATE deletions SET attempts = ? WHERE fuid_hash = ?").bind(DELETION_PARK_AFTER - 1, a.fuidHash).run();
    mock.status = 403;
    const logs = await captureLogs(async () => {
      expect(await runDeletionJobs(env, notParkedHour())).toBe(0);
    });
    expect(logs).toContain(JSON.stringify({ event: "deletion_job_parked", code: "http_403" }));
    expect(await jobOf(a.fuidHash)).toEqual({ attempts: DELETION_PARK_AFTER, last_error: "http_403" });
    // Parked: outside the parked hour no call is made for it, and the day's count says so.
    mock.calls.length = 0;
    const now = notParkedHour();
    const parkedLogs = await captureLogs(async () => {
      await runDeletionJobs(env, now);
    });
    expect(mock.calls).toHaveLength(0);
    expect(parkedLogs).toContain(JSON.stringify({ event: "deletion_jobs_parked", count: 1 }));
    const day = new Date(now).toISOString().slice(0, 10);
    expect(await env.DB.prepare("SELECT value FROM usage_daily WHERE day = ? AND metric = 'deletion_jobs_parked'").bind(day).first("value")).toBe(1);
    // In the parked hour it is tried again, and finishes once Google takes it.
    const parkedHour = new Date(now);
    parkedHour.setUTCHours(PARKED_HOUR, 5, 0, 0);
    mock.status = 200;
    expect(await runDeletionJobs(env, parkedHour.getTime())).toBe(1);
    expect(await jobOf(a.fuidHash)).toBeNull();
  });

  // A job older than 7 days never deletes the Firebase user a new account signs in with.
  it("drops a deletion job older than 7 days when POST /v1/account/session creates a new account for that Firebase user", async () => {
    await env.DB.prepare("DELETE FROM deletions").run();
    const mock = serveIdentityToolkit();
    const a = await deleted();
    await env.DB
      .prepare("UPDATE deletions SET requested_at = ?, attempts = ? WHERE fuid_hash = ?")
      .bind(Date.now() - 8 * 24 * 3_600_000, DELETION_PARK_AFTER, a.fuidHash)
      .run();
    const lines = await captureLogs(async () => {
      const res = await sessionFor(a.sub, "app", 1, nowS() + 2);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { created: boolean }).created).toBe(true);
    });
    expect(lines).toContain(JSON.stringify({ event: "deletion_job_superseded", count: 1 }));
    expect(await jobOf(a.fuidHash)).toBeNull();
    const day = new Date().toISOString().slice(0, 10);
    expect(await env.DB.prepare("SELECT value FROM usage_daily WHERE day = ? AND metric = 'deletion_jobs_superseded'").bind(day).first("value")).toBeGreaterThanOrEqual(1);
    // Even in the parked hour, nothing deletes this Firebase user any more.
    const parkedHour = new Date();
    parkedHour.setUTCHours(PARKED_HOUR, 5, 0, 0);
    mock.status = 200;
    await runDeletionJobs(env, parkedHour.getTime());
    expect(mock.calls.filter((c) => c.localId === a.sub)).toHaveLength(0);
  });

  // An outage is not the job's fault.
  it("never counts credential or network failures toward parking", async () => {
    await env.DB.prepare("DELETE FROM deletions").run();
    serveIdentityToolkit();
    const a = await deleted();
    google.extra = async () => {
      throw new Error("network down");
    };
    for (let i = 0; i < 3; i++) {
      await captureLogs(async () => {
        await runDeletionJobs(env, notParkedHour());
      });
    }
    const job = await jobOf(a.fuidHash);
    expect(job?.attempts).toBe(0);
    expect(["network", "token"]).toContain(job?.last_error);
  });

  it("refuses sign-in only while the deletion job is fresh, and a new deletion starts a fresh job", async () => {
    await env.DB.prepare("DELETE FROM deletions").run();
    serveIdentityToolkit();
    const a = await deleted();
    const res = await sessionFor(a.sub, "app", 1, nowS() + 2);
    expect(res.status).toBe(410);
    expect(await errorCode(res)).toBe("account_deleted");
    // The job waited (parked) past DELETION_BLOCKS_MS: the person can use AI Code again, and the new account supersedes
    // the job.
    await env.DB
      .prepare("UPDATE deletions SET requested_at = ?, attempts = ? WHERE fuid_hash = ?")
      .bind(Date.now() - DELETION_BLOCKS_MS - 60_000, DELETION_PARK_AFTER, a.fuidHash)
      .run();
    const again = await sessionFor(a.sub, "app", 1, nowS() + 3);
    expect(again.status).toBe(200);
    expect(await jobOf(a.fuidHash)).toBeNull();
    // Deleting the new account starts a fresh job: attempts 0, refused again.
    const session = ((await again.json()) as { accountSession: string }).accountSession;
    expect((await remove(session)).status).toBe(204);
    expect(await jobOf(a.fuidHash)).toEqual({ attempts: 0, last_error: null });
    expect((await sessionFor(a.sub, "app", 1, nowS() + 4)).status).toBe(410);
  });
});
