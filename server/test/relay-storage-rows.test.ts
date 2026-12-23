// Relay storage rows: a claim whose freed place another claim already took runs the release step once more before
// `busy`; the minute tick never reports while a spaced retry waits, and a failed tick report is retried spaced; a
// ticket writes few Durable Object storage rows, and one account's worst day of them stays at or under 10 % of the Free
// plan's 100,000.
// Per-share ticket counts are in `relay-claims.test.ts`.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { SCOPES, SHARE_TICKETS } from "../src/limits/limits";
import { RELAY_MAX_OPEN_PER_PAYER, RELAY_REPORT_RETRY_MS } from "../src/link/limits";
import type { RelaySession } from "../src/link/relay-session";
import type { SignalRoom } from "../src/link/signal-room";
import { testId } from "./accounts";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { countWrites, flushBudget, flushLimiter, written } from "./limiter";
import { type Client, type TestLinkDevice, account, accountRoom, addDevice, addMember, createShare, mustOpen, waitFor } from "./link";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  serveGoogle(google);
});

function requestTicket(d: TestLinkDevice, peer: string, room: string): Promise<Response> {
  return api("/v1/relay", { method: "POST", headers: { Authorization: `Bearer ${d.token}` }, body: JSON.stringify({ peer, room }) });
}

const relayStub = (id: string): DurableObjectStub<RelaySession> => env.RELAY_SESSION.get(env.RELAY_SESSION.idFromName(id));

describe("a claim whose freed place is already gone asks once more before busy", () => {
  it("takes a second dead place when another claim took the one this claim freed", async () => {
    const room = accountRoom(testId());
    const now = Date.now();
    const open: Record<string, { until: number; pair: string; at: number; paired?: boolean }> = {};
    for (let i = 0; i < RELAY_MAX_OPEN_PER_PAYER - 2; i++) {
      open[testId()] = { until: now + 150_000, pair: "p0", at: now - 60_000, paired: true };
    }
    // Two dead places (never paired, a minute old): d1 the oldest, so asked first.
    const [d1, d2, other] = [testId(), testId(), testId()];
    open[d1] = { until: now + 150_000, pair: "p0", at: now - 61_000 };
    open[d2] = { until: now + 150_000, pair: "p0", at: now - 60_500 };
    await runInDurableObject(room, async (_o, state) => {
      await state.storage.put("relay:open", open);
    });
    // While this claim asks d1, a concurrent claim (`other`, pair pa) releases the same finished d1 and saves first:
    // d1 answers true to both, and d1's place is gone when this claim reads again.
    const saved = env.RELAY_SESSION;
    await runInDurableObject(room, async (o: SignalRoom) => {
      const inner = o as unknown as { env: Record<string, unknown>; ctx: DurableObjectState };
      inner.env.RELAY_SESSION = {
        idFromName: (name: string) => name,
        get: (name: string) =>
          name === d1
            ? {
                release: async () => {
                  const stored = (await inner.ctx.storage.get<Record<string, unknown>>("relay:open")) ?? {};
                  delete stored[d1];
                  stored[other] = { until: Date.now() + 150_000, pair: "pa", at: Date.now() };
                  await inner.ctx.storage.put("relay:open", stored);
                  return true;
                },
              }
            : saved.get(saved.idFromName(name)),
      };
    });
    try {
      expect(await room.claimPlace("mine", Date.now() + 150_000, RELAY_MAX_OPEN_PER_PAYER, "pb")).toBe("granted");
    } finally {
      await runInDurableObject(room, async (o: SignalRoom) => {
        (o as unknown as { env: Record<string, unknown> }).env.RELAY_SESSION = saved;
      });
    }
    const after = await runInDurableObject(room, async (_o, state) => (await state.storage.get<Record<string, unknown>>("relay:open")) ?? {});
    expect(Object.keys(after).length).toBe(RELAY_MAX_OPEN_PER_PAYER);
    expect("mine" in after).toBe(true);
    expect(other in after).toBe(true);
    expect(d1 in after).toBe(false);
    expect(d2 in after).toBe(false);
  });
});

/** Makes the session's calls to the payer's room fail at `addRelay`, recording each call's time. */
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

async function openRelay(): Promise<{ t: string; accountId: string; a: TestLinkDevice; b: TestLinkDevice; ca: Client; cb: Client; closed: { code?: number } }> {
  const acc = await account(google);
  const [a, b] = [await addDevice(acc), await addDevice(acc)];
  const res = await requestTicket(a, b.deviceId, "account");
  expect(res.status).toBe(201);
  const t = ((await res.json()) as { ticket: string }).ticket;
  const ca = await mustOpen(`/v1/relay/${t}`, a.token);
  const cb = await mustOpen(`/v1/relay/${t}`, b.token);
  const closed: { code?: number } = {};
  ca.ws.addEventListener("close", (e) => {
    closed.code = e.code;
  });
  return { t, accountId: acc.accountId, a, b, ca, cb, closed };
}

/** Holds the session's spaced retries (the retry clock injected): each is recorded and runs only when asked. */
async function holdRetries(t: string): Promise<{ spacings: () => Promise<number[]>; runHeld: () => Promise<void> }> {
  await runInDurableObject(relayStub(t), async (o: RelaySession) => {
    const inner = o as unknown as { schedule: (task: () => void, ms: number) => unknown; heldRetries?: { task: () => void; ms: number }[] };
    inner.heldRetries = [];
    inner.schedule = (task, ms) => {
      (inner.heldRetries as { task: () => void; ms: number }[]).push({ task, ms });
      return 0;
    };
  });
  const held = (o: RelaySession) => (o as unknown as { heldRetries?: { task: () => void; ms: number }[] }).heldRetries ?? [];
  return {
    spacings: () => runInDurableObject(relayStub(t), async (o: RelaySession) => held(o).map((h) => h.ms)),
    runHeld: () =>
      runInDurableObject(relayStub(t), async (o: RelaySession) => {
        const tasks = held(o).splice(0);
        for (const h of tasks) {
          h.task();
        }
      }),
  };
}

describe("the minute tick keeps the spaced retries", () => {
  it("skips its report while a spaced retry waits, so a tick never makes a failure back to back", async () => {
    const { t, ca, cb, closed } = await openRelay();
    const room = await failPayerRoom(t);
    const retries = await holdRetries(t);
    try {
      for (let i = 0; i < 1_000; i++) {
        ca.ws.send(new Uint8Array([i & 0xff]));
      }
      await waitFor(async () => (await retries.spacings()).length === 1);
      expect(await retries.spacings()).toEqual([RELAY_REPORT_RETRY_MS[0]]);
      expect((await room.calls()).length).toBe(1);
      // The minute tick lands while the 2 s retry waits: it reports nothing, not a second failure at once.
      expect(await runDurableObjectAlarm(relayStub(t))).toBe(true);
      expect((await room.calls()).length).toBe(1);
      // The held retry is the second try.
      await retries.runHeld();
      await waitFor(async () => (await room.calls()).length === 2);
      expect(closed.code).toBeUndefined();
    } finally {
      await room.restore();
    }
    ca.ws.close(1000, "bye");
    await cb.closed;
  });

  it("schedules a failed tick report again 2 s later, not at the next minute", async () => {
    const { t, ca, cb, closed } = await openRelay();
    const room = await failPayerRoom(t);
    const retries = await holdRetries(t);
    try {
      expect(await runDurableObjectAlarm(relayStub(t))).toBe(true);
      expect((await room.calls()).length).toBe(1);
      // Formerly a failed tick set no retry: the next try came with the next tick, a minute later.
      expect(await retries.spacings()).toEqual([RELAY_REPORT_RETRY_MS[0]]);
      await retries.runHeld();
      await waitFor(async () => (await room.calls()).length === 2);
      expect(closed.code).toBeUndefined();
    } finally {
      await room.restore();
    }
    ca.ws.close(1000, "bye");
    await cb.closed;
  });
});

/**
 * Rows of the objects a ticket's life touches (the payer's room, its bucket, its session), not timers of other tests'
 * objects that may flush meanwhile (the global budget is counted for the whole service apart).
 */
const ticketRows = (): number => (written.get("room") ?? 0) + (written.get("limiter") ?? 0) + (written.get("session") ?? 0);

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 300));
}

/**
 * Per ticket at most, as counts them (a fired alarm counted as a row, as the test
 * harness's `deleteAlarm` before it; the global budget's writes are counted for the whole service apart): account room
 * 3 at `POST /v1/relay` (its bucket, the place, the session's alarm) + 0 at both joins + 3 at the close (the alarm, the payer's
 * `relay:<date>` and `relay:open`), measured below, + 1 for a claim's second round = 7; a member asking itself 1
 * more (two buckets); a handshake 19 (`DELETE /v1/account`, the join 0, two ticks of 3, the approval's two reports and the move of
 * its place 5, the close 3, the share room's first alarm 1, a second round 1).
 */
const ROWS_PER_TICKET = { account: 7, memberSelf: 8, sharer: 7, handshake: 19 } as const;
/** One payer's relay minutes (60 + 16 overshoot) x 4 rows, and reports every 1,000 frames ((100,000 + 16 x 2,000) / 1,000) x 2. */
const ROWS_SESSIONS = 76 * 4 + 132 * 2;
/** Day alarms and clean-ups of the limiter objects and rooms. */
const ROWS_DAY_UPKEEP = 50;

describe("Durable Object storage rows written per ticket and per account's worst day", () => {
  it("writes at most 7 rows for an account-room ticket's whole life, none at either join, 4 a minute while paired", async () => {
    const { t: warm, accountId, a, b, ca: wa, cb: wb } = await openRelay();
    wa.ws.close(1000, "bye");
    await wb.closed;
    const placesOf = async () => (await runInDurableObject(accountRoom(accountId), async (_o, s) => s.storage.get<Record<string, unknown>>("relay:open"))) ?? {};
    await countWrites("room", accountRoom(accountId));
    await countWrites("limiter", env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`relayTickets:${accountId}`)));
    await countWrites("global", env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day")));
    await waitFor(async () => !(warm in (await placesOf())));
    await flushLimiter(`relayTickets:${accountId}`);
    // Nothing of earlier tests waits to be written now, so the budget's 60 s timer cannot land in this test's windows.
    await flushBudget();
    await settle();
    written.clear();
    const res = await requestTicket(a, b.deviceId, "account");
    expect(res.status).toBe(201);
    const t = ((await res.json()) as { ticket: string }).ticket;
    await flushLimiter(`relayTickets:${accountId}`);
    await settle();
    // The asker's bucket, the place, the session's alarm; the global budget writes later, once a minute at most.
    expect(written.get("limiter")).toBe(1);
    expect(written.get("global") ?? 0).toBe(0);
    // The route's rows outside the session (the session's alarm is the third; the session is labelled from here on).
    const route = ticketRows() + 1;
    expect(route).toBeLessThanOrEqual(3);
    await countWrites("session", relayStub(t));
    written.clear();
    const ca = await mustOpen(`/v1/relay/${t}`, a.token);
    await settle();
    // Formerly the first join wrote the same alarm again, and then the second join set the first tick's.
    expect(ticketRows()).toBe(0);
    const cb = await mustOpen(`/v1/relay/${t}`, b.token);
    await settle();
    expect(ticketRows()).toBe(0);
    await flushBudget();
    written.clear();
    expect(await runDurableObjectAlarm(relayStub(t))).toBe(true);
    await settle();
    // The fired alarm, the next one, `relay:<date>` and `relay:open`; the global budget later.
    expect(written.get("global") ?? 0).toBe(0);
    expect(ticketRows()).toBeLessThanOrEqual(4);
    written.clear();
    ca.ws.close(1000, "bye");
    await cb.closed;
    await waitFor(async () => !(t in (await placesOf())));
    await settle();
    const end = ticketRows();
    expect(route + end).toBeLessThanOrEqual(ROWS_PER_TICKET.account - 1);
  });

  it("writes one limiter row for a share-room ticket, in the sharer's one object", async () => {
    const owner = await account(google);
    const sharer = await addDevice(owner);
    const shareId = await createShare(sharer, "terminal");
    const macc = await account(google, "free");
    const mdev = await addDevice(macc, false);
    await addMember(shareId, macc, mdev.deviceId, "allowed");
    const name = `shareTickets:${owner.accountId}`;
    await countWrites("shareLimiter", env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(name)));
    // A first ticket sets the day's alarms of every object it touches.
    expect((await requestTicket(sharer, mdev.deviceId, `share:${shareId}`)).status).toBe(201);
    await flushLimiter(name);
    await settle();
    written.clear();
    expect((await requestTicket(sharer, mdev.deviceId, `share:${shareId}`)).status).toBe(201);
    await flushLimiter(name);
    await settle();
    // Formerly two limiter objects, two rows (the member's in the share and the sharer's total).
    expect(written.get("shareLimiter")).toBe(1);
  });

  it("keeps one account's relay path at 8,988 rows written a day, 9.0 % of the Free plan's 100,000", () => {
    expect(SCOPES.relayTickets.limit).toBe(450);
    expect(SHARE_TICKETS).toEqual({ member: 150, share: 400, sharer: 600, requester: 9, handshakeShare: 15, handshakeSharer: 30 });
    // As asker (own rooms, or a member asking itself), as sharer (its members' and requesters' tickets),
    // the payer's relay minutes and reports, and the objects' day upkeep.
    const worst =
      SCOPES.relayTickets.limit * ROWS_PER_TICKET.memberSelf +
      SHARE_TICKETS.sharer * ROWS_PER_TICKET.sharer +
      SHARE_TICKETS.handshakeSharer * ROWS_PER_TICKET.handshake +
      ROWS_SESSIONS +
      ROWS_DAY_UPKEEP;
    expect(worst).toBe(8_988);
  });
});
