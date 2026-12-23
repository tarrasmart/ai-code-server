// Relay and signalling costs: an `answer` envelope costs no Durable Object call of its own, a new ticket of a pair
// closes the session it replaces and a session never runs more than 2,000 frames past its last report, a relay's close
// writes no D1 row, a removal clears the plan-check columns, an approval sets the relay's own deadline at once, and a
// removed device's calls never spend the account's minute.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { utcDay } from "../src/day";
import { pruneRemovedDevices } from "../src/devices/phones";
import { ACCOUNT_LIMIT_PER_MINUTE, limitVerify, SCOPES } from "../src/limits/limits";
import {
  RELAY_DAY_FRAMES,
  RELAY_MAX_OPEN_PER_PAIR,
  RELAY_MAX_OPEN_PER_PAYER,
  RELAY_UNREPORTED_FRAMES,
  SIGNAL_ANSWERS_PER_PEER,
} from "../src/link/limits";
import { RELAY_MEMBER_HEADER, RELAY_PLAN_HEADER, type RelaySession, relayPair, type Ticket } from "../src/link/relay-session";
import type { RoomName } from "../src/link/rooms";
import type { SignalRoom } from "../src/link/signal-room";
import { testId } from "./accounts";
import { api } from "./client";
import { d1Rows } from "./d1-meter";
import { type Google, newGoogle, serveGoogle } from "./google";
import { flushBudget } from "./limiter";
import {
  type TestLinkDevice,
  account,
  accountRoom,
  addDevice,
  addMember,
  createShare,
  envelopeText,
  errorCode,
  join,
  joinShare,
  mustOpen,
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

const budgetStub = () => env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day"));

async function budgetAttempts(): Promise<number> {
  await flushBudget();
  return runInDurableObject(budgetStub(), async (_o, state) => {
    const d = await state.storage.get<{ attempts?: number }>(`day:${utcDay(Date.now())}`);
    return d?.attempts ?? 0;
  });
}

function relayStub(id: string): DurableObjectStub<RelaySession> {
  return env.RELAY_SESSION.get(env.RELAY_SESSION.idFromName(id));
}

describe("an answer envelope costs no Durable Object call of its own", () => {
  it("counts 10,000 answers in the sockets and calls the global budget at most once a minute", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const ca = (await join(a, "account")).client;
    const cb = (await join(b, "account")).client;
    const room = env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(`account:${acc.accountId}`));
    const { calls, left } = await runInDurableObject(room, async (o: SignalRoom) => {
      const inner = o as unknown as { env: Record<string, unknown>; noteAnswer(ws: WebSocket, now: number): Promise<void> | undefined };
      const saved = inner.env.GLOBAL_BUDGET;
      const calls: number[] = [];
      inner.env.GLOBAL_BUDGET = {
        idFromName: () => "day",
        get: () => ({ addAttempts: async (n: number) => void calls.push(n) }),
      };
      try {
        const sockets = (o as unknown as { ctx: DurableObjectState }).ctx.getWebSockets();
        const t0 = Date.now();
        for (let i = 0; i < 10_000; i++) {
          // 10,000 answers over 120 s of the room's clock.
          const told = inner.noteAnswer(sockets[i % sockets.length] as WebSocket, t0 + i * 12);
          if (told !== undefined) {
            await told;
          }
        }
        const left = sockets.reduce((sum, s) => sum + ((s.deserializeAttachment() as { answered?: number }).answered ?? 0), 0);
        return { calls, left };
      } finally {
        inner.env.GLOBAL_BUDGET = saved;
      }
    });
    expect(calls.length).toBeLessThanOrEqual(2);
    expect(calls.reduce((x, y) => x + y, 0) + left).toBe(10_000);
    ca.ws.close(1000, "done");
    cb.ws.close(1000, "done");
  });

  it("tells the global budget nothing per answer, and the room's count when its last socket closes", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const cb = (await join(b, "account")).client;
    const before = await budgetAttempts();
    for (let i = 0; i < 10; i++) {
      ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "answer")));
      await cb.nextOfType("deliver");
    }
    expect(await budgetAttempts()).toBe(before);
    ca.ws.close(1000, "done");
    cb.ws.close(1000, "done");
    await waitFor(async () => (await budgetAttempts()) >= before + 10);
    expect(await budgetAttempts()).toBe(before + 10);
  });

  it(`refuses the answer past ${SIGNAL_ANSWERS_PER_PEER} a minute to one recipient with rate_limited`, async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const cb = (await join(b, "account")).client;
    for (let i = 0; i < SIGNAL_ANSWERS_PER_PEER; i++) {
      ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "answer")));
      await cb.nextOfType("deliver");
    }
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "answer")));
    const refused = (await ca.nextOfType("error")) as { code?: string; error?: { code?: string } };
    expect(refused.code ?? refused.error?.code).toBe("rate_limited");
    // Offers and other kinds still pass.
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "offer")));
    await cb.nextOfType("deliver");
    ca.ws.close(1000, "done");
    cb.ws.close(1000, "done");
  });
});

/** Joins one side of a relay ticket straight on its object; answers the socket and a flag set at its close. */
async function joinRelay(id: string, accountId: string, deviceId: string): Promise<{ ws: WebSocket; closed: { code?: number; reason?: string }; done: Promise<void> }> {
  const res = await relayStub(id).fetch("https://relay.internal/connect", {
    headers: { Upgrade: "websocket", [RELAY_MEMBER_HEADER]: JSON.stringify({ accountId, deviceId }), [RELAY_PLAN_HEADER]: "pro" },
  });
  const ws = res.webSocket;
  if (ws === null) {
    throw new Error(`join failed: ${res.status} ${await res.text()}`);
  }
  ws.accept();
  const closed: { code?: number; reason?: string } = {};
  // Resolved by the close itself, so a test waits on the event, not on a wall-clock bound.
  const done = new Promise<void>((resolve) => {
    ws.addEventListener("close", (e) => {
      closed.code = e.code;
      closed.reason = e.reason;
      resolve();
    });
  });
  return { ws, closed, done };
}

describe("a pair holds one session, and a session runs at most 2,000 frames past its last report", () => {
  it("keeps at most 16 sessions alive over 1,000 tickets of one pair, and holds the day's frames", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room: RoomName = { kind: "account", name: `account:${acc.accountId}`, key: acc.accountId };
    const pair = relayPair(room, a.deviceId, b.deviceId);
    const places = accountRoom(acc.accountId);
    const sessions: { ws: WebSocket; closed: { code?: number; reason?: string }; done: Promise<void> }[] = [];
    for (let i = 0; i < 1_000; i++) {
      const id = testId();
      const now = Date.now();
      // Generous ends: a loaded machine may take long between the claim and the joins; expiry is not tested here.
      expect(await places.claimPlace(id, now + 900_000, RELAY_MAX_OPEN_PER_PAYER, pair)).toBe("granted");
      const t: Ticket = {
        id,
        room,
        payer: acc.accountId,
        creator: { accountId: acc.accountId, deviceId: a.deviceId },
        peer: { accountId: acc.accountId, deviceId: b.deviceId },
        expiresAt: now + 600_000,
        limitSeconds: 3600,
        limitBytes: 1_000_000_000,
        leftSeconds: 3600,
        leftBytes: 1_000_000_000,
        limitFrames: RELAY_DAY_FRAMES,
        leftFrames: RELAY_DAY_FRAMES,
        pair,
      };
      await relayStub(id).init(t);
      sessions.push(await joinRelay(id, acc.accountId, a.deviceId));
      await joinRelay(id, acc.accountId, b.deviceId);
    }
    // Each new ticket of the pair replaces its older sessions: wait for those closes themselves, however slow the
    // machine (the wall-clock waits failed under the default worker count).
    await Promise.all(sessions.slice(0, -RELAY_MAX_OPEN_PER_PAIR).map((s) => s.done));
    const alive = sessions.filter((s) => s.closed.code === undefined);
    expect(alive.length).toBeLessThanOrEqual(RELAY_MAX_OPEN_PER_PAIR);
    // The pair's newest sessions are the ones alive.
    expect(alive).toEqual(sessions.slice(-alive.length));
    expect(sessions.filter((s) => s.closed.code !== undefined).every((s) => s.closed.code === 1001 && s.closed.reason === "replaced")).toBe(true);
    // The pair's live session believes the whole day is left; the stored day has 100 frames.
    await places.addRelay(utcDay(Date.now()), 0, 0, RELAY_DAY_FRAMES - 100);
    const last = alive[alive.length - 1] as { ws: WebSocket; closed: { code?: number; reason?: string }; done: Promise<void> };
    for (let i = 0; i < 5_000; i++) {
      last.ws.send(new Uint8Array([i & 0xff]));
    }
    await last.done;
    expect(last.closed).toEqual({ code: 4429, reason: "relay_cap" });
    const { frames } = await places.addRelay(utcDay(Date.now()), 0, 0, 0);
    expect(frames).toBeLessThanOrEqual(RELAY_DAY_FRAMES - 100 + RELAY_UNREPORTED_FRAMES);
  }, 600_000);
});

describe("honest overlapping relays of one pair", () => {
  it("keeps a terminal's relay open when a second connection of the same pair (a send) asks its own ticket", async () => {
    const acc = await account(google);
    const [phone, computer] = [await addDevice(acc), await addDevice(acc)];
    const ticket = async (from: TestLinkDevice, peer: TestLinkDevice): Promise<string> => {
      const res = await api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${from.token}` }, body: JSON.stringify({ peer: peer.deviceId, room: "account" }) });
      expect(res.status).toBe(201);
      return ((await res.json()) as { ticket: string }).ticket;
    };
    // The app's terminal (app asks), then the connector's `send` (connector asks): the same device pair.
    const t1 = await ticket(phone, computer);
    const a1 = await mustOpen(`/v1/relay/${t1}`, phone.token);
    const b1 = await mustOpen(`/v1/relay/${t1}`, computer.token);
    const t2 = await ticket(computer, phone);
    const b2 = await mustOpen(`/v1/relay/${t2}`, computer.token);
    const a2 = await mustOpen(`/v1/relay/${t2}`, phone.token);
    for (const [from, to] of [
      [a1, b1],
      [a2, b2],
    ] as const) {
      from.ws.send(new Uint8Array([7]));
      expect(new Uint8Array((await to.next()) as ArrayBuffer)).toEqual(new Uint8Array([7]));
    }
    for (const c of [a1, a2]) {
      c.ws.close(1000, "done");
    }
    await b1.closed;
    await b2.closed;
  });
});

describe("a relay's close writes no D1 row", () => {
  it("writes nothing to D1 when a paired relay closes; the hourly copy carries its bytes", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const res = await api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ peer: b.deviceId, room: "account" }) });
    const t = ((await res.json()) as { ticket: string }).ticket;
    const ca = await mustOpen(`/v1/relay/${t}`, a.token);
    const cb = await mustOpen(`/v1/relay/${t}`, b.token);
    ca.ws.send(new Uint8Array(1000));
    await cb.next();
    const rows = await d1Rows(async () => {
      ca.ws.close(1000, "done");
      await cb.closed;
      await new Promise((r) => setTimeout(r, 500));
    });
    expect(rows.written).toBe(0);
  });
});

describe("refused calls and repeated join requests write a bounded number of rows", () => {
  it("counts a scope's refusals once per subject and window, not one D1 row per refused call", async () => {
    const subject = `t:${testId()}`;
    for (let i = 0; i < SCOPES.verify.limit; i++) {
      await limitVerify(env, subject);
    }
    const rows = await d1Rows(async () => {
      for (let i = 0; i < 30; i++) {
        await expect(limitVerify(env, subject)).rejects.toMatchObject({ code: "rate_limited" });
      }
    });
    expect(rows.written).toBeLessThanOrEqual(2);
  });

  it(`refuses an account's join request past ${SCOPES.shareJoins.limit} written a UTC day with rate_limited`, async () => {
    const owner = await account(google);
    const ownerDevice = await addDevice(owner);
    const shareId = await createShare(ownerDevice, "terminal");
    const guest = await account(google, "free");
    const r = await addDevice(guest, false);
    for (let i = 0; i < SCOPES.shareJoins.limit; i++) {
      expect((await joinShare(guest, shareId, r.deviceId)).status).toBe(202);
    }
    const refused = await joinShare(guest, shareId, r.deviceId);
    expect([refused.status, await errorCode(refused)]).toEqual([429, "rate_limited"]);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
  });
});

describe("a removal clears the plan-check columns", () => {
  it("leaves no last-use date or purchase hash on a removed phone, nor on its tombstone", async () => {
    const acc = await account(google);
    const owner = await addDevice(acc);
    const phone = await addDevice(acc, false);
    await env.DB.prepare("UPDATE devices SET paid_token_hash = 'hash-x', last_used_at = ? WHERE device_id = ?").bind(Date.now(), phone.deviceId).run();
    const res = await api(`/v1/account/phones/${phone.deviceId}`, { method: "DELETE", headers: { Authorization: `Bearer ${acc.session}` } });
    expect(res.status).toBe(204);
    await pruneRemovedDevices(env, Date.now() + 31 * 86_400_000);
    const row = await env.DB.prepare("SELECT status, paid_token_hash, last_used_at FROM devices WHERE device_id = ?")
      .bind(phone.deviceId)
      .first<{ status: string; paid_token_hash: string | null; last_used_at: number | null }>();
    expect(row).toEqual({ status: "removed", paid_token_hash: null, last_used_at: null });
    expect(owner.deviceId).not.toBe(phone.deviceId);
  });
});

describe("an approval sets the relay's own deadline at once", () => {
  it("keeps an approved member's relay open past the handshake time even when the reports fail", async () => {
    const owner = await account(google);
    const ownerDevice = await addDevice(owner);
    const shareId = await createShare(ownerDevice, "terminal");
    const guest = await account(google, "free");
    const r = await addDevice(guest, false);
    await addMember(shareId, guest, r.deviceId, "requested");
    const res = await api("/v1/relay", {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerDevice.token}` },
      body: JSON.stringify({ peer: r.deviceId, room: `share:${shareId}` }),
    });
    expect(res.status).toBe(201);
    const t = ((await res.json()) as { ticket: string }).ticket;
    const co = await mustOpen(`/v1/relay/${t}`, ownerDevice.token);
    const cr = await mustOpen(`/v1/relay/${t}`, r.token);
    await env.DB.prepare("UPDATE share_members SET state = 'allowed', allowed_at = ?, lapses_at = NULL WHERE share_id = ? AND account_id = ?")
      .bind(Date.now(), shareId, guest.accountId)
      .run();
    const later = Date.now() + 3 * 60_000;
    const deadline = await runInDurableObject(relayStub(t), async (o: RelaySession) => {
      const inner = o as unknown as {
        env: Record<string, unknown>;
        ctx: DurableObjectState;
        settleHandshake(now: number): Promise<boolean>;
      };
      const saved = inner.env.GLOBAL_BUDGET;
      inner.env.GLOBAL_BUDGET = {
        idFromName: () => "day",
        get: () => ({
          report: async () => {
            throw new Error("down");
          },
        }),
      };
      try {
        expect(await inner.settleHandshake(later)).toBe(true);
        const a = inner.ctx.getWebSockets()[0]?.deserializeAttachment() as { session: { deadline: number; handshake: boolean } };
        expect(a.session.handshake).toBe(false);
        return a.session.deadline;
      } finally {
        inner.env.GLOBAL_BUDGET = saved;
      }
    });
    expect(deadline).toBeGreaterThan(later + 60_000);
    co.ws.close(1000, "done");
    await cr.closed;
  });
});

describe("a removed device's calls never spend the account's minute", () => {
  it("answers device_removed before the account's limit, so its calls never reach the minute's count", async () => {
    const acc = await account(google);
    const gone = await addDevice(acc);
    await env.DB.prepare("UPDATE devices SET status = 'removed', removed_at = ? WHERE device_id = ?").bind(Date.now(), gone.deviceId).run();
    const minute = (): number => Math.floor(Date.now() / 60_000);
    let checked = false;
    for (let round = 0; round < 3 && !checked; round++) {
      const start = minute();
      // The account's minute is spent (any call of a live device would now answer 429).
      for (let i = 0; i <= ACCOUNT_LIMIT_PER_MINUTE && (await env.ACCOUNT_LIMIT.limit({ key: acc.accountId })).success; i++) {
        // spending
      }
      const answers: [number, string][] = [];
      for (let i = 0; i < 5; i++) {
        const res = await api("/v1/devices?from=999999", { headers: { Authorization: `Bearer ${gone.token}` } });
        answers.push([res.status, await errorCode(res)]);
      }
      if (minute() !== start) {
        continue;
      }
      // Formerly the limit ran first: 429 rate_limited, and each call spent the account's minute.
      expect(answers).toEqual(Array.from({ length: 5 }, () => [403, "device_removed"]));
      checked = true;
    }
    expect(checked).toBe(true);
  });
});
