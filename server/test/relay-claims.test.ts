// Relay claims and reports: a share-room ticket is spent by the share and the account it is for, never by the sharer's
// own bucket; a claim decides on a fresh read after its release calls and never evicts a place younger than 20 s; a
// failed report is retried spaced, 2 s then 10 s; the answer count is keyed by the full device ID, 24 keys.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { SCOPES, SHARE_TICKETS } from "../src/limits/limits";
import { RELAY_MAX_OPEN_PER_PAYER, RELAY_RELEASE_GRACE_MS, RELAY_REPORT_RETRY_MS, SIGNAL_ANSWER_KEYS, SIGNAL_ANSWERS_PER_PEER } from "../src/link/limits";
import type { RelaySession } from "../src/link/relay-session";
import type { SignalRoom } from "../src/link/signal-room";
import { testId } from "./accounts";
import { flushLimiter } from "./limiter";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import {
  type Client,
  type TestAccount,
  type TestLinkDevice,
  account,
  accountRoom,
  addDevice,
  addMember,
  createShare,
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

const window = (): number => Math.floor(Date.now() / 86_400_000);

/** An account's `relayTickets` count today (`rate:relayTickets:<window>` in the object `relayTickets:<account>`). */
async function spent(accountId: string): Promise<number> {
  await flushLimiter(`relayTickets:${accountId}`);
  return runInDurableObject(env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`relayTickets:${accountId}`)), async (_o, state) =>
    (await state.storage.get<number>(`rate:relayTickets:${window()}`)) ?? 0,
  );
}

/** Writes an account's `relayTickets` day as spent. */
async function fill(accountId: string): Promise<void> {
  await runInDurableObject(env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`relayTickets:${accountId}`)), async (_o, state) => {
    await state.storage.put(`rate:relayTickets:${window()}`, SCOPES.relayTickets.limit);
  });
}

const sharerLimiter = (sharer: string) => env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`shareTickets:${sharer}`));

/** The sharer's share-ticket counts today (one row). */
async function shareCounts(sharer: string): Promise<Record<string, number>> {
  await flushLimiter(`shareTickets:${sharer}`);
  return runInDurableObject(sharerLimiter(sharer), async (_o, state) => (await state.storage.get<Record<string, number>>(`rate:shareTickets:${window()}`)) ?? {});
}

/** Writes share-ticket counts before the sharer's limiter object is first used (it keeps its counts in memory after). */
async function fillShare(sharer: string, counts: Record<string, number>): Promise<void> {
  await runInDurableObject(sharerLimiter(sharer), async (_o, state) => {
    await state.storage.put(`rate:shareTickets:${window()}`, counts);
  });
}

function requestTicket(d: TestLinkDevice, peer: string, room: string): Promise<Response> {
  return api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${d.token}` }, body: JSON.stringify({ peer, room }) });
}

type Person = { acc: TestAccount; dev: TestLinkDevice };

/** A Pro sharer with two devices, a share of its first, `members` approved members and `requesters` requesters. */
async function sharing(
  members: number,
  requesters = 0,
): Promise<{ owner: TestAccount; sharer: TestLinkDevice; own: TestLinkDevice; shareId: string; room: string; members: Person[]; requesters: Person[] }> {
  const owner = await account(google);
  const sharer = await addDevice(owner);
  const own = await addDevice(owner);
  const shareId = await createShare(sharer, "terminal");
  const people = async (n: number, state: "allowed" | "requested") => {
    const out: Person[] = [];
    for (let i = 0; i < n; i++) {
      const acc = await account(google, "free");
      const dev = await addDevice(acc, false);
      await addMember(shareId, acc, dev.deviceId, state);
      out.push({ acc, dev });
    }
    return out;
  };
  return { owner, sharer, own, shareId, room: `share:${shareId}`, members: await people(members, "allowed"), requesters: await people(requesters, "requested") };
}

async function refused(res: Response): Promise<void> {
  expect(res.status).toBe(429);
  expect(await errorCode(res)).toBe("rate_limited");
  expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
}

describe("a share-room ticket is spent by the share and the account it is for", () => {
  it("counts a member ticket the sharing device asks in the member's, the share's and the sharer's counts, never the sharer's own or the member's own bucket", async () => {
    const s = await sharing(1);
    const m = s.members[0] as Person;
    expect((await requestTicket(s.sharer, m.dev.deviceId, s.room)).status).toBe(201);
    expect(await spent(s.owner.accountId)).toBe(0);
    expect(await spent(m.acc.accountId)).toBe(0);
    expect(await shareCounts(s.owner.accountId)).toEqual({ [`m:${s.shareId}:${m.acc.accountId}`]: 1, [`m:${s.shareId}`]: 1, m: 1 });
  });

  it(`refuses 429 rate_limited past a member's ${SHARE_TICKETS.member} a day in the share, while the sharer's own relays and other members go on`, async () => {
    const s = await sharing(2);
    const [m1, m2] = s.members as [Person, Person];
    await fillShare(s.owner.accountId, { [`m:${s.shareId}:${m1.acc.accountId}`]: SHARE_TICKETS.member });
    await refused(await requestTicket(s.sharer, m1.dev.deviceId, s.room));
    expect((await requestTicket(s.sharer, m2.dev.deviceId, s.room)).status).toBe(201);
    expect((await requestTicket(s.sharer, s.own.deviceId, "account")).status).toBe(201);
    expect(await spent(m1.acc.accountId)).toBe(0);
  });

  it("keeps minting a member's tickets when the sharer's own day is spent", async () => {
    const s = await sharing(1);
    const m = s.members[0] as Person;
    await fill(s.owner.accountId);
    await refused(await requestTicket(s.sharer, s.own.deviceId, "account"));
    expect((await requestTicket(s.sharer, m.dev.deviceId, s.room)).status).toBe(201);
  });

  it(`keeps one share's members at ${SHARE_TICKETS.share} a day: another share of the same sharer goes on, until the sharer's ${SHARE_TICKETS.sharer}`, async () => {
    expect(SHARE_TICKETS).toEqual({ member: 150, share: 400, sharer: 600, requester: 9, handshakeShare: 15, handshakeSharer: 30 });
    const s = await sharing(1);
    const other = await createShare(s.own, "terminal");
    const g = await account(google, "free");
    const gd = await addDevice(g, false);
    await addMember(other, g, gd.deviceId, "allowed");
    await fillShare(s.owner.accountId, { [`m:${s.shareId}`]: SHARE_TICKETS.share, m: SHARE_TICKETS.share });
    await refused(await requestTicket(s.sharer, (s.members[0] as Person).dev.deviceId, s.room));
    expect((await requestTicket(s.own, gd.deviceId, `share:${other}`)).status).toBe(201);
    // The sharer's total for all shares.
    const t = await sharing(1);
    await fillShare(t.owner.accountId, { m: SHARE_TICKETS.sharer });
    await refused(await requestTicket(t.sharer, (t.members[0] as Person).dev.deviceId, t.room));
    expect((await requestTicket(t.sharer, t.own.deviceId, "account")).status).toBe(201);
  });

  it("lets a member asking itself spend its own bucket and its share counts, never the sharer's own", async () => {
    const s = await sharing(1);
    const m = s.members[0] as Person;
    expect((await requestTicket(m.dev, s.sharer.deviceId, s.room)).status).toBe(201);
    expect(await spent(m.acc.accountId)).toBe(1);
    expect((await shareCounts(s.owner.accountId))[`m:${s.shareId}:${m.acc.accountId}`]).toBe(1);
    expect(await spent(s.owner.accountId)).toBe(0);
  });

  it(`gives a requester not yet approved ${SHARE_TICKETS.requester} handshake tickets a day in the share, the share ${SHARE_TICKETS.handshakeShare} and the sharer ${SHARE_TICKETS.handshakeSharer}; a leaked share leaves the sharer's other shares their handshakes`, async () => {
    const s = await sharing(1, 2);
    const [r1, r2] = s.requesters as [Person, Person];
    await fillShare(s.owner.accountId, { [`h:${s.shareId}:${r2.acc.accountId}`]: SHARE_TICKETS.requester });
    expect((await requestTicket(s.sharer, r1.dev.deviceId, s.room)).status).toBe(201);
    expect(await shareCounts(s.owner.accountId)).toMatchObject({ [`h:${s.shareId}:${r1.acc.accountId}`]: 1, [`h:${s.shareId}`]: 1, h: 1 });
    expect(await spent(s.owner.accountId)).toBe(0);
    await refused(await requestTicket(s.sharer, r2.dev.deviceId, s.room));
    // A leaked invite link spent one share's 30: that share's requesters wait, another share's do not, nor members.
    const t = await sharing(1, 1);
    const other = await createShare(t.own, "terminal");
    const g = await account(google, "free");
    const gd = await addDevice(g, false);
    await addMember(other, g, gd.deviceId, "requested");
    await fillShare(t.owner.accountId, { [`h:${t.shareId}`]: SHARE_TICKETS.handshakeShare, h: SHARE_TICKETS.handshakeShare });
    await refused(await requestTicket(t.sharer, (t.requesters[0] as Person).dev.deviceId, t.room));
    expect((await requestTicket(t.own, gd.deviceId, `share:${other}`)).status).toBe(201);
    expect((await requestTicket(t.sharer, (t.members[0] as Person).dev.deviceId, t.room)).status).toBe(201);
  });
});

/** Writes a room's open places: `paired` of them renewed, the rest never joined; every one `ageMs` old. */
async function seedPlaces(room: DurableObjectStub<SignalRoom>, pair: string, paired: number, unjoined: number, ageMs: number): Promise<string[]> {
  const now = Date.now();
  const ids: string[] = [];
  const open: Record<string, { until: number; pair: string; at: number; paired?: boolean }> = {};
  for (let i = 0; i < paired + unjoined; i++) {
    const id = testId();
    ids.push(id);
    open[id] = i < paired ? { until: now + 150_000, pair, at: now - ageMs, paired: true } : { until: now + 150_000, pair, at: now - ageMs + i };
  }
  await runInDurableObject(room, async (_o, state) => {
    await state.storage.put("relay:open", open);
  });
  return ids;
}

async function openPlaces(room: DurableObjectStub<SignalRoom>): Promise<Record<string, { at?: number; paired?: boolean }>> {
  return runInDurableObject(room, async (_o, state) => (await state.storage.get<Record<string, { at?: number; paired?: boolean }>>("relay:open")) ?? {});
}

describe("a claim decides on a fresh read after its release calls", () => {
  it("loses no granted place when two tickets claim a full room at once", async () => {
    for (let round = 0; round < 3; round++) {
      const room = accountRoom(testId());
      await seedPlaces(room, "p0", RELAY_MAX_OPEN_PER_PAYER - 2, 2, 60_000);
      const a = testId();
      const b = testId();
      const outcomes = await Promise.all([
        room.claimPlace(a, Date.now() + 150_000, RELAY_MAX_OPEN_PER_PAYER, "pa"),
        room.claimPlace(b, Date.now() + 150_000, RELAY_MAX_OPEN_PER_PAYER, "pb"),
      ]);
      const open = await openPlaces(room);
      expect(Object.keys(open).length).toBeLessThanOrEqual(RELAY_MAX_OPEN_PER_PAYER);
      expect(outcomes).toContain("granted");
      if (outcomes[0] === "granted") {
        expect(a in open).toBe(true);
      }
      if (outcomes[1] === "granted") {
        expect(b in open).toBe(true);
      }
    }
  });
});

describe(`a place younger than ${RELAY_RELEASE_GRACE_MS / 1000} s is never evicted`, () => {
  it("answers busy rather than give up a just-made place nobody joined yet, and frees it once it is 20 s old", async () => {
    expect(RELAY_RELEASE_GRACE_MS).toBe(20_000);
    const room = accountRoom(testId());
    const young = await seedPlaces(room, "p0", 0, RELAY_MAX_OPEN_PER_PAYER, 1_000);
    expect(await room.claimPlace(testId(), Date.now() + 150_000, RELAY_MAX_OPEN_PER_PAYER, "p1")).toBe("busy");
    expect(Object.keys(await openPlaces(room)).sort()).toEqual([...young].sort());
    // The same places 25 s old: the oldest is the dead one and gives its place up.
    const old = await seedPlaces(room, "p0", 0, RELAY_MAX_OPEN_PER_PAYER, 25_000);
    const fresh = testId();
    expect(await room.claimPlace(fresh, Date.now() + 150_000, RELAY_MAX_OPEN_PER_PAYER, "p1")).toBe("granted");
    const open = await openPlaces(room);
    expect(fresh in open).toBe(true);
    expect(old[0] as string in open).toBe(false);
  });
});

const relayStub = (id: string): DurableObjectStub<RelaySession> => env.RELAY_SESSION.get(env.RELAY_SESSION.idFromName(id));

/** Replaces the session's global budget by `report` (the object's `env` is the isolate's one env: restore it). */
async function patchBudget(t: string, report: (calls: number[], real: () => Promise<unknown>) => Promise<unknown>): Promise<{ calls: () => Promise<number[]>; restore: () => Promise<void> }> {
  const saved = env.GLOBAL_BUDGET;
  await runInDurableObject(relayStub(t), async (o: RelaySession) => {
    const inner = o as unknown as { env: Record<string, unknown>; reportTimes?: number[] };
    inner.reportTimes = [];
    inner.env.GLOBAL_BUDGET = {
      idFromName: () => "day",
      get: () => ({
        report: async (...args: unknown[]) => {
          const times = inner.reportTimes as number[];
          times.push(Date.now());
          return report(times, () => (saved.get(saved.idFromName("day")) as unknown as { report(...a: unknown[]): Promise<unknown> }).report(...args));
        },
      }),
    };
  });
  return {
    calls: () => runInDurableObject(relayStub(t), async (o: RelaySession) => [...((o as unknown as { reportTimes?: number[] }).reportTimes ?? [])]),
    restore: () =>
      runInDurableObject(relayStub(t), async (o: RelaySession) => {
        (o as unknown as { env: Record<string, unknown> }).env.GLOBAL_BUDGET = saved;
      }),
  };
}

/** Makes the session's calls to the payer's room fail at `addRelay` (the marks then stay), recording each call's time. */
async function failPayerRoom(t: string): Promise<{ calls: () => Promise<number[]>; restore: () => Promise<void> }> {
  const saved = env.SIGNAL_ROOM;
  await runInDurableObject(relayStub(t), async (o: RelaySession) => {
    const inner = o as unknown as { env: Record<string, unknown>; addRelayTimes?: number[] };
    inner.addRelayTimes = [];
    inner.env.SIGNAL_ROOM = {
      idFromName: (name: string) => name,
      get: (name: string) => {
        const real = saved.get(saved.idFromName(name)) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
        return {
          addRelay: async () => {
            (inner.addRelayTimes as number[]).push(Date.now());
            throw new Error("down");
          },
          holdRelay: (...a: unknown[]) => (real.holdRelay as (...a: unknown[]) => Promise<unknown>)(...a),
          relayClosed: (...a: unknown[]) => (real.relayClosed as (...a: unknown[]) => Promise<unknown>)(...a),
        };
      },
    };
  });
  return {
    calls: () => runInDurableObject(relayStub(t), async (o: RelaySession) => [...((o as unknown as { addRelayTimes?: number[] }).addRelayTimes ?? [])]),
    restore: () =>
      runInDurableObject(relayStub(t), async (o: RelaySession) => {
        (o as unknown as { env: Record<string, unknown> }).env.SIGNAL_ROOM = saved;
      }),
  };
}

async function openRelay(): Promise<{ t: string; ca: Client; cb: Client; closed: { code?: number; reason?: string } }> {
  const acc = await account(google);
  const [a, b] = [await addDevice(acc), await addDevice(acc)];
  const res = await requestTicket(a, b.deviceId, "account");
  expect(res.status).toBe(201);
  const t = ((await res.json()) as { ticket: string }).ticket;
  const ca = await mustOpen(`/v1/relay/${t}`, a.token);
  const cb = await mustOpen(`/v1/relay/${t}`, b.token);
  const closed: { code?: number; reason?: string } = {};
  ca.ws.addEventListener("close", (e) => {
    closed.code = e.code;
    closed.reason = e.reason;
  });
  return { t, ca, cb, closed };
}

describe("a failed report is retried spaced, 2 s then 10 s", () => {
  it("never asks again back to back while no frame waits, and the session stays open", async () => {
    expect([...RELAY_REPORT_RETRY_MS]).toEqual([2_000, 10_000]);
    const { t, ca, cb, closed } = await openRelay();
    // The payer's room fails, so the marks stay and every frame past 1,000 unreported would ask again (formerly
    // three failures within milliseconds closed the session).
    const budget = await failPayerRoom(t);
    try {
      for (let i = 0; i < 1_000; i++) {
        ca.ws.send(new Uint8Array([i & 0xff]));
      }
      await waitFor(async () => (await budget.calls()).length >= 1);
      // Each frame between 1,000 and 2,000 unreported would ask a report; none may until the spaced retry.
      for (let i = 0; i < 300; i++) {
        ca.ws.send(new Uint8Array([i & 0xff]));
        if (i % 10 === 9) {
          await new Promise((r) => setTimeout(r, 5));
        }
      }
      await waitFor(async () => (await budget.calls()).length >= 2, 8_000);
      // Never back to back: the second try came at least 2 s after the first, and the session is open.
      const [first, second] = (await budget.calls()) as [number, number];
      expect(second - first).toBeGreaterThanOrEqual(RELAY_REPORT_RETRY_MS[0] - 50);
      expect(closed.code).toBeUndefined();
    } finally {
      await budget.restore();
    }
    ca.ws.close(1000, "bye");
    await cb.closed;
  });

  it("lets waiting frames go on at the 2 s retry after a failed report, not a minute later (the retry's clock injected)", async () => {
    const { t, ca, cb } = await openRelay();
    // The session's retry timer records each spacing and runs the retry at once, so no wall clock is measured.
    await runInDurableObject(relayStub(t), async (o: RelaySession) => {
      const inner = o as unknown as { schedule: (task: () => void, ms: number) => unknown; spacings?: number[] };
      inner.spacings = [];
      inner.schedule = (task, ms) => {
        (inner.spacings as number[]).push(ms);
        return setTimeout(task, 0);
      };
    });
    const budget = await patchBudget(t, async (times, real) => {
      if (times.length === 1) {
        // Failing: the frames past 2,000 unreported queue behind it.
        throw new Error("down");
      }
      return real();
    });
    try {
      // The marks move at the payer's room before the global call fails, so 4,000 frames make some wait past 2,000.
      for (let i = 0; i < 4_000; i++) {
        ca.ws.send(new Uint8Array([i & 0xff]));
      }
      for (let i = 0; i < 4_000; i++) {
        await cb.next(60_000);
      }
      const spacings = await runInDurableObject(relayStub(t), async (o: RelaySession) => [...((o as unknown as { spacings?: number[] }).spacings ?? [])]);
      // One spaced retry, 2 s, let them go; formerly they waited for the minute tick.
      expect(spacings).toEqual([RELAY_REPORT_RETRY_MS[0]]);
      expect((await budget.calls()).length).toBeGreaterThanOrEqual(2);
    } finally {
      await budget.restore();
    }
    ca.ws.close(1000, "bye");
    await cb.closed;
  });
});

/** Sets the answer count of `d`'s socket in `room`, as `answer` envelopes sent this minute would have. */
async function setAnswers(room: string, d: TestLinkDevice, answers: Record<string, number>): Promise<void> {
  await runInDurableObject(env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(room)), async (o: SignalRoom) => {
    const ws = (o as unknown as { ctx: DurableObjectState }).ctx.getWebSockets(d.deviceId)[0] as WebSocket;
    ws.serializeAttachment({ ...(ws.deserializeAttachment() as Record<string, unknown>), answers });
  });
}

describe("the answer count is keyed by the full device ID", () => {
  it("keeps a crafted ID sharing the last 10 characters of a member's from spending that member's count", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const cb = (await join(b, "account")).client;
    const crafted = testId().slice(0, 16) + b.deviceId.slice(-10);
    expect(crafted).not.toBe(b.deviceId);
    // The count as 48 answers to the crafted ID leave it, under the key the code keeps (formerly its last 10
    // characters, which are also the member's).
    await setAnswers(room, a, { [crafted]: SIGNAL_ANSWERS_PER_PEER, [crafted.slice(-10)]: SIGNAL_ANSWERS_PER_PEER });
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "answer")));
    await cb.nextOfType("deliver");
    ca.ws.close(1000, "bye");
    cb.ws.close(1000, "bye");
  });

  it(`refuses a new recipient past ${SIGNAL_ANSWER_KEYS} keys a minute, and takes one under it`, async () => {
    expect(SIGNAL_ANSWER_KEYS).toBe(24);
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const cb = (await join(b, "account")).client;
    const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, () => [testId(), 1]));
    await setAnswers(room, a, keys(SIGNAL_ANSWER_KEYS - 1));
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "answer")));
    await cb.nextOfType("deliver");
    await setAnswers(room, a, keys(SIGNAL_ANSWER_KEYS));
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "answer")));
    expect(((await ca.nextOfType("error")) as { code?: string }).code).toBe("rate_limited");
    ca.ws.close(1000, "bye");
    cb.ws.close(1000, "bye");
  });
});
