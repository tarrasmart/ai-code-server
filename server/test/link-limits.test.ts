// One account can no longer spend the shared Durable Object allowance through
// relays, pile up shares, or keep a share room full with silent sockets.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { utcDay } from "../src/day";
import { RELAY_DAY_FRAMES, ROOM_MAX_SOCKETS } from "../src/link/limits";
import { CRON_SHARES, MAX_SHARES_PER_ACCOUNT, runShareExpiry } from "../src/link/shares";
import { SCOPES } from "../src/limits/limits";
import { spend, testId } from "./accounts";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import {
  type Client,
  type TestLinkDevice,
  account,
  accountRoom,
  addDevice,
  addMember,
  createShare,
  errorCode,
  joinShare,
  mustOpen,
  open,
  postShare,
  revokeShare,
  waitFor,
} from "./link";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  serveGoogle(google);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function requestTicket(d: TestLinkDevice, peer: string): Promise<Response> {
  return api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${d.token}` }, body: JSON.stringify({ peer, room: "account" }) });
}

/** Whether `c` closes within `ms`, and how. */
async function closedWithin(c: Client, ms: number): Promise<{ code: number; reason: string } | null> {
  return Promise.race([c.closed, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
}

describe("relay sessions per paying account", () => {
  it("gives the place back when a session ends", async () => {
    const acc = await account(google);
    const a = await addDevice(acc);
    const b = await addDevice(acc);
    const places = (): Promise<string[]> =>
      runInDurableObject(accountRoom(acc.accountId), async (_o, state) => Object.keys((await state.storage.get<Record<string, unknown>>("relay:open")) ?? {}));
    const t = (await (await requestTicket(a, b.deviceId)).json()) as { ticket: string };
    expect(await places()).toEqual([t.ticket]);
    const ca = await mustOpen(`/v1/relay/${t.ticket}`, a.token);
    const cb = await mustOpen(`/v1/relay/${t.ticket}`, b.token);
    ca.ws.close(1000, "done");
    await cb.closed;
    await waitFor(async () => (await places()).length === 0);
  });

  it("refuses a ticket once the payer relayed its frames of the day (429 relay_cap)", async () => {
    const acc = await account(google);
    const a = await addDevice(acc);
    const b = await addDevice(acc);
    await accountRoom(acc.accountId).addRelay(utcDay(Date.now()), 0, 0, RELAY_DAY_FRAMES);
    const res = await requestTicket(a, b.deviceId);
    expect([res.status, await errorCode(res)]).toEqual([429, "relay_cap"]);
  });

  it("closes an open session 4429 relay_cap when the payer's frames of the day run out, before any tick", async () => {
    const acc = await account(google);
    const a = await addDevice(acc);
    const b = await addDevice(acc);
    await accountRoom(acc.accountId).addRelay(utcDay(Date.now()), 0, 0, RELAY_DAY_FRAMES - 10);
    const t = (await (await requestTicket(a, b.deviceId)).json()) as { ticket: string };
    const ca = await mustOpen(`/v1/relay/${t.ticket}`, a.token);
    const cb = await mustOpen(`/v1/relay/${t.ticket}`, b.token);
    for (let i = 0; i < 20; i++) {
      ca.ws.send(new Uint8Array([i]));
    }
    expect(await closedWithin(cb, 20_000)).toEqual({ code: 4429, reason: "relay_cap" });
  });
});

describe("shares per account and their expiry", () => {
  it(`refuses share ${MAX_SHARES_PER_ACCOUNT + 1} of one account with 429 rate_limited`, async () => {
    const acc = await account(google);
    const d = await addDevice(acc);
    for (let i = 0; i < MAX_SHARES_PER_ACCOUNT; i++) {
      await createShare(d);
    }
    const res = await postShare(d, { shareId: testId(), role: "view", expiresAt: Date.now() + 3_600_000 });
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
  });

  it(`allows ${SCOPES.shareCreates.limit} new shares a UTC day per account, though ended ones free the ${MAX_SHARES_PER_ACCOUNT}`, async () => {
    const acc = await account(google);
    const d = await addDevice(acc);
    await spend("shareCreates", acc.accountId, SCOPES.shareCreates.limit - 1);
    const shareId = await createShare(d);
    expect((await revokeShare(d.token, shareId)).status).toBe(204);
    const res = await postShare(d, { shareId: testId(), role: "view", expiresAt: Date.now() + 3_600_000 });
    expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
  });

  it(`deletes every expired share in one run, more than the ${CRON_SHARES} rooms it tells`, async () => {
    const acc = await account(google);
    const d = await addDevice(acc);
    const now = Date.now();
    const ids: string[] = [];
    for (let i = 0; i < CRON_SHARES + 15; i++) {
      const id = testId();
      ids.push(id);
      await env.DB.prepare(
        "INSERT INTO shares (share_id, owner_account_id, owner_device_id, role, state, created_at, expires_at, extended) VALUES (?, ?, ?, 'view', 'open', ?, ?, 0)",
      )
        .bind(id, acc.accountId, d.deviceId, now - 7_200_000, now - 3_600_000 + i)
        .run();
    }
    await runShareExpiry(env, now);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM shares WHERE owner_account_id = ?").bind(acc.accountId).first<{ n: number }>();
    expect(left?.n).toBe(0);
  });
});

/** A share whose room holds one socket per requester device of `n` other accounts. */
async function fullOfRequesters(n: number): Promise<{ owner: TestLinkDevice; shareId: string; requesters: { dev: TestLinkDevice; client: Client }[] }> {
  const ownerAcc = await account(google);
  const owner = await addDevice(ownerAcc);
  const shareId = await createShare(owner);
  const requesters: { dev: TestLinkDevice; client: Client }[] = [];
  for (let i = 0; i < n; i++) {
    const acc = await account(google, "free");
    const dev = await addDevice(acc, false);
    await addMember(shareId, acc, dev.deviceId, "requested");
    requesters.push({ dev, client: await mustOpen(`/v1/signal?room=share:${shareId}`, dev.token) });
  }
  return { owner, shareId, requesters };
}

describe("share rooms with silent requester sockets", () => {
  it("never refuses the sharing device its own room: the oldest requester makes room", async () => {
    const { owner, shareId, requesters } = await fullOfRequesters(ROOM_MAX_SOCKETS.share);
    const joined = await open(`/v1/signal?room=share:${shareId}`, owner.token);
    expect("ws" in joined).toBe(true);
    expect((await requesters[0]!.client.closed).code).toBe(4403);
  });

  it("closes a requester's socket 4403 when its request lapses, though it never sends", async () => {
    const { shareId, requesters } = await fullOfRequesters(1);
    const r = requesters[0]!;
    const past = Date.now() - 1;
    await env.DB.prepare("UPDATE share_members SET lapses_at = ? WHERE share_id = ?").bind(past, shareId).run();
    const stub = env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(`share:${shareId}`));
    await runInDurableObject(stub, (_o, state) => {
      for (const ws of state.getWebSockets()) {
        const a = ws.deserializeAttachment() as { share: { lapsesAt?: number } };
        a.share.lapsesAt = past;
        ws.serializeAttachment(a);
      }
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await closedWithin(r.client, 10_000))?.code).toBe(4403);
  });

  it("closes the earlier device's socket when the same account asks again from another device", async () => {
    const ownerAcc = await account(google);
    const owner = await addDevice(ownerAcc);
    const shareId = await createShare(owner);
    const acc = await account(google, "free");
    const first = await addDevice(acc, false);
    const second = await addDevice(acc, false);
    expect((await joinShare(acc, shareId, first.deviceId)).status).toBe(202);
    const client = await mustOpen(`/v1/signal?room=share:${shareId}`, first.token);
    expect((await joinShare(acc, shareId, second.deviceId)).status).toBe(202);
    expect((await closedWithin(client, 10_000))?.code).toBe(4403);
  });
});

describe("stale sockets are closed where they hold a place, and members are never refused by requesters", () => {
  it("leaves an idle account-room socket whose token expired open when another device joins", async () => {
    const acc = await account(google);
    const a = await addDevice(acc);
    const b = await addDevice(acc);
    const ca = await mustOpen("/v1/signal?room=account", a.token);
    await ca.nextOfType("welcome");
    const stub = env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(`account:${acc.accountId}`));
    await runInDurableObject(stub, (_o, state) => {
      for (const ws of state.getWebSockets()) {
        const at = ws.deserializeAttachment() as { exp: number };
        at.exp = Date.now() - 1;
        ws.serializeAttachment(at);
      }
    });
    const cb = await mustOpen("/v1/signal?room=account", b.token);
    const welcome = await cb.nextOfType("welcome");
    expect(welcome.members).toEqual([a.deviceId]);
    expect(await closedWithin(ca, 500)).toBeNull();
  });

  it("lets an approved member in when requesters fill the room: the oldest requester makes room", async () => {
    const { shareId, requesters } = await fullOfRequesters(ROOM_MAX_SOCKETS.share);
    const memberAcc = await account(google, "free");
    const member = await addDevice(memberAcc, false);
    await addMember(shareId, memberAcc, member.deviceId, "allowed");
    const joined = await open(`/v1/signal?room=share:${shareId}`, member.token);
    expect("ws" in joined).toBe(true);
    expect((await requesters[0]!.client.closed).code).toBe(4403);
  });
});

