import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { runShareExpiry } from "../src/link/shares";
import { b64url, testId } from "./accounts";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import {
  type Client,
  HOUR,
  type TestAccount,
  type TestLinkDevice,
  account,
  addDevice,
  addMember,
  approveShare,
  createShare,
  envelopeText,
  errorCode,
  everyRow,
  isClient,
  join,
  joinShare,
  mustOpen,
  open,
  postShare,
  revokeShare,
  sendText,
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

interface Party {
  owner: TestAccount;
  ownerDevice: TestLinkDevice;
  shareId: string;
}

/** A Pro account with a listed sharing device and an open share. */
async function sharing(role = "view", lengthMs = HOUR): Promise<Party> {
  const owner = await account(google);
  const ownerDevice = await addDevice(owner);
  return { owner, ownerDevice, shareId: await createShare(ownerDevice, role, lengthMs) };
}

/** A Free account with a guest device, as a share recipient has. */
async function guest(): Promise<{ acc: TestAccount; dev: TestLinkDevice }> {
  const acc = await account(google, "free");
  return { acc, dev: await addDevice(acc, false) };
}

async function shareRow(shareId: string): Promise<Record<string, unknown> | null> {
  return env.DB.prepare("SELECT * FROM shares WHERE share_id = ?").bind(shareId).first();
}

async function memberRow(shareId: string, accountId: string): Promise<Record<string, unknown> | null> {
  return env.DB.prepare("SELECT * FROM share_members WHERE share_id = ? AND account_id = ?").bind(shareId, accountId).first();
}

function auth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

async function expectClosed(c: Client, code: number): Promise<void> {
  expect((await c.closed).code).toBe(code);
}

describe("create a share (POST /v1/shares)", () => {
  it("records an open share of a listed Pro device and answers the room", async () => {
    const owner = await account(google);
    const d = await addDevice(owner);
    const shareId = testId();
    const before = Date.now();
    const res = await postShare(d, { shareId, role: "terminal", expiresAt: before + 8 * HOUR });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ shareId, room: `share:${shareId}`, maxMembers: 5 });
    expect(await shareRow(shareId)).toMatchObject({
      owner_account_id: owner.accountId,
      owner_device_id: d.deviceId,
      role: "terminal",
      state: "open",
      extended: 0,
    });
    for (const length of [15 * 60_000, HOUR, 24 * HOUR, 7 * 24 * HOUR]) {
      expect((await postShare(d, { shareId: testId(), role: "view", expiresAt: Date.now() + length + 30_000 })).status).toBe(201);
    }
  });

  it("refuses a Free account, a guest device, a bad expiry, role, ID and a repeated ID", async () => {
    const free = await account(google, "free");
    const freeDevice = await addDevice(free);
    const ok = { shareId: testId(), role: "view", expiresAt: Date.now() + HOUR };
    const refused = await postShare(freeDevice, ok);
    expect(refused.status).toBe(403);
    expect(await errorCode(refused)).toBe("plan_required");

    const pro = await account(google);
    const guestDevice = await addDevice(pro, false);
    expect(await errorCode(await postShare(guestDevice, ok))).toBe("not_member");

    const d = await addDevice(pro);
    const bad = [
      { ...ok, expiresAt: Date.now() + 2 * HOUR },
      { ...ok, expiresAt: Date.now() + HOUR + 5 * 60_000 },
      { ...ok, expiresAt: "soon" },
      { ...ok, role: "admin" },
      { ...ok, shareId: "not-an-id" },
      { role: "view", expiresAt: Date.now() + HOUR },
    ];
    for (const body of bad) {
      const res = await postShare(d, body);
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("bad_request");
    }
    expect((await postShare(d, ok)).status).toBe(201);
    expect(await errorCode(await postShare(d, ok))).toBe("bad_request");
    expect((await api("/v1/shares", { method: "POST", body: JSON.stringify(ok) })).status).toBe(401);
  });
});

describe("list shares (GET /v1/shares)", () => {
  it("lists owned shares with their allowed members and the joined ones, unexpired only", async () => {
    const { owner, ownerDevice, shareId } = await sharing("workspace");
    const second = await createShare(ownerDevice, "view", 15 * 60_000);
    const old = await createShare(ownerDevice, "view", HOUR);
    await env.DB.prepare("UPDATE shares SET expires_at = ? WHERE share_id = ?").bind(Date.now() - 1, old).run();
    const { acc, dev } = await guest();
    await addMember(shareId, acc, dev.deviceId, "allowed");
    const other = await guest();
    await addMember(shareId, other.acc, other.dev.deviceId, "requested");

    const res = await api("/v1/shares", { headers: auth(ownerDevice.token) });
    expect(res.status).toBe(200);
    const row = (await shareRow(shareId)) as { expires_at: number };
    const secondRow = (await shareRow(second)) as { expires_at: number };
    expect(await res.json()).toEqual({
      shares: [
        { shareId: second, role: "view", expiresAt: secondRow.expires_at, state: "open", members: 0, owned: true },
        { shareId, role: "workspace", expiresAt: row.expires_at, state: "open", members: 1, owned: true },
      ],
    });

    const joined = await api("/v1/shares", { headers: auth(dev.token) });
    expect(await joined.json()).toEqual({
      shares: [{ shareId, role: "workspace", expiresAt: row.expires_at, state: "open", members: 1, owned: false }],
    });
    const requested = await api("/v1/shares", { headers: auth(other.dev.token) });
    expect(await requested.json()).toEqual({ shares: [] });
  });
});

describe("join a share (POST /v1/shares/:id/join)", () => {
  it("delivers a join_request with name, email and keys to the sharing device and writes none of them to D1", async () => {
    const { ownerDevice, shareId } = await sharing();
    const { client: ownerSocket } = await join(ownerDevice, `share:${shareId}`);
    const { acc, dev } = await guest();
    const before = Date.now();
    const res = await joinShare(acc, shareId, dev.deviceId);
    expect(res.status).toBe(202);
    const answer = (await res.json()) as { state: string; lapsesAt: number };
    expect(answer.state).toBe("requested");
    expect(answer.lapsesAt).toBeGreaterThanOrEqual(before + 120_000);
    expect(answer.lapsesAt).toBeLessThanOrEqual(Date.now() + 120_000);

    const request = await ownerSocket.nextOfType("join_request");
    expect(request).toEqual({
      type: "join_request",
      shareId,
      accountId: acc.accountId,
      deviceId: dev.deviceId,
      name: "Canary Person",
      email: "person@example.com",
      lapsesAt: answer.lapsesAt,
      identityKey: b64url(dev.device.identityKey),
      binding: { v: 1, deviceId: dev.deviceId, noiseKey: expect.any(String), notAfter: expect.any(Number), sig: expect.any(String) },
    });
    expect(await memberRow(shareId, acc.accountId)).toMatchObject({ device_id: dev.deviceId, state: "requested", lapses_at: answer.lapsesAt, allowed_at: null });
    const rows = await everyRow();
    expect(rows).not.toContain("person@example.com");
    expect(rows).not.toContain("Canary Person");
    // Durable Object storage of the share room holds no name or email either.
    const stub = env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(`share:${shareId}`));
    const stored = await runInDurableObject(stub, async (_o, state) => JSON.stringify([...(await state.storage.list()).entries()]));
    expect(stored).not.toContain("person@example.com");
    expect(stored).not.toContain("Canary Person");
    expect(stored).not.toContain("join_request");
  });

  it("answers allowed without a message for an allowed member's own device, and requested again for another device", async () => {
    const { ownerDevice, shareId } = await sharing();
    const { acc, dev } = await guest();
    await addMember(shareId, acc, dev.deviceId, "allowed");
    const { client: ownerSocket } = await join(ownerDevice, `share:${shareId}`);
    const res = await joinShare(acc, shareId, dev.deviceId);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ state: "allowed" });
    await expect(ownerSocket.nextOfType("join_request", 300)).rejects.toThrow("timeout");

    const second = await addDevice(acc, false);
    const again = await joinShare(acc, shareId, second.deviceId);
    expect(((await again.json()) as { state: string }).state).toBe("requested");
    expect((await ownerSocket.nextOfType("join_request")).deviceId).toBe(second.deviceId);
    expect(await memberRow(shareId, acc.accountId)).toMatchObject({ device_id: second.deviceId, state: "requested" });
  });

  it("refuses an unknown share, an expired one, the owner's own account and devices that are not the caller's", async () => {
    const { owner, ownerDevice, shareId } = await sharing();
    const { acc, dev } = await guest();
    const none = await joinShare(acc, testId(), dev.deviceId);
    expect(none.status).toBe(404);
    expect(await errorCode(none)).toBe("not_found");

    const ownDevice = await addDevice(owner, false);
    const own = await joinShare(owner, shareId, ownDevice.deviceId);
    expect(own.status).toBe(409);
    expect(await errorCode(own)).toBe("own_share");

    const foreign = await joinShare(acc, shareId, ownerDevice.deviceId);
    expect(foreign.status).toBe(403);
    expect(await errorCode(foreign)).toBe("not_member");
    await env.DB.prepare("UPDATE devices SET status = 'removed' WHERE device_id = ?").bind(dev.deviceId).run();
    expect(await errorCode(await joinShare(acc, shareId, dev.deviceId))).toBe("not_member");
    expect((await api(`/v1/shares/${shareId}/join`, { method: "POST", headers: auth(ownerDevice.token), body: JSON.stringify({ deviceId: dev.deviceId }) })).status).toBe(401);
    expect((await api(`/v1/shares/${shareId}/join`, { method: "POST", headers: auth(acc.session), body: "{}" })).status).toBe(400);

    const late = await guest();
    await env.DB.prepare("UPDATE shares SET expires_at = ? WHERE share_id = ?").bind(Date.now() - 1, shareId).run();
    const expired = await joinShare(late.acc, shareId, late.dev.deviceId);
    expect(expired.status).toBe(410);
    expect(await errorCode(expired)).toBe("expired");
  });

  it("answers share_full when five other accounts are allowed; live requests never fill a share", async () => {
    const { shareId } = await sharing();
    const others: TestAccount[] = [];
    for (let i = 0; i < 5; i++) {
      others.push(await account(google, "free"));
    }
    for (const [i, o] of others.entries()) {
      await addMember(shareId, o, testId(), i < 3 ? "allowed" : "requested");
    }
    const { acc, dev } = await guest();
    expect((await joinShare(acc, shareId, dev.deviceId)).status).toBe(202);

    await env.DB.prepare("UPDATE share_members SET state = 'allowed', lapses_at = NULL WHERE share_id = ? AND account_id IN (?, ?)")
      .bind(shareId, others[3]!.accountId, others[4]!.accountId)
      .run();
    const late = await guest();
    const full = await joinShare(late.acc, shareId, late.dev.deviceId);
    expect(full.status).toBe(409);
    expect(await errorCode(full)).toBe("share_full");
    expect(await memberRow(shareId, late.acc.accountId)).toBeNull();
    // One of the five asking again does not count itself.
    const again = await addDevice(others[0]!, false);
    expect((await joinShare(others[0]!, shareId, again.deviceId)).status).toBe(202);
  });

  it("answers rate_limited to an 11th live request on one share, and counts lapsed and own requests out", async () => {
    const { shareId } = await sharing();
    for (let i = 0; i < 10; i++) {
      await addMember(shareId, await account(google, "free"), testId(), "requested");
    }
    const lapsed = await account(google, "free");
    await addMember(shareId, lapsed, testId(), "requested");
    await env.DB.prepare("UPDATE share_members SET lapses_at = ? WHERE share_id = ? AND account_id = ?")
      .bind(Date.now() - 1, shareId, lapsed.accountId)
      .run();
    const late = await guest();
    const res = await joinShare(late.acc, shareId, late.dev.deviceId);
    expect(res.status).toBe(429);
    expect(await errorCode(res)).toBe("rate_limited");
    expect(await memberRow(shareId, late.acc.accountId)).toBeNull();

    const one = await env.DB.prepare("SELECT account_id FROM share_members WHERE share_id = ? AND lapses_at > ? LIMIT 1")
      .bind(shareId, Date.now())
      .first<{ account_id: string }>();
    await env.DB.prepare("UPDATE share_members SET lapses_at = ? WHERE share_id = ? AND account_id = ?")
      .bind(Date.now() - 1, shareId, one!.account_id)
      .run();
    expect((await joinShare(late.acc, shareId, late.dev.deviceId)).status).toBe(202);
  });

  it("refuses a denied account's new request with not_member until the share ends", async () => {
    const { ownerDevice, shareId } = await sharing();
    const req = await guest();
    expect((await joinShare(req.acc, shareId, req.dev.deviceId)).status).toBe(202);
    const denied = await approveShare(ownerDevice, shareId, { accountId: req.acc.accountId, deviceId: req.dev.deviceId, allow: false });
    expect(denied.status).toBe(204);
    const again = await joinShare(req.acc, shareId, req.dev.deviceId);
    expect(again.status).toBe(403);
    expect(await errorCode(again)).toBe("not_member");
    const other = await addDevice(req.acc, false);
    expect((await joinShare(req.acc, shareId, other.deviceId)).status).toBe(403);
    const approveAgain = await approveShare(ownerDevice, shareId, { accountId: req.acc.accountId, deviceId: req.dev.deviceId, allow: true });
    expect(approveAgain.status).toBe(410);
    await runShareExpiry(env, Date.now());
    expect(await memberRow(shareId, req.acc.accountId)).toMatchObject({ state: "requested", lapses_at: null });
    const second = await sharing();
    expect((await joinShare(req.acc, second.shareId, req.dev.deviceId)).status).toBe(202);
  });

  it("keeps the latest request for a sharing device that is away and delivers it after its welcome", async () => {
    const { ownerDevice, shareId } = await sharing();
    const a = await guest();
    const b = await guest();
    expect((await joinShare(a.acc, shareId, a.dev.deviceId)).status).toBe(202);
    expect((await joinShare(b.acc, shareId, b.dev.deviceId)).status).toBe(202);
    const second = await addDevice(a.acc, false);
    expect((await joinShare(a.acc, shareId, second.deviceId)).status).toBe(202);

    const client = await mustOpen(`/v1/signal?room=share:${shareId}`, ownerDevice.token);
    const welcome = await client.nextJson();
    expect(welcome.type).toBe("welcome");
    const got = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < 2; i++) {
      const m = await client.nextOfType("join_request");
      got.set(m.accountId as string, m);
    }
    expect(got.get(a.acc.accountId)?.deviceId).toBe(second.deviceId);
    expect(got.get(b.acc.accountId)?.deviceId).toBe(b.dev.deviceId);
    await expect(client.nextOfType("join_request", 300)).rejects.toThrow("timeout");
    expect(welcome.pending).toBe(0);
  });

  it("does not deliver a lapsed request after the welcome", async () => {
    const { ownerDevice, shareId } = await sharing();
    const a = await guest();
    const room = env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(`share:${shareId}`));
    const text = JSON.stringify({ type: "join_request", shareId, accountId: a.acc.accountId, deviceId: a.dev.deviceId });
    await room.joinRequest({ accountId: a.acc.accountId, deviceId: a.dev.deviceId, ownerDeviceId: ownerDevice.deviceId, lapsesAt: Date.now() + 300, text });
    await new Promise((r) => setTimeout(r, 400));
    const { client } = await join(ownerDevice, `share:${shareId}`);
    await expect(client.nextOfType("join_request", 300)).rejects.toThrow("timeout");
  });
});

describe("share room admission for a requester", () => {
  it("lets a live request in, sends it the sharing device's keys and lets it write only to that device", async () => {
    const { ownerDevice, shareId } = await sharing();
    const room = `share:${shareId}`;
    const { client: ownerSocket } = await join(ownerDevice, room);
    const req = await guest();
    const mem = await guest();
    await addMember(shareId, mem.acc, mem.dev.deviceId, "allowed");
    expect((await joinShare(req.acc, shareId, req.dev.deviceId)).status).toBe(202);
    await ownerSocket.nextOfType("join_request");

    const stranger = await guest();
    const refused = await open(`/v1/signal?room=${room}`, stranger.dev.token);
    expect(isClient(refused) ? 0 : refused.status).toBe(403);

    const { client: requester, welcome } = await join(req.dev, room);
    expect(welcome.members).toEqual([ownerDevice.deviceId]);
    const key = await requester.nextOfType("peer_key");
    expect(key).toEqual({
      type: "peer_key",
      deviceId: ownerDevice.deviceId,
      identityKey: b64url(ownerDevice.device.identityKey),
      binding: { v: 1, deviceId: ownerDevice.deviceId, noiseKey: expect.any(String), notAfter: expect.any(Number), sig: expect.any(String) },
    });
    const { client: member, welcome: memberWelcome } = await join(mem.dev, room);
    expect(memberWelcome.members).toContain(ownerDevice.deviceId);
    expect((await member.nextOfType("peer_key")).deviceId).toBe(ownerDevice.deviceId);
    await ownerSocket.nextOfType("presence");

    // Requester and member write to the sharing device only.
    requester.send(sendText(mem.dev.deviceId, envelopeText(room, req.dev.deviceId, mem.dev.deviceId)));
    expect((await requester.nextOfType("error")).code).toBe("not_member");
    member.send(sendText(req.dev.deviceId, envelopeText(room, mem.dev.deviceId, req.dev.deviceId)));
    expect((await member.nextOfType("error")).code).toBe("not_member");
    requester.send(sendText(ownerDevice.deviceId, envelopeText(room, req.dev.deviceId, ownerDevice.deviceId, "noise")));
    expect((await ownerSocket.nextOfType("deliver")).from).toBe(req.dev.deviceId);
    member.send(sendText(ownerDevice.deviceId, envelopeText(room, mem.dev.deviceId, ownerDevice.deviceId, "noise")));
    expect((await ownerSocket.nextOfType("deliver")).from).toBe(mem.dev.deviceId);
    // The sharing device writes to any socket in the room, also to a live requester.
    ownerSocket.send(sendText(req.dev.deviceId, envelopeText(room, ownerDevice.deviceId, req.dev.deviceId, "noise")));
    expect((await requester.nextOfType("deliver")).from).toBe(ownerDevice.deviceId);
  });

  it("refuses a lapsed request and a removed share", async () => {
    const { shareId } = await sharing();
    const req = await guest();
    expect((await joinShare(req.acc, shareId, req.dev.deviceId)).status).toBe(202);
    await env.DB.prepare("UPDATE share_members SET lapses_at = ? WHERE share_id = ?").bind(Date.now() - 1, shareId).run();
    const lapsed = await open(`/v1/signal?room=share:${shareId}`, req.dev.token);
    expect(isClient(lapsed) ? 0 : lapsed.status).toBe(403);
    const none = await open(`/v1/signal?room=share:${testId()}`, req.dev.token);
    expect(isClient(none) ? 0 : none.status).toBe(404);
  });

  it("keeps a requester's pending envelope for the sharing device and lets a requester's wake name only it", async () => {
    const { ownerDevice, shareId } = await sharing();
    const room = `share:${shareId}`;
    const req = await guest();
    expect((await joinShare(req.acc, shareId, req.dev.deviceId)).status).toBe(202);
    const { client: requester } = await join(req.dev, room);
    await requester.nextOfType("peer_key");
    requester.send(sendText(ownerDevice.deviceId, envelopeText(room, req.dev.deviceId, ownerDevice.deviceId, "noise")));
    // Keeping it first counts the sharer's day of kept envelopes in another object; wait for the write.
    const shareRoom = env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(room));
    await waitFor(async () => (await runInDurableObject(shareRoom, async (_o, state) => (await state.storage.list({ prefix: "pending:" })).size)) === 1);
    const { client: ownerSocket, welcome } = await join(ownerDevice, room);
    expect(welcome.pending).toBe(1);
    ownerSocket.send({ type: "fetch" });
    expect((await ownerSocket.nextOfType("deliver")).from).toBe(req.dev.deviceId);
    const wake = await api("/v1/wake", { method: "POST", headers: auth(req.dev.token), body: JSON.stringify({ to: testId(), room, wakeId: testId() }) });
    expect(wake.status).toBe(403);
  });
});

describe("approve or deny a request (POST /v1/shares/:id/approve)", () => {
  it("allows a request: the member joins as a member and the share turns active", async () => {
    const { ownerDevice, shareId } = await sharing();
    const req = await guest();
    expect((await joinShare(req.acc, shareId, req.dev.deviceId)).status).toBe(202);
    const body = { accountId: req.acc.accountId, deviceId: req.dev.deviceId, allow: true };
    const res = await approveShare(ownerDevice, shareId, body);
    expect(res.status).toBe(204);
    expect(await memberRow(shareId, req.acc.accountId)).toMatchObject({ state: "allowed", lapses_at: null, allowed_at: expect.any(Number) });
    expect(await shareRow(shareId)).toMatchObject({ state: "active" });
    const { client } = await join(req.dev, `share:${shareId}`);
    expect((await client.nextOfType("peer_key")).deviceId).toBe(ownerDevice.deviceId);
    // The request is gone: a second approval finds nothing.
    expect(await errorCode(await approveShare(ownerDevice, shareId, body))).toBe("not_found");
  });

  it("denies a request: the row stays as a denial, the sharing device hears member_removed and the requester's socket closes with 4403", async () => {
    const { owner, ownerDevice, shareId } = await sharing();
    const room = `share:${shareId}`;
    const { client: ownerSocket } = await join(ownerDevice, room);
    const req = await guest();
    expect((await joinShare(req.acc, shareId, req.dev.deviceId)).status).toBe(202);
    const { client: requester } = await join(req.dev, room);
    const res = await approveShare(ownerDevice, shareId, { accountId: req.acc.accountId, deviceId: req.dev.deviceId, allow: false });
    expect(res.status).toBe(204);
    expect(await ownerSocket.nextOfType("member_removed")).toEqual({ type: "member_removed", shareId, accountId: req.acc.accountId });
    await expectClosed(requester, 4403);
    expect(await memberRow(shareId, req.acc.accountId)).toMatchObject({ state: "requested", lapses_at: null });
    const again = await open(`/v1/signal?room=${room}`, req.dev.token);
    expect(isClient(again) ? 0 : again.status).toBe(403);
  });

  it("never lets two Allows at once take a share past five people", async () => {
    const { ownerDevice, shareId } = await sharing();
    for (let i = 0; i < 4; i++) {
      await addMember(shareId, await account(google, "free"), testId(), "allowed");
    }
    const one = await guest();
    const two = await guest();
    expect((await joinShare(one.acc, shareId, one.dev.deviceId)).status).toBe(202);
    expect((await joinShare(two.acc, shareId, two.dev.deviceId)).status).toBe(202);
    const answers = await Promise.all(
      [one, two].map((r) => approveShare(ownerDevice, shareId, { accountId: r.acc.accountId, deviceId: r.dev.deviceId, allow: true })),
    );
    expect(answers.map((r) => r.status).sort()).toEqual([204, 409]);
    const full = answers.find((r) => r.status === 409)!;
    expect(await errorCode(full)).toBe("share_full");
    const allowed = await env.DB.prepare("SELECT COUNT(*) AS n FROM share_members WHERE share_id = ? AND state = 'allowed'")
      .bind(shareId)
      .first<{ n: number }>();
    expect(allowed?.n).toBe(5);
  });

  it("refuses unknown and lapsed requests, other devices and a bad body", async () => {
    const { ownerDevice, shareId } = await sharing();
    const req = await guest();
    const body = { accountId: req.acc.accountId, deviceId: req.dev.deviceId, allow: true };
    const none = await approveShare(ownerDevice, shareId, body);
    expect(none.status).toBe(404);
    expect(await errorCode(none)).toBe("not_found");
    expect((await joinShare(req.acc, shareId, req.dev.deviceId)).status).toBe(202);
    expect(await errorCode(await approveShare(req.dev, shareId, body))).toBe("not_member");
    expect((await approveShare(ownerDevice, shareId, { ...body, allow: "yes" })).status).toBe(400);
    expect((await approveShare(ownerDevice, shareId, { accountId: "x", deviceId: req.dev.deviceId, allow: true })).status).toBe(400);
    await env.DB.prepare("UPDATE share_members SET lapses_at = ? WHERE share_id = ?").bind(Date.now() - 1, shareId).run();
    const lapsed = await approveShare(ownerDevice, shareId, body);
    expect(lapsed.status).toBe(410);
    expect(await errorCode(lapsed)).toBe("expired");
    expect(await errorCode(await approveShare(ownerDevice, testId(), body))).toBe("not_found");
  });
});

describe("extend a share (POST /v1/shares/:id/extend)", () => {
  function extend(d: TestLinkDevice, shareId: string, expiresAt: unknown): Promise<Response> {
    return api(`/v1/shares/${shareId}/extend`, { method: "POST", headers: auth(d.token), body: JSON.stringify({ expiresAt }) });
  }

  it("extends once by the original length", async () => {
    const { ownerDevice, shareId } = await sharing("view", 8 * HOUR);
    const row = (await shareRow(shareId)) as { expires_at: number; created_at: number };
    const next = row.expires_at + (row.expires_at - row.created_at);
    expect(await errorCode(await extend(ownerDevice, shareId, next + 5 * 60_000))).toBe("bad_request");
    expect(await errorCode(await extend(ownerDevice, shareId, row.expires_at + HOUR))).toBe("bad_request");
    const res = await extend(ownerDevice, shareId, next + 30_000);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ expiresAt: next + 30_000 });
    expect(await shareRow(shareId)).toMatchObject({ expires_at: next + 30_000, extended: 1 });
    const second = await extend(ownerDevice, shareId, next + 30_000 + (next + 30_000 - row.created_at));
    expect(second.status).toBe(409);
    expect(await errorCode(second)).toBe("conflict");
  });

  it("never goes past 7 days from creation, and only for the sharing device", async () => {
    const { ownerDevice, shareId } = await sharing("view", 7 * 24 * HOUR);
    const row = (await shareRow(shareId)) as { expires_at: number; created_at: number };
    expect(await errorCode(await extend(ownerDevice, shareId, row.expires_at + (row.expires_at - row.created_at)))).toBe("bad_request");
    const day = await createShare(ownerDevice, "view", 24 * HOUR);
    const dayRow = (await shareRow(day)) as { expires_at: number };
    const stranger = await guest();
    expect(await errorCode(await extend(stranger.dev, day, dayRow.expires_at + 24 * HOUR))).toBe("not_member");
    expect((await extend(ownerDevice, day, dayRow.expires_at + 24 * HOUR)).status).toBe(200);
    expect(await errorCode(await extend(ownerDevice, testId(), 1))).toBe("not_found");
  });

  it("lets a room sender continue past the old expiry once the share was extended", async () => {
    const { ownerDevice, shareId } = await sharing();
    const room = `share:${shareId}`;
    const mem = await guest();
    await addMember(shareId, mem.acc, mem.dev.deviceId, "allowed");
    // As in the 4410 test below: the joins land before the old end, then the test waits past it.
    const soon = Date.now() + 4_000;
    await env.DB.prepare("UPDATE shares SET expires_at = ?, created_at = ? WHERE share_id = ?").bind(soon, soon - 15 * 60_000, shareId).run();
    const { client: ownerSocket } = await join(ownerDevice, room);
    const { client: member } = await join(mem.dev, room);
    await ownerSocket.nextOfType("presence");
    await new Promise((r) => setTimeout(r, Math.max(0, soon - Date.now()) + 100));
    await env.DB.prepare("UPDATE shares SET expires_at = ? WHERE share_id = ?").bind(Date.now() + HOUR, shareId).run();
    member.send(sendText(ownerDevice.deviceId, envelopeText(room, mem.dev.deviceId, ownerDevice.deviceId, "noise")));
    expect((await ownerSocket.nextOfType("deliver")).from).toBe(mem.dev.deviceId);
  });
});

describe("revoke a share or a member (POST /v1/shares/:id/revoke)", () => {
  it("ends the whole share: share_ended to every socket, sockets closed with 4410, record gone, later joins 404", async () => {
    const { owner, ownerDevice, shareId } = await sharing();
    const room = `share:${shareId}`;
    const mem = await guest();
    const req = await guest();
    await addMember(shareId, mem.acc, mem.dev.deviceId, "allowed");
    expect((await joinShare(req.acc, shareId, req.dev.deviceId)).status).toBe(202);
    const sockets = [(await join(ownerDevice, room)).client, (await join(mem.dev, room)).client, (await join(req.dev, room)).client];
    const res = await revokeShare(ownerDevice.token, shareId);
    expect(res.status).toBe(204);
    for (const s of sockets) {
      expect(await s.nextOfType("share_ended")).toEqual({ type: "share_ended", shareId, accountId: owner.accountId });
      await expectClosed(s, 4410);
    }
    expect(await shareRow(shareId)).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM share_members WHERE share_id = ?").bind(shareId).first("n")).toBe(0);
    const after = await open(`/v1/signal?room=${room}`, mem.dev.token);
    expect(isClient(after) ? 0 : after.status).toBe(404);
    expect(await errorCode(await revokeShare(ownerDevice.token, shareId))).toBe("not_found");
  });

  it("lets the owner account's session end it too, and refuses anyone else", async () => {
    const { owner, ownerDevice, shareId } = await sharing();
    const mem = await guest();
    await addMember(shareId, mem.acc, mem.dev.deviceId, "allowed");
    expect(await errorCode(await revokeShare(mem.acc.session, shareId))).toBe("not_member");
    expect(await errorCode(await revokeShare(mem.dev.token, shareId))).toBe("not_member");
    const sibling = await addDevice(owner);
    expect(await errorCode(await revokeShare(sibling.token, shareId))).toBe("not_member");
    expect((await revokeShare(owner.session, shareId)).status).toBe(204);
    expect(await shareRow(shareId)).toBeNull();
  });

  it("removes one member: member_removed to everyone, its sockets closed with 4403, and no new request for that share", async () => {
    const { ownerDevice, shareId } = await sharing();
    const room = `share:${shareId}`;
    const a = await guest();
    const b = await guest();
    await addMember(shareId, a.acc, a.dev.deviceId, "allowed");
    await addMember(shareId, b.acc, b.dev.deviceId, "allowed");
    const { client: ownerSocket } = await join(ownerDevice, room);
    const { client: ca } = await join(a.dev, room);
    const { client: cb } = await join(b.dev, room);
    const res = await revokeShare(ownerDevice.token, shareId, { accountId: a.acc.accountId });
    expect(res.status).toBe(204);
    const expected = { type: "member_removed", shareId, accountId: a.acc.accountId };
    expect(await ownerSocket.nextOfType("member_removed")).toEqual(expected);
    expect(await cb.nextOfType("member_removed")).toEqual(expected);
    await expectClosed(ca, 4403);
    // The row stays as a denial until the share ends, so the removed person cannot ask to join it again.
    expect(await memberRow(shareId, a.acc.accountId)).toMatchObject({ state: "requested", lapses_at: null, allowed_at: null });
    expect(await errorCode(await joinShare(a.acc, shareId, a.dev.deviceId))).toBe("not_member");
    expect(await memberRow(shareId, b.acc.accountId)).not.toBeNull();
    expect(await shareRow(shareId)).not.toBeNull();
    expect(await errorCode(await revokeShare(ownerDevice.token, shareId, { accountId: a.acc.accountId }))).toBe("not_found");
    expect((await revokeShare(ownerDevice.token, shareId, { accountId: "x" })).status).toBe(400);
    const gone = await open(`/v1/signal?room=${room}`, a.dev.token);
    expect(isClient(gone) ? 0 : gone.status).toBe(403);
  });

  it("closes a sender with 4410 once the share has expired", async () => {
    const { ownerDevice, shareId } = await sharing();
    const room = `share:${shareId}`;
    const mem = await guest();
    await addMember(shareId, mem.acc, mem.dev.deviceId, "allowed");
    // Both joins must land before the share ends; a loaded machine can take seconds for them, so the end is 4 s away
    // and the test waits for that moment instead of a fixed pause.
    const expiresAt = Date.now() + 4_000;
    await env.DB.prepare("UPDATE shares SET expires_at = ? WHERE share_id = ?").bind(expiresAt, shareId).run();
    const { client: ownerSocket } = await join(ownerDevice, room);
    const { client: member } = await join(mem.dev, room);
    await ownerSocket.nextOfType("presence");
    await new Promise((r) => setTimeout(r, Math.max(0, expiresAt - Date.now()) + 100));
    member.send(sendText(ownerDevice.deviceId, envelopeText(room, mem.dev.deviceId, ownerDevice.deviceId, "noise")));
    expect((await member.nextOfType("error")).code).toBe("expired");
    await expectClosed(member, 4410);
    await expect(ownerSocket.nextOfType("deliver", 300)).rejects.toThrow("timeout");
    const late = await open(`/v1/signal?room=${room}`, mem.dev.token);
    expect(isClient(late) ? 0 : late.status).toBe(410);
  });
});

describe("relay tickets in a share room", () => {
  interface Ticket {
    ticket: string;
  }
  function ticketFor(d: TestLinkDevice, peer: string, shareId: string): Promise<Response> {
    return api("/v1/relay", { method: "POST", headers: auth(d.token), body: JSON.stringify({ peer, room: `share:${shareId}` }) });
  }

  it("lets a Free member ask for a ticket to the sharing device, paid by the Pro owner; a requester may not", async () => {
    const { owner, ownerDevice, shareId } = await sharing();
    const mem = await guest();
    const req = await guest();
    await addMember(shareId, mem.acc, mem.dev.deviceId, "allowed");
    await addMember(shareId, req.acc, req.dev.deviceId, "requested");
    expect(await errorCode(await ticketFor(req.dev, ownerDevice.deviceId, shareId))).toBe("not_member");
    for (const d of [mem.dev]) {
      const res = await ticketFor(d, ownerDevice.deviceId, shareId);
      expect(res.status).toBe(201);
      const t = (await res.json()) as Ticket;
      const co = await mustOpen(`/v1/relay/${t.ticket}`, ownerDevice.token);
      const cm = await mustOpen(`/v1/relay/${t.ticket}`, d.token);
      cm.ws.send(new Uint8Array(10));
      expect(((await co.next()) as ArrayBuffer).byteLength).toBe(10);
      co.ws.close(1000, "done");
      await cm.closed;
    }
    // The owner may ask for a ticket to a requester too; a member may not name another member.
    expect((await ticketFor(ownerDevice, req.dev.deviceId, shareId)).status).toBe(201);
    expect(await errorCode(await ticketFor(mem.dev, req.dev.deviceId, shareId))).toBe("not_member");
    expect(await errorCode(await ticketFor(mem.dev, testId(), shareId))).toBe("not_member");
    const stranger = await guest();
    expect(await errorCode(await ticketFor(stranger.dev, ownerDevice.deviceId, shareId))).toBe("not_member");
  });

  it("refuses the ticket when the sharing account is not Pro any more", async () => {
    const { owner, ownerDevice, shareId } = await sharing();
    const mem = await guest();
    await addMember(shareId, mem.acc, mem.dev.deviceId, "allowed");
    await env.DB.prepare("UPDATE purchases SET play_state = 'expired' WHERE account_id = ?").bind(owner.accountId).run();
    const res = await ticketFor(mem.dev, ownerDevice.deviceId, shareId);
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("plan_required");
    expect(await errorCode(await ticketFor(ownerDevice, mem.dev.deviceId, shareId))).toBe("plan_required");
  });
});

describe("share expiry in the Cron", () => {
  it("deletes expired shares with their members, lapsed requests, and ends the room", async () => {
    const { ownerDevice, shareId } = await sharing();
    const live = await createShare(ownerDevice);
    const mem = await guest();
    const lapsedReq = await guest();
    const liveReq = await guest();
    await addMember(shareId, mem.acc, mem.dev.deviceId, "allowed");
    await addMember(live, lapsedReq.acc, lapsedReq.dev.deviceId, "requested");
    await addMember(live, liveReq.acc, liveReq.dev.deviceId, "allowed");
    await addMember(live, mem.acc, mem.dev.deviceId, "requested");
    await env.DB.prepare("UPDATE share_members SET lapses_at = ? WHERE share_id = ? AND account_id = ?")
      .bind(Date.now() - 1, live, lapsedReq.acc.accountId)
      .run();
    const { client } = await join(mem.dev, `share:${shareId}`);
    await env.DB.prepare("UPDATE shares SET expires_at = ? WHERE share_id = ?").bind(Date.now() - 1, shareId).run();

    await runShareExpiry(env);
    expect(await shareRow(shareId)).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM share_members WHERE share_id = ?").bind(shareId).first("n")).toBe(0);
    expect(await shareRow(live)).not.toBeNull();
    expect(await memberRow(live, lapsedReq.acc.accountId)).toBeNull();
    expect(await memberRow(live, liveReq.acc.accountId)).not.toBeNull();
    expect(await memberRow(live, mem.acc.accountId)).not.toBeNull();
    expect((await client.nextOfType("share_ended")).shareId).toBe(shareId);
    await expectClosed(client, 4410);
    await waitFor(async () => (await shareRow(shareId)) === null);
  });
});
