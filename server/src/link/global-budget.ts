// The global relay budget: one object, name `day`, adds up the UTC day's
// Durable Object duration and relay use over all accounts. At 80 % of the free limit new relay sessions are refused
// (`429 relay_busy`); at 90 % open relays close. Signalling and pairing never ask it, so they keep the rest.
// It also sums the Durable Object rows written that every object reports (`rows`, [addRows]); past 70 % of the free
// 100,000 rows or requests new kept envelopes and wakes stop (`server_busy` in a room), past 95 % of rows relay tickets
// too ([RowsGuard]). Staging acts at 10 % for all of these ([guardPercents], [relayPercents]).
// Storage: `day:<YYYY-MM-DD>` with numbers only, no account or device. It also counts the day's relay
// tickets and signalling `answer` envelopes, which the hourly Cron copies to `usage_daily`, so no ticket or envelope
// writes a D1 row of its own.
import { DurableObject } from "cloudflare:workers";
import { utcDay } from "../day";
import type { Env, LinkEnv } from "../env";
import { DO_GB_PER_OBJECT } from "../quota/caps";
import { DO_REQUESTS_PER_DAY, DO_SECONDS_PER_DAY, WS_MESSAGES_PER_REQUEST } from "./limits";
import { countRequests, guardOf, relayPercents, type RowsGuard } from "./rows";

const DAY_MS = 86_400_000;

export interface DayBudget {
  /** Durable Object duration observed by the quota watch, in seconds of one 128 MB object. */
  doSeconds: number;
  /** Relay connection time reported by relay sessions (`usage_daily.relay_seconds`, copied hourly). */
  relaySeconds: number;
  /** Relay bytes reported by relay sessions (`usage_daily.relay_bytes`, copied hourly). */
  relayBytes?: number;
  /** Durable Object requests: the quota watch's figure, plus relay messages (20 per request) reported since. */
  requests: number;
  /** Relay tickets issued (`usage_daily.relay_tickets`). */
  relayOpen: number;
  /** Signalling `answer` envelopes (`usage_daily.connection_attempts`); absent on days stored before it. */
  attempts?: number;
  /** Durable Object rows written by all objects, as they report them; absent on days stored before it. */
  rows?: number;
}

/** One stored day's counters for `usage_daily`. */
export interface DayCounters {
  date: string;
  relayTickets: number;
  connectionAttempts: number;
  relaySeconds: number;
  relayBytes: number;
  /** The guard's rows written and Durable Object requests of the day, for the quota watch. */
  guardRows: number;
  guardRequests: number;
}

export interface BudgetState {
  /** Highest share of a free daily limit in use, in percent. */
  percent: number;
  /** New relay sessions are refused (`429 relay_busy`). */
  busy: boolean;
  /** Open relay sessions close. */
  stop: boolean;
  /** Rows written today in percent of the Free plan's 100,000; past 95 % [busy] too. */
  rowsPercent?: number;
  /** Until 00:00 UTC, when the budget starts again. */
  retryAfterMs: number;
}

const EMPTY: DayBudget = { doSeconds: 0, relaySeconds: 0, requests: 0, relayOpen: 0 };

export function nextUtcMidnight(now: number): number {
  return (Math.floor(now / DAY_MS) + 1) * DAY_MS;
}

function stateOf(day: DayBudget, now: number, environment?: string): BudgetState {
  const seconds = Math.max(day.doSeconds, day.relaySeconds) / DO_SECONDS_PER_DAY;
  const requests = day.requests / DO_REQUESTS_PER_DAY;
  const percent = Math.max(seconds, requests) * 100;
  const rows = guardOf(day.rows ?? 0, nextUtcMidnight(now) - now, 0, environment);
  const at = relayPercents(environment);
  return {
    percent,
    // Past 95 % of the day's rows written, relay tickets stop as at 80 % of requests or duration (staging: 10 %).
    busy: percent >= at.busy || !rows.relay,
    stop: percent >= at.stop,
    rowsPercent: rows.percent,
    retryAfterMs: nextUtcMidnight(now) - now,
  };
}

/**
 * The day is kept in memory and written at most once per this long, so the one object every relay
 * session and room reports to writes at most 1,440 rows a day for the whole service, however busy. An
 * eviction before a write loses at most this long of counts: the budget then under-counts by that much only.
 */
export const BUDGET_FLUSH_MS = 60_000;

type Delta = { relaySeconds: number; relayBytes: number; requests: number; relayOpen: number; attempts: number; rows: number };

const NO_DELTA: Delta = { relaySeconds: 0, relayBytes: 0, requests: 0, relayOpen: 0, attempts: 0, rows: 0 };

export class GlobalBudget extends DurableObject<Env> {
  /** Counts added since the last write, for one day; a read adds them to the stored day. */
  private pending: { date: string; delta: Delta } | undefined;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  private async read(now: number): Promise<{ date: string; day: DayBudget }> {
    const date = utcDay(now);
    const stored = (await this.ctx.storage.get<DayBudget>(`day:${date}`)) ?? { ...EMPTY };
    const d = this.pending?.date === date ? this.pending.delta : NO_DELTA;
    return {
      date,
      day: {
        ...stored,
        relaySeconds: stored.relaySeconds + d.relaySeconds,
        relayBytes: (stored.relayBytes ?? 0) + d.relayBytes,
        requests: stored.requests + d.requests,
        relayOpen: stored.relayOpen + d.relayOpen,
        ...(stored.attempts !== undefined || d.attempts > 0 ? { attempts: (stored.attempts ?? 0) + d.attempts } : {}),
        ...(stored.rows !== undefined || d.rows > 0 ? { rows: (stored.rows ?? 0) + d.rows } : {}),
      },
    };
  }

  /** Adds `delta` to the day's counts in memory; written by [flush] at most [BUDGET_FLUSH_MS] later. */
  private async add(date: string, delta: Partial<Delta>): Promise<void> {
    if (this.pending !== undefined && this.pending.date !== date) {
      await this.flushNow();
    }
    const base = this.pending?.delta ?? NO_DELTA;
    this.pending = {
      date,
      delta: {
        relaySeconds: base.relaySeconds + (delta.relaySeconds ?? 0),
        relayBytes: base.relayBytes + (delta.relayBytes ?? 0),
        requests: base.requests + (delta.requests ?? 0),
        relayOpen: base.relayOpen + (delta.relayOpen ?? 0),
        attempts: base.attempts + (delta.attempts ?? 0),
        rows: base.rows + (delta.rows ?? 0),
      },
    };
    if (this.flushTimer === undefined) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        this.ctx.waitUntil(this.flushNow());
      }, BUDGET_FLUSH_MS);
    }
  }

  /** Writes the counts added since the last write now (the timer's work; the Cron and the tests call it first). */
  /** The call from outside, counted as a request; the object's own calls use [flushNow]. */
  async flush(): Promise<void> {
    countRequests(this.ctx, this.env as unknown as LinkEnv);
    return this.flushNow();
  }

  private async flushNow(): Promise<void> {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    const pending = this.pending;
    if (pending === undefined) {
      return;
    }
    this.pending = undefined;
    const { day } = await this.read(Date.parse(`${pending.date}T00:00:00Z`));
    const d = pending.delta;
    const next: DayBudget = {
      ...day,
      relaySeconds: day.relaySeconds + d.relaySeconds,
      relayBytes: (day.relayBytes ?? 0) + d.relayBytes,
      requests: day.requests + d.requests,
      relayOpen: day.relayOpen + d.relayOpen,
    };
    // `attempts` only once a room told of one (a day stored before has none).
    if (day.attempts !== undefined || d.attempts > 0) {
      next.attempts = (day.attempts ?? 0) + d.attempts;
    }
    if (day.rows !== undefined || d.rows > 0) {
      next.rows = (day.rows ?? 0) + d.rows;
    }
    await this.store(pending.date, next);
  }

  private async store(date: string, day: DayBudget): Promise<void> {
    // The budget's own rows count too, added to the day it writes (the day's row, and its alarm).
    const alarm = (await this.ctx.storage.getAlarm()) === null;
    const own: DayBudget = day.rows !== undefined || alarm ? { ...day, rows: (day.rows ?? 0) + 1 + (alarm ? 1 : 0) } : day;
    await this.ctx.storage.put(`day:${date}`, own);
    if (alarm) {
      await this.ctx.storage.setAlarm(nextUtcMidnight(Date.parse(`${date}T00:00:00Z`)) + DAY_MS);
    }
  }

  async check(now = Date.now()): Promise<BudgetState> {
    countRequests(this.ctx, this.env as unknown as LinkEnv);
    return stateOf((await this.read(now)).day, now, this.env.ENVIRONMENT);
  }

  /** Counts a new relay ticket unless the day is past 80 %. */
  async openRelay(now = Date.now()): Promise<BudgetState> {
    countRequests(this.ctx, this.env as unknown as LinkEnv);
    const { date, day } = await this.read(now);
    const state = stateOf(day, now, this.env.ENVIRONMENT);
    if (!state.busy) {
      await this.add(date, { relayOpen: 1 });
    }
    return state;
  }

  /** Relay sessions add their connected seconds, messages and bytes each minute, every 1,000 frames and at close. */
  async report(seconds: number, messages: number, now = Date.now(), bytes = 0, rows = 0): Promise<BudgetState> {
    countRequests(this.ctx, this.env as unknown as LinkEnv);
    const { date, day } = await this.read(now);
    const delta = {
      relaySeconds: Math.max(0, seconds),
      relayBytes: Math.max(0, bytes),
      requests: Math.max(0, messages) / WS_MESSAGES_PER_REQUEST,
      // The session's own rows written since its last report.
      rows: Math.max(0, rows),
    };
    await this.add(date, delta);
    return stateOf({ ...day, relaySeconds: day.relaySeconds + delta.relaySeconds, requests: day.requests + delta.requests }, now, this.env.ENVIRONMENT);
  }

  /**
   * Durable Object rows written that an object hands over, at most once per report period per object;
   * answers the day's guard, which the object's isolate remembers.
   */
  async addRows(count: number, now = Date.now(), requests = 0): Promise<RowsGuard> {
    countRequests(this.ctx, this.env as unknown as LinkEnv);
    // The requests the isolate's objects counted, added to the day's `requests` as relay messages
    // are; the Cron's measured figure, when there is one, raises it further (`observe` keeps the higher).
    await this.add(utcDay(now), { rows: Math.max(0, count), requests: Math.max(0, requests) });
    return this.rowsGuardNow(now);
  }

  /**
   * The day's guard: past 70 % of rows written or requests no new kept envelope or wake, past 95 %
   * of rows no relay ticket.
   */
  /** The call from outside, counted as a request; the object's own calls use [rowsGuardNow]. */
  async rowsGuard(now = Date.now()): Promise<RowsGuard> {
    countRequests(this.ctx, this.env as unknown as LinkEnv);
    return this.rowsGuardNow(now);
  }

  private async rowsGuardNow(now = Date.now()): Promise<RowsGuard> {
    const { day } = await this.read(now);
    // Durable Object requests too (the objects' own count and relay messages / 20, or
    // the Cron's measured figure when higher); staging acts at 10 %.
    return guardOf(day.rows ?? 0, nextUtcMidnight(now) - now, day.requests, this.env.ENVIRONMENT);
  }

  /**
   * Signalling `answer` envelopes: a room's sum, at most once a minute per room, copied to D1
   * by the hourly Cron.
   */
  async addAttempts(count: number, now = Date.now()): Promise<void> {
    countRequests(this.ctx, this.env as unknown as LinkEnv);
    await this.add(utcDay(now), { attempts: Math.max(0, count) });
  }

  /** The stored days' ticket and `answer` counts (today and yesterday), for the hourly Cron. */
  async counters(): Promise<DayCounters[]> {
    countRequests(this.ctx, this.env as unknown as LinkEnv);
    await this.flushNow();
    const all = await this.ctx.storage.list<DayBudget>({ prefix: "day:" });
    return [...all.entries()].map(([key, day]) => ({
      date: key.slice(4),
      relayTickets: day.relayOpen,
      connectionAttempts: day.attempts ?? 0,
      relaySeconds: Math.ceil(day.relaySeconds),
      relayBytes: day.relayBytes ?? 0,
      guardRows: day.rows ?? 0,
      guardRequests: Math.ceil(day.requests),
    }));
  }

  /** The hourly quota watch hands over the day's measured Durable Object duration (GB-s) and requests (written at once). */
  async observe(doGbS: number, doRequests: number, now = Date.now()): Promise<BudgetState> {
    countRequests(this.ctx, this.env as unknown as LinkEnv);
    await this.flushNow();
    const { date, day } = await this.read(now);
    day.doSeconds = Math.max(day.doSeconds, Math.floor(doGbS / DO_GB_PER_OBJECT));
    day.requests = Math.max(day.requests, doRequests);
    await this.store(date, day);
    return stateOf(day, now, this.env.ENVIRONMENT);
  }

  /** Keeps today and yesterday only (the day plus one day). */
  override async alarm(): Promise<void> {
    countRequests(this.ctx, this.env as unknown as LinkEnv);
    await this.flushNow();
    const now = Date.now();
    const keep = new Set([utcDay(now), utcDay(now - DAY_MS)]);
    const all = await this.ctx.storage.list({ prefix: "day:" });
    const old = [...all.keys()].map((k) => k.slice(4)).filter((date) => !keep.has(date));
    for (const date of old) {
      await this.ctx.storage.delete(`day:${date}`);
    }
    if (all.size > old.length) {
      await this.ctx.storage.setAlarm(nextUtcMidnight(now) + DAY_MS);
    }
  }
}

/**
 * Cron job after the quota watch: hands the day's measured Durable Object duration and requests (`usage_daily`,
 * from the GraphQL Analytics API) to the global budget, so signalling's own use counts against the relay's 80 %. Then
 * copies the budget's ticket and `answer` counts of today and yesterday to `usage_daily` in one batch, never lowering
 * a stored value (with the relays' seconds and bytes): at most 8 rows an hour, however many
 * tickets, envelopes or relays there were.
 */
export async function syncGlobalBudget(env: { DB: D1Database; GLOBAL_BUDGET: DurableObjectNamespace<GlobalBudget> }, now = Date.now()): Promise<void> {
  const rows = await env.DB.prepare("SELECT metric, value FROM usage_daily WHERE day = ? AND metric IN ('do_gb_s', 'do_requests')")
    .bind(utcDay(now))
    .all<{ metric: string; value: number }>();
  const value = (metric: string): number => rows.results.find((r) => r.metric === metric)?.value ?? 0;
  const budget = env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day"));
  await budget.observe(value("do_gb_s"), value("do_requests"), now);
  await writeCounters(env.DB, await budget.counters());
}

/** Writes each day's counters as the day's value in `usage_daily`, keeping a larger value already stored. */
export async function writeCounters(db: D1Database, days: DayCounters[]): Promise<void> {
  const upsert = "INSERT INTO usage_daily (day, metric, value) VALUES (?, ?, ?) ON CONFLICT (day, metric) DO UPDATE SET value = MAX(value, excluded.value)";
  const statements = days.flatMap((d) =>
    [
      ["relay_tickets", d.relayTickets],
      ["connection_attempts", d.connectionAttempts],
      ["relay_seconds", d.relaySeconds],
      ["relay_bytes", d.relayBytes],
      // The guard's figures beside the measured ones, so the owner sees a gap between them.
      ["guard_rows", d.guardRows],
      ["guard_requests", d.guardRequests],
    ]
      .filter(([, value]) => (value as number) > 0)
      .map(([metric, value]) => db.prepare(upsert).bind(d.date, metric, value)),
  );
  if (statements.length > 0) {
    await db.batch(statements);
  }
}
