// Relay tickets: `POST /v1/relay` spends a day bucket of tickets before any other Durable Object call, one pair may hold all 16
// places and a place nobody joined goes first, a failed report is retried after a tick and three in a row close, the
// answer count keeps only accepted envelopes and few keys and allows 48 a minute, the daily prune clears the plan-check
// columns of old removed rows, and a shipped-sized flow passes one relay.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { utcDay } from "../src/day";
import { pruneRemovedDevices } from "../src/devices/phones";
import { limitRelayTickets, SCOPES } from "../src/limits/limits";
import { RELAY_DAY_FRAMES, RELAY_MAX_OPEN_PER_PAYER } from "../src/link/limits";
import { RELAY_MEMBER_HEADER, RELAY_PLAN_HEADER, type RelaySession, relayPair, type Ticket } from "../src/link/relay-session";
import type { RoomName } from "../src/link/rooms";
import type { SignalRoom } from "../src/link/signal-room";
import { testId } from "./accounts";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { flushBudget, flushLimiter } from "./limiter";
import {
  type Client,
  type TestLinkDevice,
  account,
  accountRoom,
  addDevice,
  envelopeText,
  errorCode,
  join,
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

const budgetStub = () => env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day"));
const relayStub = (id: string): DurableObjectStub<RelaySession> => env.RELAY_SESSION.get(env.RELAY_SESSION.idFromName(id));

async function relayOpenCount(): Promise<number> {
  await flushBudget();
  return runInDurableObject(budgetStub(), async (_o, state) => {
    const d = await state.storage.get<{ relayOpen?: number }>(`day:${utcDay(Date.now())}`);
    return d?.relayOpen ?? 0;
  });
}

async function ticketOf(from: TestLinkDevice, peer: TestLinkDevice): Promise<string> {
  const res = await api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${from.token}` }, body: JSON.stringify({ peer: peer.deviceId, room: "account" }) });
  expect(res.status).toBe(201);
  return ((await res.json()) as { ticket: string }).ticket;
}

/** Joins one side of a ticket straight on its object, with a flag set at its close. */
async function joinRelay(id: string, accountId: string, deviceId: string): Promise<{ ws: WebSocket; closed: { code?: number; reason?: string } }> {
  const res = await relayStub(id).fetch("https://relay.internal/connect", {
    headers: { Upgrade: "websocket", [RELAY_MEMBER_HEADER]: JSON.stringify({ accountId, deviceId }), [RELAY_PLAN_HEADER]: "pro" },
  });
  const ws = res.webSocket;
  if (ws === null) {
    throw new Error(`join failed: ${res.status}`);
  }
  ws.accept();
  const closed: { code?: number; reason?: string } = {};
  ws.addEventListener("close", (e) => {
    closed.code = e.code;
    closed.reason = e.reason;
  });
  return { ws, closed };
}

function ticketFor(id: string, room: RoomName, accountId: string, a: string, b: string, pair: string): Ticket {
  const now = Date.now();
  return {
    id,
    room,
    payer: accountId,
    creator: { accountId, deviceId: a },
    peer: { accountId, deviceId: b },
    expiresAt: now + 60_000,
    limitSeconds: 3600,
    limitBytes: 1_000_000_000,
    leftSeconds: 3600,
    leftBytes: 1_000_000_000,
    limitFrames: RELAY_DAY_FRAMES,
    leftFrames: RELAY_DAY_FRAMES,
    pair,
  };
}

describe("POST /v1/relay spends the account's day of tickets before any other Durable Object call", () => {
  it(`answers 429 rate_limited with Retry-After past ${SCOPES.relayTickets.limit} tickets a UTC day, touching no budget or place`, async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    // The day's tickets already spent, written as the limiter keeps them (`rate:<scope>:<window>`).
    await runInDurableObject(env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`relayTickets:${acc.accountId}`)), async (_o, state) => {
      await state.storage.put(`rate:relayTickets:${Math.floor(Date.now() / 86_400_000)}`, SCOPES.relayTickets.limit);
    });
    const before = await relayOpenCount();
    for (let i = 0; i < 2; i++) {
      const res = await api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ peer: b.deviceId, room: "account" }) });
      expect([res.status, await errorCode(res)]).toEqual([429, "rate_limited"]);
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    }
    // No global budget count and no place: the refusal came before both.
    expect(await relayOpenCount()).toBe(before);
    const places = await runInDurableObject(accountRoom(acc.accountId), async (_o, state) => state.storage.get("relay:open"));
    expect(places).toBeUndefined();
  });
});

describe("an honest heavy day of tickets is never refused", () => {
  it("allows three device pairs dropping every 5 minutes for 12 hours (432 tickets), and the route still answers 201", async () => {
    expect(SCOPES.relayTickets.limit).toBe(450);
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    // Each drop is one ticket: the first reconnect attempt opens the relay again (1 s after the drop).
    const drops = 3 * ((12 * 60) / 5);
    expect(drops).toBe(432);
    for (let i = 0; i < drops - 1; i++) {
      await limitRelayTickets(env, acc.accountId);
    }
    // The 432nd ticket through `POST /v1/relay` itself.
    const res = await api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ peer: b.deviceId, room: "account" }) });
    expect(res.status).toBe(201);
    await flushLimiter(`relayTickets:${acc.accountId}`);
    const used = await runInDurableObject(env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`relayTickets:${acc.accountId}`)), async (_o, state) =>
      state.storage.get<number>(`rate:relayTickets:${Math.floor(Date.now() / 86_400_000)}`),
    );
    expect(used).toBe(drops);
    expect(used).toBeLessThan(SCOPES.relayTickets.limit);
  });
});

describe("one pair may hold all 16 places, and a place nobody joined goes first", () => {
  it("keeps a terminal and four sends of one pair alive at once", async () => {
    const acc = await account(google);
    const [phone, computer] = [await addDevice(acc), await addDevice(acc)];
    const open: [Client, Client][] = [];
    for (let i = 0; i < 5; i++) {
      const t = await ticketOf(i === 0 ? phone : computer, i === 0 ? computer : phone);
      open.push([await mustOpen(`/v1/relay/${t}`, phone.token), await mustOpen(`/v1/relay/${t}`, computer.token)]);
    }
    for (const [a, b] of open) {
      a.ws.send(new Uint8Array([5]));
      expect(new Uint8Array((await b.next()) as ArrayBuffer)).toEqual(new Uint8Array([5]));
    }
    for (const [a, b] of open) {
      a.ws.close(1000, "bye");
      expect((await b.closed).code).toBe(1000);
    }
  });

  it("gives a full payer's new pair the place of a ticket nobody joined, and keeps every paired session", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room: RoomName = { kind: "account", name: `account:${acc.accountId}`, key: acc.accountId };
    const pair = relayPair(room, a.deviceId, b.deviceId);
    const places = accountRoom(acc.accountId);
    const paired: { ws: WebSocket; closed: { code?: number } }[] = [];
    let lone: { ws: WebSocket; closed: { code?: number; reason?: string } } | undefined;
    for (let i = 0; i < RELAY_MAX_OPEN_PER_PAYER; i++) {
      const id = testId();
      expect(await places.claimPlace(id, Date.now() + 150_000, RELAY_MAX_OPEN_PER_PAYER, pair)).toBe("granted");
      await relayStub(id).init(ticketFor(id, room, acc.accountId, a.deviceId, b.deviceId, pair));
      if (i === 2) {
        // The opener joined; its peer never did.
        lone = await joinRelay(id, acc.accountId, a.deviceId);
      } else {
        paired.push(await joinRelay(id, acc.accountId, a.deviceId));
        await joinRelay(id, acc.accountId, b.deviceId);
      }
    }
    // Every place 30 s old: the room never asks a place younger than 20 s to give up.
    await runInDurableObject(places, async (_o, state) => {
      const open = (await state.storage.get<Record<string, { at?: number }>>("relay:open")) ?? {};
      for (const id of Object.keys(open)) {
        open[id] = { ...open[id], at: (open[id]?.at ?? 0) - 30_000 };
      }
      await state.storage.put("relay:open", open);
    });
    const other = relayPair(room, a.deviceId, testId());
    expect(await places.claimPlace(testId(), Date.now() + 150_000, RELAY_MAX_OPEN_PER_PAYER, other)).toBe("granted");
    await waitFor(async () => lone?.closed.code !== undefined);
    expect(lone?.closed).toEqual({ code: 1001, reason: "replaced" });
    await new Promise((r) => setTimeout(r, 300));
    expect(paired.every((s) => s.closed.code === undefined)).toBe(true);
    for (const s of paired) {
      s.ws.close(1000, "bye");
    }
  });
});

describe("a failed report is retried after a tick, and three in a row close the session", () => {
  it("asks no report back to back while frames wait on a failing budget, and closes 1001 report_behind at the third failure", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const t = await ticketOf(a, b);
    const ca = await mustOpen(`/v1/relay/${t}`, a.token);
    const cb = await mustOpen(`/v1/relay/${t}`, b.token);
    // The object's `env` is the isolate's one env: patched here, restored at the end of the test.
    const saved = env.GLOBAL_BUDGET;
    await runInDurableObject(relayStub(t), async (o: RelaySession) => {
      const inner = o as unknown as { env: Record<string, unknown>; reportCalls?: number };
      inner.reportCalls = 0;
      inner.env.GLOBAL_BUDGET = {
        idFromName: () => "day",
        get: () => ({
          report: async () => {
            inner.reportCalls = (inner.reportCalls ?? 0) + 1;
            throw new Error("down");
          },
        }),
      };
    });
    const restore = (): Promise<void> =>
      runInDurableObject(relayStub(t), async (o: RelaySession) => {
        (o as unknown as { env: Record<string, unknown> }).env.GLOBAL_BUDGET = saved;
      });
    try {
      for (let i = 0; i < 2_500; i++) {
        ca.ws.send(new Uint8Array([i & 0xff]));
      }
      // Frames past 2,000 unreported wait; the peer sees the first 2,000.
      for (let i = 0; i < 2_000; i++) {
        await cb.next();
      }
      const reportCalls = (): Promise<number> =>
        runInDurableObject(relayStub(t), async (o: RelaySession) => (o as unknown as { reportCalls?: number }).reportCalls ?? 0);
      await waitFor(async () => (await reportCalls()) >= 1);
      await new Promise((r) => setTimeout(r, 2_000));
      // The report at 1,000 frames and the one at 2,000 unreported; the retry then waits for a tick, never back to back.
      expect(await reportCalls()).toBeLessThanOrEqual(2);
      const verdict = await runInDurableObject(relayStub(t), async (o: RelaySession) => {
        const inner = o as unknown as { reportSafely(now: number): Promise<{ reason: string; code: number } | null> };
        let v: { reason: string; code: number } | null = null;
        for (let i = 0; i < 3 && v === null; i++) {
          v = await inner.reportSafely(Date.now());
        }
        return v;
      });
      expect(verdict).toEqual({ reason: "report_behind", code: 1001 });
    } finally {
      await restore();
    }
    ca.ws.close(1000, "bye");
    await cb.closed;
  });
});

describe("the answer count", () => {
  it("keeps no recipient of a refused envelope in the socket's count", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const cb = (await join(b, "account")).client;
    for (let i = 0; i < 20; i++) {
      const stranger = testId();
      ca.send(sendText(stranger, envelopeText(room, a.deviceId, stranger, "answer")));
      expect(((await ca.nextOfType("error")) as { code?: string }).code).toBe("not_member");
    }
    const keys = await runInDurableObject(env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(room)), async (o: SignalRoom) => {
      const sockets = (o as unknown as { ctx: DurableObjectState }).ctx.getWebSockets(a.deviceId);
      return Object.keys((sockets[0]?.deserializeAttachment() as { answers?: Record<string, number> }).answers ?? {}).length;
    });
    expect(keys).toBe(0);
    ca.ws.close(1000, "bye");
    cb.ws.close(1000, "bye");
  });

  it("delivers 48 answers a minute to one recipient (a woken device answering its kept offers)", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const cb = (await join(b, "account")).client;
    for (let i = 0; i < 48; i++) {
      ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "answer")));
      await cb.nextOfType("deliver");
    }
    ca.ws.close(1000, "bye");
    cb.ws.close(1000, "bye");
  });
});

describe("the daily prune clears the plan-check columns of rows removed before the removal cleared them", () => {
  it("clears paid_token_hash and last_used_at of an old removed row", async () => {
    const acc = await account(google);
    const phone = await addDevice(acc, false);
    await env.DB.prepare("UPDATE devices SET status = 'removed', removed_at = ?, paid_token_hash = 'old-hash', last_used_at = ? WHERE device_id = ?")
      .bind(Date.now() - 86_400_000, Date.now() - 2 * 86_400_000, phone.deviceId)
      .run();
    await pruneRemovedDevices(env);
    const row = await env.DB.prepare("SELECT status, paid_token_hash, last_used_at FROM devices WHERE device_id = ?")
      .bind(phone.deviceId)
      .first();
    expect(row).toEqual({ status: "removed", paid_token_hash: null, last_used_at: null });
  });
});

/** Both directions at once, 16 KiB data frames under a 256 KB credit window (tarra-link `internal/linkmux/streams.go`). */
async function windowedFlow(a: Client, b: Client, bytesEachWay: number): Promise<number> {
  const CHUNK = 16 * 1024;
  const WINDOW = (256 * 1024) / CHUNK;
  const frames = Math.ceil(bytesEachWay / CHUNK);
  const side = () => ({ sent: 0, credited: 0, received: 0, wake: null as (() => void) | null });
  const sa = side();
  const sb = side();
  const read = async (me: Client, st: ReturnType<typeof side>): Promise<void> => {
    while (st.received < frames || st.credited < frames) {
      const u8 = new Uint8Array((await me.next(120_000)) as ArrayBuffer);
      const seq = new DataView(u8.buffer, u8.byteOffset).getUint32(1);
      if (u8[0] === 1) {
        if (seq !== st.received || u8.length !== CHUNK) {
          throw new Error(`out of order: ${seq} after ${st.received}`);
        }
        st.received += 1;
        const credit = new Uint8Array(5);
        credit[0] = 2;
        new DataView(credit.buffer).setUint32(1, seq);
        me.ws.send(credit);
      } else if (u8[0] === 2) {
        st.credited += 1;
        st.wake?.();
      } else {
        throw new Error(`unexpected frame ${u8[0]}`);
      }
    }
  };
  const write = async (me: Client, st: ReturnType<typeof side>): Promise<void> => {
    while (st.sent < frames) {
      while (st.sent - st.credited >= WINDOW) {
        await new Promise<void>((r) => {
          st.wake = r;
        });
        st.wake = null;
      }
      const f = new Uint8Array(CHUNK);
      f[0] = 1;
      new DataView(f.buffer).setUint32(1, st.sent);
      me.ws.send(f);
      st.sent += 1;
    }
  };
  await Promise.all([read(a, sa), read(b, sb), write(a, sa), write(b, sb)]);
  return 4 * frames;
}

/** A terminal flood: frames sent without waiting, read in order. */
async function burst(a: Client, b: Client, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const f = new Uint8Array(64);
    f[0] = 3;
    new DataView(f.buffer).setUint32(1, i);
    a.ws.send(f);
  }
  for (let i = 0; i < n; i++) {
    const u8 = new Uint8Array((await b.next(120_000)) as ArrayBuffer);
    expect([u8[0], new DataView(u8.buffer, u8.byteOffset).getUint32(1)]).toEqual([3, i]);
  }
}

async function shippedFlow(delayReportsMs: number): Promise<void> {
  const acc = await account(google);
  const [a, b] = [await addDevice(acc), await addDevice(acc)];
  const t = await ticketOf(a, b);
  const ca = await mustOpen(`/v1/relay/${t}`, a.token);
  const cb = await mustOpen(`/v1/relay/${t}`, b.token);
  let closedEarly: { code: number; reason: string } | null = null;
  void ca.closed.then((c) => {
    closedEarly ??= c;
  });
  void cb.closed.then((c) => {
    closedEarly ??= c;
  });
  const saved = env.GLOBAL_BUDGET;
  if (delayReportsMs > 0) {
    await runInDurableObject(relayStub(t), async (o: RelaySession) => {
      const inner = o as unknown as { env: { GLOBAL_BUDGET: DurableObjectNamespace } };
      const real = inner.env.GLOBAL_BUDGET;
      inner.env.GLOBAL_BUDGET = {
        idFromName: (n: string) => real.idFromName(n),
        get: (id: DurableObjectId) => {
          const stub = real.get(id) as unknown as { report(...a: unknown[]): Promise<unknown> };
          return {
            report: async (...args: unknown[]) => {
              await new Promise((r) => setTimeout(r, delayReportsMs));
              return stub.report(...args);
            },
          };
        },
      } as unknown as DurableObjectNamespace;
    });
  }
  let flowFrames = 0;
  try {
    flowFrames = await windowedFlow(ca, cb, 50 * 1024 * 1024);
    await burst(ca, cb, 5_000);
  } finally {
    if (delayReportsMs > 0) {
      await runInDurableObject(relayStub(t), async (o: RelaySession) => {
        (o as unknown as { env: Record<string, unknown> }).env.GLOBAL_BUDGET = saved;
      });
    }
  }
  expect(closedEarly).toBeNull();
  ca.ws.close(1000, "bye");
  await cb.closed;
  const day = utcDay(Date.now());
  const usage = async (): Promise<{ bytes: number; frames: number }> => {
    const { bytes, frames } = await accountRoom(acc.accountId).addRelay(day, 0, 0, 0);
    return { bytes, frames };
  };
  await waitFor(async () => (await usage()).frames === flowFrames + 5_000, 120_000);
  const used = await usage();
  expect(used.frames).toBe(flowFrames + 5_000);
  expect(used.bytes).toBe((flowFrames / 2) * 16 * 1024 + (flowFrames / 2) * 5 + 5_000 * 64);
}

describe("a shipped-sized flow over one relay session", () => {
  it("passes 100 MB (50 MB each way, windowed) and a 5,000-frame burst in order, without a close, reports succeeding", async () => {
    await shippedFlow(0);
  }, 600_000);

  it("does the same with every global report delayed 5 s", async () => {
    await shippedFlow(5_000);
  }, 600_000);
});
