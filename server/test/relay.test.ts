import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { utcDay } from "../src/day";
import {
  RELAY_HANDSHAKE_BYTES,
  RELAY_HANDSHAKE_FRAMES,
  RELAY_HANDSHAKE_MAX_OPEN_PER_SHARE,
  RELAY_MAX_OPEN_PER_PAYER,
  RELAY_REPORT_FRAMES,
  RELAY_SESSION_MAX_FRAMES,
} from "../src/link/limits";
import type { RelaySession, Ticket } from "../src/link/relay-session";
import { reportRows } from "../src/link/rows";
import { testId } from "./accounts";
import { api, captureLogs, ID_PATTERN } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { flushBudget } from "./limiter";
import {
  flushedUsage,
  CANARY,
  type Client,
  type TestAccount,
  type TestLinkDevice,
  account,
  accountRoom,
  addDevice,
  addMember,
  createShare,
  errorCode,
  everyRow,
  isClient,
  mustOpen,
  open,
  usage,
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

interface TicketAnswer {
  ticket: string;
  url: string;
  expiresAt: number;
  todayLeft: { seconds: number; bytes: number };
}

function requestTicket(d: TestLinkDevice, peer: string, room = "account"): Promise<Response> {
  return api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${d.token}` }, body: JSON.stringify({ peer, room }) });
}

async function ticket(d: TestLinkDevice, peer: string, room = "account"): Promise<TicketAnswer> {
  const res = await requestTicket(d, peer, room);
  if (res.status !== 201) {
    throw new Error(`ticket failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as TicketAnswer;
}

function relayStub(t: string): DurableObjectStub<RelaySession> {
  return env.RELAY_SESSION.get(env.RELAY_SESSION.idFromName(t));
}

function frame(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = (seed + i * 7) & 0xff;
  }
  return out;
}

async function pair(acc?: TestAccount): Promise<{ acc: TestAccount; a: TestLinkDevice; b: TestLinkDevice }> {
  const owner = acc ?? (await account(google));
  return { acc: owner, a: await addDevice(owner), b: await addDevice(owner) };
}

async function connected(a: TestLinkDevice, b: TestLinkDevice): Promise<{ t: TicketAnswer; ca: Client; cb: Client }> {
  const t = await ticket(a, b.deviceId);
  const ca = await mustOpen(`/v1/relay/${t.ticket}`, a.token);
  const cb = await mustOpen(`/v1/relay/${t.ticket}`, b.token);
  return { t, ca, cb };
}

/** Rewrites both sockets' attachments inside the object. */
async function patch(t: string, change: (a: { side: Record<string, number | string>; session: Record<string, unknown> }) => void): Promise<void> {
  await runInDurableObject(relayStub(t), (_o, state) => {
    for (const ws of state.getWebSockets()) {
      const a = ws.deserializeAttachment() as { side: Record<string, number | string>; session: Record<string, unknown> };
      change(a);
      ws.serializeAttachment(a);
    }
  });
}

describe("relay tickets (POST /v1/relay)", () => {
  it("are Pro only, between listed devices of the account, with the day's allowance left", async () => {
    const { acc, a, b } = await pair();
    const guest = await addDevice(acc, false);
    const free = await pair(await account(google, "free"));
    const stranger = await addDevice(await account(google));
    expect(await errorCode(await requestTicket(free.a, free.b.deviceId))).toBe("plan_required");
    expect(await errorCode(await requestTicket(a, stranger.deviceId))).toBe("not_member");
    expect(await errorCode(await requestTicket(a, guest.deviceId))).toBe("not_member");
    expect(await errorCode(await requestTicket(guest, a.deviceId))).toBe("not_member");
    for (const body of [{ peer: a.deviceId, room: "account" }, { peer: b.deviceId, room: "pair:00" }, { peer: "x", room: "account" }, {}]) {
      const res = await api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify(body) });
      expect(res.status).toBe(400);
    }
    const before = await flushedUsage("relay_tickets");
    const now = Date.now();
    const t = await ticket(a, b.deviceId);
    expect(t.ticket).toMatch(ID_PATTERN);
    expect(t.url).toBe(`wss://api.test/v1/relay/${t.ticket}`);
    expect(t.expiresAt).toBeGreaterThanOrEqual(now + 60_000);
    expect(t.expiresAt).toBeLessThan(now + 65_000);
    expect(t.todayLeft).toEqual({ seconds: 3600, bytes: 1_000_000_000 });
    expect(await flushedUsage("relay_tickets")).toBe(before + 1);

    const trial = await pair(await account(google, "trial"));
    expect((await ticket(trial.a, trial.b.deviceId)).todayLeft).toEqual({ seconds: 1800, bytes: 500_000_000 });
  });

  it("answer relay_cap once the account used the day's minutes or bytes", async () => {
    const { acc, a, b } = await pair();
    await accountRoom(acc.accountId).addRelay(utcDay(Date.now()), 3600, 0);
    const res = await requestTicket(a, b.deviceId);
    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: { code: string; retryAfterMs: number } };
    expect(body.error.code).toBe("relay_cap");
    expect(body.error.retryAfterMs).toBeGreaterThan(0);
    expect(body.error.retryAfterMs).toBeLessThanOrEqual(86_400_000);
    expect(res.headers.get("Retry-After")).not.toBeNull();

    const bytes = await pair();
    await accountRoom(bytes.acc.accountId).addRelay(utcDay(Date.now()), 0, 1_000_000_000);
    expect(await errorCode(await requestTicket(bytes.a, bytes.b.deviceId))).toBe("relay_cap");
  });

  it("let a share's Free member create the ticket or be the peer, charged to the sharing account", async () => {
    const owner = await account(google);
    const ownerDevice = await addDevice(owner);
    const guestAcc = await account(google, "free");
    const member = await addDevice(guestAcc);
    const shareId = testId();
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO shares (share_id, owner_account_id, owner_device_id, role, state, created_at, expires_at, extended) VALUES (?, ?, ?, 'terminal', 'active', ?, ?, 0)",
      ).bind(shareId, owner.accountId, ownerDevice.deviceId, now, now + 3_600_000),
      env.DB.prepare(
        "INSERT INTO share_members (share_id, account_id, device_id, state, requested_at, allowed_at) VALUES (?, ?, ?, 'allowed', ?, ?)",
      ).bind(shareId, guestAcc.accountId, member.deviceId, now, now),
    ]);
    const t = await ticket(member, ownerDevice.deviceId, `share:${shareId}`);
    const co = await mustOpen(`/v1/relay/${t.ticket}`, ownerDevice.token);
    const cm = await mustOpen(`/v1/relay/${t.ticket}`, member.token);
    cm.ws.send(frame(100, 1));
    expect(new Uint8Array((await co.next()) as ArrayBuffer)).toEqual(frame(100, 1));
    co.ws.close(1000, "done");
    await cm.closed;
    expect((await accountRoom(owner.accountId).relayUsage(utcDay(Date.now()))).bytes).toBe(100);
    expect((await accountRoom(guestAcc.accountId).relayUsage(utcDay(Date.now()))).bytes).toBe(0);
  });
});

describe("RelaySession (GET /v1/relay/:ticket)", () => {
  it("forwards binary frames byte for byte and in order, stores nothing and logs counts only", async () => {
    const { acc, a, b } = await pair();
    const stranger = await addDevice(acc);
    const t = await ticket(a, b.deviceId);
    const canary = new TextEncoder().encode(`${CANARY}-relay-frame`);
    let ca: Client | undefined;
    let cb: Client | undefined;
    const bytesBefore = await flushedUsage("relay_bytes");
    const lines = await captureLogs(async () => {
      ca = await mustOpen(`/v1/relay/${t.ticket}`, a.token);
      const intruder = await open(`/v1/relay/${t.ticket}`, stranger.token);
      expect(isClient(intruder) ? "" : await errorCode(intruder)).toBe("not_member");
      cb = await mustOpen(`/v1/relay/${t.ticket}`, b.token);
      const twice = await open(`/v1/relay/${t.ticket}`, b.token);
      expect(isClient(twice) ? "" : await errorCode(twice)).toBe("not_member");
      const sent = [canary, frame(1, 2), frame(16_384, 3), frame(65_535, 4)];
      for (const f of sent) {
        ca.ws.send(f);
      }
      for (const f of sent) {
        expect(new Uint8Array((await cb.next()) as ArrayBuffer)).toEqual(f);
      }
      cb.ws.send(frame(500, 9));
      expect(new Uint8Array((await ca.next()) as ArrayBuffer)).toEqual(frame(500, 9));
      ca.ws.send("ping");
      expect(await ca.next()).toBe("pong");
      expect((await runInDurableObject(relayStub(t.ticket), (_o, state) => state.storage.list())).size).toBe(0);
      ca.ws.close(1000, "done");
      expect((await cb.closed).reason).toBe("peer_closed");
      await waitFor(async () => (await flushedUsage("relay_bytes")) > bytesBefore);
    });
    const total = canary.length + 1 + 16_384 + 65_535 + 500;
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>)).toEqual([
      { event: "relay_closed", reason: "peer_closed", seconds: expect.any(Number), bytes: total, frames: 5 },
    ]);
    expect(lines.join("\n")).not.toContain(CANARY);
    expect((await runInDurableObject(relayStub(t.ticket), (_o, state) => state.storage.list())).size).toBe(0);
    expect(await everyRow()).not.toContain(CANARY);
    expect(await flushedUsage("relay_bytes")).toBe(bytesBefore + total);
    expect(await flushedUsage("relay_seconds")).toBeGreaterThanOrEqual(1);
    expect((await accountRoom(acc.accountId).relayUsage(utcDay(Date.now()))).bytes).toBe(total);
    const after = await open(`/v1/relay/${t.ticket}`, a.token);
    expect(isClient(after) ? "" : await errorCode(after)).toBe("not_found");
  });

  it("closes on a text frame or a frame over 65,535 bytes", async () => {
    const { a, b } = await pair();
    const one = await connected(a, b);
    one.ca.ws.send("hello");
    expect((await one.cb.closed).code).toBe(1003);
    const two = await connected(a, b);
    two.cb.ws.send(new Uint8Array(65_536));
    expect((await two.ca.closed).code).toBe(1009);
  });

  it("stops at the account's remaining bytes and time with 4429 relay_cap, and forwards nothing past it", async () => {
    const { acc, a, b } = await pair();
    await accountRoom(acc.accountId).addRelay(utcDay(Date.now()), 0, 1_000_000_000 - 1000);
    const bytes = await connected(a, b);
    expect(bytes.t.todayLeft.bytes).toBe(1000);
    bytes.ca.ws.send(frame(600, 1));
    expect(new Uint8Array((await bytes.cb.next()) as ArrayBuffer)).toEqual(frame(600, 1));
    bytes.ca.ws.send(frame(600, 2));
    expect(await bytes.cb.closed).toEqual({ code: 4429, reason: "relay_cap" });
    expect(await errorCode(await requestTicket(a, b.deviceId))).toBe("relay_cap");

    const time = await pair();
    await accountRoom(time.acc.accountId).addRelay(utcDay(Date.now()), 3599, 0);
    const timed = await connected(time.a, time.b);
    expect(timed.t.todayLeft.seconds).toBe(1);
    expect(await timed.cb.closed).toEqual({ code: 4429, reason: "relay_cap" });
    expect((await accountRoom(time.acc.accountId).relayUsage(utcDay(Date.now()))).seconds).toBeGreaterThanOrEqual(3600);
  });

  it("caps a session's frames and closes after 2 minutes idle", async () => {
    const { a, b } = await pair();
    const capped = await connected(a, b);
    await patch(capped.t.ticket, (x) => {
      x.side.frames = RELAY_SESSION_MAX_FRAMES / 2;
    });
    capped.ca.ws.send(frame(4, 1));
    expect(await capped.cb.closed).toEqual({ code: 4429, reason: "relay_cap" });

    // Those 100,000 frames also spent the account's frames of the day, so the idle case uses another.
    const other = await pair();
    const idle = await connected(other.a, other.b);
    await patch(idle.t.ticket, (x) => {
      x.side.lastFrameAt = Date.now() - 121_000;
      x.session.openedAt = Date.now() - 121_000;
    });
    expect(await runDurableObjectAlarm(relayStub(idle.t.ticket))).toBe(true);
    expect(await idle.ca.closed).toEqual({ code: 1000, reason: "idle" });
  });

  it("closes within a tick when a device is removed, and refuses a late peer", async () => {
    const { a, b } = await pair();
    const live = await connected(a, b);
    live.ca.ws.send(frame(8, 1));
    await live.cb.next();
    expect(await runDurableObjectAlarm(relayStub(live.t.ticket))).toBe(true);
    live.ca.ws.send(frame(8, 2));
    await live.cb.next();
    await env.DB.prepare("UPDATE devices SET status = 'removed', removed_at = ? WHERE device_id = ?").bind(Date.now(), b.deviceId).run();
    expect(await runDurableObjectAlarm(relayStub(live.t.ticket))).toBe(true);
    expect(await live.ca.closed).toEqual({ code: 4403, reason: "device_removed" });

    const other = await pair();
    const t = await ticket(other.a, other.b.deviceId);
    await mustOpen(`/v1/relay/${t.ticket}`, other.a.token);
    await patch(t.ticket, (x) => {
      (x.session.ticket as Ticket).expiresAt = Date.now() - 1;
    });
    const late = await open(`/v1/relay/${t.ticket}`, other.b.token);
    expect(isClient(late) ? "" : await errorCode(late)).toBe("expired");
    const unknown = await open(`/v1/relay/${testId()}`, other.a.token);
    expect(isClient(unknown) ? "" : await errorCode(unknown)).toBe("not_found");
  });

  it("bills nothing for a session only one side joined, and counts time from the second join", async () => {
    const lone = await pair();
    const t = await ticket(lone.a, lone.b.deviceId);
    const ca = await mustOpen(`/v1/relay/${t.ticket}`, lone.a.token);
    ca.ws.send(frame(500, 1));
    await patch(t.ticket, (x) => {
      x.side.lastFrameAt = Date.now() - 55_000;
      x.session.openedAt = Date.now() - 55_000;
      x.session.reportedAt = Date.now() - 55_000;
      (x.session.ticket as Ticket).expiresAt = Date.now() - 1;
    });
    expect(await runDurableObjectAlarm(relayStub(t.ticket))).toBe(true);
    expect(await ca.closed).toEqual({ code: 1000, reason: "peer_missing" });
    const day = await accountRoom(lone.acc.accountId).relayUsage(utcDay(Date.now()));
    expect(day).toMatchObject({ seconds: 0, bytes: 0 });

    const late = await pair();
    const t2 = await ticket(late.a, late.b.deviceId);
    const first = await mustOpen(`/v1/relay/${t2.ticket}`, late.a.token);
    await patch(t2.ticket, (x) => {
      x.side.lastFrameAt = Date.now() - 50_000;
      x.session.openedAt = Date.now() - 50_000;
      x.session.reportedAt = Date.now() - 50_000;
    });
    const second = await mustOpen(`/v1/relay/${t2.ticket}`, late.b.token);
    first.ws.send(frame(10, 1));
    await second.next();
    second.ws.close(1000, "done");
    await first.closed;
    await waitFor(async () => (await accountRoom(late.acc.accountId).relayUsage(utcDay(Date.now()))).bytes > 0);
    const used = await accountRoom(late.acc.accountId).relayUsage(utcDay(Date.now()));
    expect(used.bytes).toBe(10);
    expect(used.seconds).toBeLessThan(10);
  });

  it("keeps forwarding and counting across hibernation", async () => {
    const { acc, a, b } = await pair();
    const { t, ca, cb } = await connected(a, b);
    ca.ws.send(frame(1000, 1));
    await cb.next();
    await evictDurableObject(relayStub(t.ticket));
    ca.ws.send(frame(2000, 2));
    expect(new Uint8Array((await cb.next()) as ArrayBuffer)).toEqual(frame(2000, 2));
    cb.ws.send(frame(3000, 3));
    expect(new Uint8Array((await ca.next()) as ArrayBuffer)).toEqual(frame(3000, 3));
    cb.ws.close(1000, "done");
    await ca.closed;
    await waitFor(async () => (await accountRoom(acc.accountId).relayUsage(utcDay(Date.now()))).bytes > 0);
    expect((await accountRoom(acc.accountId).relayUsage(utcDay(Date.now()))).bytes).toBe(6000);
  });
});

/** A live share of `owner`'s device with one requester (`requested`, lapsing in 2 minutes) from a Free account. */
async function requested(): Promise<{ owner: TestAccount; ownerDevice: TestLinkDevice; guest: TestAccount; requester: TestLinkDevice; shareId: string }> {
  const owner = await account(google);
  const ownerDevice = await addDevice(owner);
  const guest = await account(google, "free");
  const requester = await addDevice(guest);
  const shareId = testId();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO shares (share_id, owner_account_id, owner_device_id, role, state, created_at, expires_at, extended) VALUES (?, ?, ?, 'terminal', 'active', ?, ?, 0)",
    ).bind(shareId, owner.accountId, ownerDevice.deviceId, now, now + 3_600_000),
    env.DB.prepare(
      "INSERT INTO share_members (share_id, account_id, device_id, state, requested_at, lapses_at) VALUES (?, ?, ?, 'requested', ?, ?)",
    ).bind(shareId, guest.accountId, requester.deviceId, now, now + 120_000),
  ]);
  return { owner, ownerDevice, guest, requester, shareId };
}

describe("A relay to a requester not yet approved", () => {
  it("closes 2 minutes after the second join and never bills the sharing account", async () => {
    const { owner, ownerDevice, guest, requester, shareId } = await requested();
    const t = await ticket(ownerDevice, requester.deviceId, `share:${shareId}`);
    const co = await mustOpen(`/v1/relay/${t.ticket}`, ownerDevice.token);
    const cr = await mustOpen(`/v1/relay/${t.ticket}`, requester.token);
    cr.ws.send(frame(300, 1));
    expect(new Uint8Array((await co.next()) as ArrayBuffer)).toEqual(frame(300, 1));
    await runInDurableObject(relayStub(t.ticket), (_o, state) => {
      for (const ws of state.getWebSockets()) {
        const a = ws.deserializeAttachment() as { session: { handshake: boolean; deadline: number; openedAt: number } };
        expect(a.session.handshake).toBe(true);
        expect(a.session.deadline - a.session.openedAt).toBeLessThanOrEqual(120_000);
      }
    });
    // A tick inside the handshake time reports nothing to the sharing account and keeps the relay open.
    expect(await runDurableObjectAlarm(relayStub(t.ticket))).toBe(true);
    cr.ws.send(frame(200, 2));
    await co.next();
    await patch(t.ticket, (x) => {
      x.session.deadline = Date.now() - 1;
      x.side.lastFrameAt = Date.now();
    });
    expect(await runDurableObjectAlarm(relayStub(t.ticket))).toBe(true);
    expect(await cr.closed).toEqual({ code: 4429, reason: "handshake_cap" });
    for (const acc of [owner, guest]) {
      expect(await accountRoom(acc.accountId).relayUsage(utcDay(Date.now()))).toMatchObject({ seconds: 0, bytes: 0 });
    }
  });

  it("closes on the first frame past the handshake time", async () => {
    const { owner, ownerDevice, requester, shareId } = await requested();
    const t = await ticket(ownerDevice, requester.deviceId, `share:${shareId}`);
    const co = await mustOpen(`/v1/relay/${t.ticket}`, ownerDevice.token);
    const cr = await mustOpen(`/v1/relay/${t.ticket}`, requester.token);
    await patch(t.ticket, (x) => {
      x.session.deadline = Date.now() - 1;
    });
    cr.ws.send(frame(50, 1));
    expect(await co.closed).toEqual({ code: 4429, reason: "handshake_cap" });
    expect(await accountRoom(owner.accountId).relayUsage(utcDay(Date.now()))).toMatchObject({ seconds: 0, bytes: 0 });
  });

  it("goes on as an ordinary relay, billed from then on, once the request is approved", async () => {
    const { owner, ownerDevice, guest, requester, shareId } = await requested();
    const t = await ticket(ownerDevice, requester.deviceId, `share:${shareId}`);
    const co = await mustOpen(`/v1/relay/${t.ticket}`, ownerDevice.token);
    const cr = await mustOpen(`/v1/relay/${t.ticket}`, requester.token);
    cr.ws.send(frame(400, 1));
    await co.next();
    await env.DB.prepare("UPDATE share_members SET state = 'allowed', allowed_at = ?, lapses_at = NULL WHERE share_id = ? AND account_id = ?")
      .bind(Date.now(), shareId, guest.accountId)
      .run();
    await patch(t.ticket, (x) => {
      x.session.deadline = Date.now() - 1;
      x.side.lastFrameAt = Date.now();
    });
    expect(await runDurableObjectAlarm(relayStub(t.ticket))).toBe(true);
    cr.ws.send(frame(70, 2));
    expect(new Uint8Array((await co.next()) as ArrayBuffer)).toEqual(frame(70, 2));
    co.ws.close(1000, "done");
    await cr.closed;
    await waitFor(async () => (await accountRoom(owner.accountId).relayUsage(utcDay(Date.now()))).bytes > 0);
    expect((await accountRoom(owner.accountId).relayUsage(utcDay(Date.now()))).bytes).toBe(70);
  });

  it("is an ordinary relay for an approved member", async () => {
    const { ownerDevice, guest, requester, shareId } = await requested();
    await env.DB.prepare("UPDATE share_members SET state = 'allowed', allowed_at = ?, lapses_at = NULL WHERE share_id = ? AND account_id = ?")
      .bind(Date.now(), shareId, guest.accountId)
      .run();
    const t = await ticket(ownerDevice, requester.deviceId, `share:${shareId}`);
    await mustOpen(`/v1/relay/${t.ticket}`, ownerDevice.token);
    await mustOpen(`/v1/relay/${t.ticket}`, requester.token);
    await runInDurableObject(relayStub(t.ticket), (_o, state) => {
      for (const ws of state.getWebSockets()) {
        expect((ws.deserializeAttachment() as { session: { handshake: boolean } }).session.handshake).toBe(false);
      }
    });
  });
});

describe("A handshake relay carries at most 64 KiB each way", () => {
  it(`closes handshake_cap when the requester sends more than ${RELAY_HANDSHAKE_BYTES} bytes before Approve`, async () => {
    const { owner, ownerDevice, requester, shareId } = await requested();
    const t = await ticket(ownerDevice, requester.deviceId, `share:${shareId}`);
    const co = await mustOpen(`/v1/relay/${t.ticket}`, ownerDevice.token);
    const cr = await mustOpen(`/v1/relay/${t.ticket}`, requester.token);
    cr.ws.send(frame(60_000, 1));
    expect(new Uint8Array((await co.next()) as ArrayBuffer)).toEqual(frame(60_000, 1));
    cr.ws.send(frame(60_000, 2));
    expect(await co.closed).toEqual({ code: 4429, reason: "handshake_cap" });
    // The sharing phone received the first frame only.
    await expect(co.next(300)).rejects.toThrow("timeout");
    expect(await accountRoom(owner.accountId).relayUsage(utcDay(Date.now()))).toMatchObject({ seconds: 0, bytes: 0 });
  });

  it("bounds the sharing side's bytes the same way", async () => {
    const { ownerDevice, requester, shareId } = await requested();
    const t = await ticket(ownerDevice, requester.deviceId, `share:${shareId}`);
    const co = await mustOpen(`/v1/relay/${t.ticket}`, ownerDevice.token);
    const cr = await mustOpen(`/v1/relay/${t.ticket}`, requester.token);
    co.ws.send(frame(40_000, 1));
    await cr.next();
    co.ws.send(frame(30_000, 2));
    expect(await cr.closed).toEqual({ code: 4429, reason: "handshake_cap" });
  });

  it("lifts the cap once the request is approved", async () => {
    const { owner, ownerDevice, guest, requester, shareId } = await requested();
    const t = await ticket(ownerDevice, requester.deviceId, `share:${shareId}`);
    const co = await mustOpen(`/v1/relay/${t.ticket}`, ownerDevice.token);
    const cr = await mustOpen(`/v1/relay/${t.ticket}`, requester.token);
    cr.ws.send(frame(60_000, 1));
    await co.next();
    await env.DB.prepare("UPDATE share_members SET state = 'allowed', allowed_at = ?, lapses_at = NULL WHERE share_id = ? AND account_id = ?")
      .bind(Date.now(), shareId, guest.accountId)
      .run();
    cr.ws.send(frame(60_000, 2));
    expect(new Uint8Array((await co.next()) as ArrayBuffer)).toEqual(frame(60_000, 2));
    cr.ws.send(frame(100, 3));
    expect(new Uint8Array((await co.next()) as ArrayBuffer)).toEqual(frame(100, 3));
    co.ws.close(1000, "done");
    await cr.closed;
    await waitFor(async () => (await accountRoom(owner.accountId).relayUsage(utcDay(Date.now()))).bytes > 0);
  });
});

describe("Billing after Approve starts at Approve", () => {
  it("bills the seconds from the approval, not from the next tick", async () => {
    const { owner, ownerDevice, guest, requester, shareId } = await requested();
    const t = await ticket(ownerDevice, requester.deviceId, `share:${shareId}`);
    const co = await mustOpen(`/v1/relay/${t.ticket}`, ownerDevice.token);
    const cr = await mustOpen(`/v1/relay/${t.ticket}`, requester.token);
    cr.ws.send(frame(10, 1));
    await co.next();
    const now = Date.now();
    // The pair has been open 50 s; the request was approved 30 s ago.
    await patch(t.ticket, (x) => {
      x.session.openedAt = now - 50_000;
      x.session.reportedAt = now - 50_000;
      x.side.lastFrameAt = now;
    });
    await env.DB.prepare("UPDATE share_members SET state = 'allowed', allowed_at = ?, lapses_at = NULL WHERE share_id = ? AND account_id = ?")
      .bind(now - 30_000, shareId, guest.accountId)
      .run();
    expect(await runDurableObjectAlarm(relayStub(t.ticket))).toBe(true);
    const day = await accountRoom(owner.accountId).relayUsage(utcDay(Date.now()));
    expect(day.seconds).toBeGreaterThanOrEqual(30);
    expect(day.seconds).toBeLessThan(40);
    expect(day.bytes).toBe(0);
  });
});

// The relay's message path awaits nothing and reports each frame once, a handshake relay never spends the sharer's
// day, and the open places fit honest use (16 per payer, handshakes apart, a new session of the same pair takes the
// old one's place).

/** A granted ticket's ID. */
async function ticketId(d: TestLinkDevice, peer: string, room = "account"): Promise<string> {
  return (await ticket(d, peer, room)).ticket;
}

/** Marks every place of a room renewed, as the sessions' first reports would (an unjoined place goes first). */
async function markPaired(room: string): Promise<void> {
  await runInDurableObject(env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(room)), async (_o, state) => {
    const open = (await state.storage.get<Record<string, Record<string, unknown>>>("relay:open")) ?? {};
    for (const id of Object.keys(open)) {
      open[id] = { ...open[id], paired: true };
    }
    await state.storage.put("relay:open", open);
  });
}

/** The payer's stored day, frames included (adding nothing). */
async function day(accountId: string): Promise<{ seconds: number; bytes: number; frames: number }> {
  const { seconds, bytes, frames } = await accountRoom(accountId).addRelay(utcDay(Date.now()), 0, 0, 0);
  return { seconds, bytes, frames };
}

/** The global budget's stored day (numbers only). */
async function globalRequests(): Promise<number> {
  // The isolate's counted requests first, so a hand-over cannot land between two reads.
  await reportRows(env);
  await flushBudget();
  const stub = env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day"));
  return runInDurableObject(stub, async (_o, state) => {
    const d = await state.storage.get<{ requests: number }>(`day:${utcDay(Date.now())}`);
    return d?.requests ?? 0;
  });
}

function numbered(i: number, side: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setUint32(0, i);
  out[4] = side;
  return out;
}

/** Reads `n` binary frames from `c` and answers their sequence numbers in the order received. */
async function receive(c: Client, n: number): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    out.push(new DataView((await c.next()) as ArrayBuffer).getUint32(0));
  }
  return out;
}

describe("the relay's message path awaits nothing", () => {
  it("forwards 2,500 frames from each side sent without waiting in order, and reports every frame and second once", async () => {
    const acc = await account(google);
    const a = await addDevice(acc);
    const b = await addDevice(acc);
    const t = await ticketId(a, b.deviceId);
    const ca = await mustOpen(`/v1/relay/${t}`, a.token);
    const cb = await mustOpen(`/v1/relay/${t}`, b.token);
    const n = 2_500;
    expect(n).toBeGreaterThan(RELAY_REPORT_FRAMES);
    const globalBefore = await globalRequests();
    const started = Date.now();
    for (let i = 0; i < n; i++) {
      ca.ws.send(numbered(i, 1));
      cb.ws.send(numbered(i, 2));
    }
    const [atB, atA] = await Promise.all([receive(cb, n), receive(ca, n)]);
    const inOrder = Array.from({ length: n }, (_, i) => i);
    expect(atB).toEqual(inOrder);
    expect(atA).toEqual(inOrder);
    ca.ws.close(1000, "done");
    await cb.closed;
    await waitFor(async () => (await day(acc.accountId)).frames >= 2 * n && (await day(acc.accountId)).bytes >= 2 * n * 8);
    // Give a second report (the fault this test catches) time to land before reading the totals.
    await new Promise((r) => setTimeout(r, 500));
    const wall = (Date.now() - started) / 1000;
    const total = await day(acc.accountId);
    expect(total.frames).toBe(2 * n);
    expect(total.bytes).toBe(2 * n * 8);
    expect(total.seconds).toBeLessThanOrEqual(wall);
    // The global budget heard of every message once: 20 messages are one billed request. The objects'
    // own requests during the test (the tickets, joins and reports, a few dozen) come on top; a second report of the
    // frames would add another (2 * n) / 20.
    const heard = (await globalRequests()) - globalBefore;
    expect(heard).toBeGreaterThanOrEqual((2 * n) / 20);
    expect(heard).toBeLessThan((2 * n) / 20 + 50);
  });
});

/** A live share of a Pro account's device with `n` requesters (`requested`, each of its own Free account). */
async function withRequesters(n: number): Promise<{ owner: TestAccount; ownerDevice: TestLinkDevice; shareId: string; requesters: TestLinkDevice[] }> {
  const owner = await account(google);
  const ownerDevice = await addDevice(owner);
  const shareId = await createShare(ownerDevice, "terminal");
  const requesters: TestLinkDevice[] = [];
  for (let i = 0; i < n; i++) {
    const guest = await account(google, "free");
    const dev = await addDevice(guest, false);
    await addMember(shareId, guest, dev.deviceId, "requested");
    requesters.push(dev);
  }
  return { owner, ownerDevice, shareId, requesters };
}

describe("a handshake relay never spends the sharer's day", () => {
  it("adds none of its frames to the sharing account's day", async () => {
    const { owner, ownerDevice, shareId, requesters } = await withRequesters(1);
    const r = requesters[0] as TestLinkDevice;
    const t = await ticketId(ownerDevice, r.deviceId, `share:${shareId}`);
    const co = await mustOpen(`/v1/relay/${t}`, ownerDevice.token);
    const cr = await mustOpen(`/v1/relay/${t}`, r.token);
    for (let i = 0; i < 100; i++) {
      cr.ws.send(numbered(i, 1));
    }
    expect(await receive(co, 100)).toEqual(Array.from({ length: 100 }, (_, i) => i));
    co.ws.close(1000, "done");
    await cr.closed;
    await new Promise((r2) => setTimeout(r2, 500));
    expect(await day(owner.accountId)).toEqual({ seconds: 0, bytes: 0, frames: 0 });
  });

  it(`closes a handshake side at frame ${RELAY_HANDSHAKE_FRAMES + 1}, within its bytes`, async () => {
    const { owner, ownerDevice, shareId, requesters } = await withRequesters(1);
    const r = requesters[0] as TestLinkDevice;
    const t = await ticketId(ownerDevice, r.deviceId, `share:${shareId}`);
    const co = await mustOpen(`/v1/relay/${t}`, ownerDevice.token);
    const cr = await mustOpen(`/v1/relay/${t}`, r.token);
    for (let i = 0; i <= RELAY_HANDSHAKE_FRAMES; i++) {
      cr.ws.send(new Uint8Array([i & 0xff]));
    }
    for (let i = 0; i < RELAY_HANDSHAKE_FRAMES; i++) {
      await co.next();
    }
    expect(await co.closed).toEqual({ code: 4429, reason: "handshake_cap" });
    expect(await day(owner.accountId)).toEqual({ seconds: 0, bytes: 0, frames: 0 });
  });

  it("refuses a 0-byte frame and closes the session", async () => {
    const { ownerDevice, shareId, requesters } = await withRequesters(1);
    const r = requesters[0] as TestLinkDevice;
    const t = await ticketId(ownerDevice, r.deviceId, `share:${shareId}`);
    const co = await mustOpen(`/v1/relay/${t}`, ownerDevice.token);
    const cr = await mustOpen(`/v1/relay/${t}`, r.token);
    cr.ws.send(new Uint8Array(0));
    expect(await co.closed).toEqual({ code: 4429, reason: "handshake_cap" });
    await expect(co.next(300)).rejects.toThrow("timeout");
  });
});

describe("open relay places fit honest use", () => {
  it("holds 16 sessions of one payer (3 own pairs, two shares of 5, a third phone pair), refuses one more pair, and lets a pair replace its own", async () => {
    expect(RELAY_MAX_OPEN_PER_PAYER).toBe(16);
    const acc = await account(google);
    const devices: TestLinkDevice[] = [];
    // Phones: the first three hold the account's Pro places (the 3-phone rule) and so make every ticket below; 8
    // devices give them 18 pairs.
    for (let i = 0; i < 8; i++) {
      devices.push(await addDevice(acc));
    }
    const pairs: [TestLinkDevice, TestLinkDevice][] = [];
    for (let i = 0; i < devices.length; i++) {
      for (let j = i + 1; j < devices.length; j++) {
        pairs.push([devices[i] as TestLinkDevice, devices[j] as TestLinkDevice]);
      }
    }
    for (const [x, y] of pairs.slice(0, 16)) {
      expect((await requestTicket(x, y.deviceId)).status).toBe(201);
    }
    await markPaired(`account:${acc.accountId}`);
    const [p, q] = pairs[16] as [TestLinkDevice, TestLinkDevice];
    const busy = await requestTicket(p, q.deviceId);
    expect([busy.status, await errorCode(busy)]).toEqual([429, "relay_busy"]);
    // The same pair asking again (a reconnect, from either side) takes its old session's place at once.
    const [x0, y0] = pairs[0] as [TestLinkDevice, TestLinkDevice];
    expect((await requestTicket(y0, x0.deviceId)).status).toBe(201);
    expect((await requestTicket(x0, y0.deviceId)).status).toBe(201);
  });

  it(`gives a share's handshakes ${RELAY_HANDSHAKE_MAX_OPEN_PER_SHARE} places of their own, none of the payer's`, async () => {
    const { owner, ownerDevice, shareId, requesters } = await withRequesters(RELAY_HANDSHAKE_MAX_OPEN_PER_SHARE + 1);
    // The payer's own places are all taken.
    const own: TestLinkDevice[] = [ownerDevice];
    for (let i = 0; i < 7; i++) {
      own.push(await addDevice(owner));
    }
    let taken = 0;
    for (let i = 0; i < own.length && taken < RELAY_MAX_OPEN_PER_PAYER; i++) {
      for (let j = i + 1; j < own.length && taken < RELAY_MAX_OPEN_PER_PAYER; j++) {
        expect((await requestTicket(own[i] as TestLinkDevice, (own[j] as TestLinkDevice).deviceId)).status).toBe(201);
        taken += 1;
      }
    }
    for (const r of requesters.slice(0, RELAY_HANDSHAKE_MAX_OPEN_PER_SHARE)) {
      expect((await requestTicket(ownerDevice, r.deviceId, `share:${shareId}`)).status).toBe(201);
    }
    await markPaired(`share:${shareId}`);
    const fifth = await requestTicket(ownerDevice, (requesters[RELAY_HANDSHAKE_MAX_OPEN_PER_SHARE] as TestLinkDevice).deviceId, `share:${shareId}`);
    expect([fifth.status, await errorCode(fifth)]).toEqual([429, "relay_busy"]);
  });
});
