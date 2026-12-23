import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { RESET_DELAY_MS, runResets } from "../src/devices/reset";
import { clearFcmCache } from "../src/push/fcm";
import { nextIp } from "./accounts";
import { api } from "./client";
import { type Google, appCheckToken, idToken, newGoogle, serveGoogle } from "./google";
import {
  type FcmMock,
  type TestAccount,
  type TestLinkDevice,
  account,
  addDevice,
  errorCode,
  join,
  serveFcm,
  setPushToken,
  waitFor,
} from "./link";

let google: Google;
let fcm: FcmMock;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  clearFcmCache();
  serveGoogle(google);
  fcm = serveFcm(google);
});

function startOver(session: string, body: unknown = {}): Promise<Response> {
  return api("/v1/devices/reset", { method: "POST", headers: { Authorization: `Bearer ${session}` }, body: JSON.stringify(body) });
}

function cancel(d: TestLinkDevice): Promise<Response> {
  return api("/v1/devices/reset", { method: "DELETE", headers: { Authorization: `Bearer ${d.token}` } });
}

function readList(d: TestLinkDevice): Promise<Response> {
  return api("/v1/devices", { headers: { Authorization: `Bearer ${d.token}` } });
}

async function accountRow(accountId: string): Promise<{ reset_at: number | null; list_chain: number; list_head: number }> {
  const row = await env.DB.prepare("SELECT reset_at, list_chain, list_head FROM accounts WHERE account_id = ?")
    .bind(accountId)
    .first<{ reset_at: number | null; list_chain: number; list_head: number }>();
  return row!;
}

async function status(id: string): Promise<string | undefined> {
  return (await env.DB.prepare("SELECT status FROM devices WHERE device_id = ?").bind(id).first<{ status: string }>())?.status;
}

/** A Pro account with two listed devices (one with a push token), a stored chain entry, and the asking guest phone. */
async function lostAll(): Promise<{ acc: TestAccount; a: TestLinkDevice; b: TestLinkDevice; guest: TestLinkDevice }> {
  const acc = await account(google);
  const a = await addDevice(acc);
  const b = await addDevice(acc);
  const guest = await addDevice(acc, false);
  await setPushToken(b, `fcm-of-${b.deviceId}`);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO device_lists (account_id, chain, version, op, signer, entry, entry_hash, created_at) VALUES (?, 0, 1, 'genesis', ?, x'7b7d', zeroblob(32), ?)",
    ).bind(acc.accountId, a.deviceId, Date.now()),
    env.DB.prepare("UPDATE accounts SET list_head = 1 WHERE account_id = ?").bind(acc.accountId),
  ]);
  return { acc, a, b, guest };
}

/** An app session whose Google sign-in was `authAgeS` seconds ago. */
async function sessionAged(sub: string, authAgeS: number): Promise<string> {
  const t = Math.floor(Date.now() / 1000);
  const res = await api("/v1/account/session", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await idToken(google.firebase[0]!, { sub, auth_time: t - authAgeS, iat: t - 5 })}`,
      "CF-Connecting-IP": nextIp(),
      "X-Firebase-AppCheck": await appCheckToken(google.appCheck[0]!),
    },
    body: JSON.stringify({ client: "app" }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { accountSession: string }).accountSession;
}

describe("Start over (POST /v1/devices/reset and DELETE /v1/devices/reset, reset expiry)", () => {
  it("sets the time 24 h ahead, tells the account room and wakes every listed device, and repeats answer the same time", async () => {
    const { acc, a, b } = await lostAll();
    const { client: room } = await join(a, "account");
    const before = Date.now();

    const res = await startOver(acc.session);

    expect(res.status).toBe(200);
    const { resetAt } = (await res.json()) as { resetAt: number };
    expect(resetAt).toBeGreaterThanOrEqual(before + RESET_DELAY_MS);
    expect(resetAt).toBeLessThanOrEqual(Date.now() + RESET_DELAY_MS);
    expect(await room.nextOfType("reset_pending")).toEqual({ type: "reset_pending", resetAt });
    expect((await accountRow(acc.accountId)).reset_at).toBe(resetAt);
    await waitFor(() => fcm.sends.some((s) => s.text.includes(`fcm-of-${b.deviceId}`)));
    const list = (await (await readList(a)).json()) as { resetPending: number | null };
    expect(list.resetPending).toBe(resetAt);

    const again = await startOver(acc.session);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ resetAt });
    expect(await status(a.deviceId)).toBe("listed");
    room.ws.close();
  });

  it("needs the app's fresh sign-in, an empty body and a list to start over from, once a day", async () => {
    const { acc, a } = await lostAll();
    const sub = `reset-stale-${crypto.randomUUID()}`;
    const stale = await sessionAged(sub, 400);
    const staleRes = await startOver(stale);
    expect(staleRes.status).toBe(401);
    expect(await errorCode(staleRes)).toBe("reauth_required");
    expect((await startOver(acc.session, { now: true })).status).toBe(400);
    const deviceAuth = await api("/v1/devices/reset", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: "{}" });
    expect(deviceAuth.status).toBe(401);

    const empty = await account(google);
    const none = await startOver(empty.session);
    expect(none.status).toBe(404);
    expect(await errorCode(none)).toBe("not_found");

    expect((await startOver(acc.session)).status).toBe(200);
    expect((await cancel(a)).status).toBe(204);
    const second = await startOver(acc.session);
    expect(second.status).toBe(429);
    expect(await errorCode(second)).toBe("rate_limited");
    expect((await accountRow(acc.accountId)).reset_at).toBeNull();
  });

  it("lets any listed device cancel, tells the others who did, and refuses a guest", async () => {
    const { acc, a, b, guest } = await lostAll();
    expect((await startOver(acc.session)).status).toBe(200);
    const { client: room } = await join(b, "account");

    const byGuest = await cancel(guest);
    expect(byGuest.status).toBe(403);
    expect(await errorCode(byGuest)).toBe("not_member");
    expect((await accountRow(acc.accountId)).reset_at).not.toBeNull();

    expect((await cancel(a)).status).toBe(204);

    expect(await room.nextOfType("reset_pending")).toEqual({ type: "reset_pending", resetAt: null, by: a.deviceId });
    expect((await accountRow(acc.accountId)).reset_at).toBeNull();
    expect((await cancel(a)).status).toBe(204);
    await runResets(env as never, Date.now() + 2 * RESET_DELAY_MS);
    expect(await status(a.deviceId)).toBe("listed");
    expect(await status(b.deviceId)).toBe("listed");
    room.ws.close();
  });

  it("removes every listed device only after 24 h: sockets close, tokens and push tokens go, a new chain starts", async () => {
    const { acc, a, b, guest } = await lostAll();
    const res = await startOver(acc.session);
    const { resetAt } = (await res.json()) as { resetAt: number };
    const { client: room } = await join(a, "account");

    const before = (await (await readList(guest)).json()) as { chain: number; head: number };
    expect(before).toMatchObject({ chain: 0, head: 1 });
    await runResets(env as never, resetAt - 1);
    expect(await status(a.deviceId)).toBe("listed");

    await runResets(env as never, resetAt);

    expect((await room.closed).code).toBe(4403);
    expect(await status(a.deviceId)).toBe("removed");
    expect(await status(b.deviceId)).toBe("removed");
    expect(await status(guest.deviceId)).toBe("guest");
    expect(await accountRow(acc.accountId)).toEqual({ reset_at: null, list_chain: 1, list_head: 0 });
    expect(await env.DB.prepare("SELECT 1 FROM push_tokens WHERE device_id = ?").bind(b.deviceId).first()).toBeNull();
    const old = await env.DB.prepare("SELECT count(*) AS n FROM device_lists WHERE account_id = ? AND chain = 0").bind(acc.accountId).first<{ n: number }>();
    expect(old?.n).toBe(1);
    const refused = await readList(a);
    expect(refused.status).toBe(403);
    expect(await errorCode(refused)).toBe("device_removed");
    // The guest that asked sees the old chain ended (a new chain number with no entries) and drops it.
    const fresh = (await (await readList(guest)).json()) as { chain: number; head: number; entries: unknown[]; resetPending: unknown };
    expect(fresh).toMatchObject({ accountId: acc.accountId, chain: 1, head: 0, entries: [], resetPending: null });
  });
});
