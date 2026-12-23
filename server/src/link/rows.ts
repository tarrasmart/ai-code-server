// The service-wide guard on Durable Object rows written. Every object counts the rows it writes (each
// `put` entry, `delete` key, `setAlarm`, `deleteAlarm`, deleted key and fired alarm) in its isolate's memory, which
// hands the sum to the global budget at most once a minute, so counting costs no row and few requests. The
// budget answers the day's share of the Free plan's 100,000; past 70 % of rows or of Durable Object requests new kept
// envelopes and wakes are refused, past 95 % of rows relay tickets too. Live signalling
// writes nothing and is never refused by it.
import type { GlobalBudget } from "./global-budget";
import { DO_REQUESTS_PER_DAY, RELAY_BUSY_PERCENT, RELAY_STOP_PERCENT } from "./limits";

/** The Free plan's Durable Object rows written a day (SQLite-backed objects). */
export const DO_ROWS_WRITTEN_PER_DAY = 100_000;
/**
 * Past this share of the day's rows written or Durable Object requests new kept envelopes and wakes are refused
 * (`server_busy` in a room, `rate_limited` on `POST /v1/wake`): the margin covers counts an ending isolate never hands over
 * and the writers that must go on (limiter flushes, room upkeep, `POST /v1/device/token` tokens).
 */
export const ROWS_KEEP_PERCENT = 70;
/** Past this share of the day relay tickets are refused too (`relay_busy`). */
export const ROWS_RELAY_PERCENT = 95;
/**
 * Staging's thresholds, for rows and requests alike: each environment's budget sees only its own objects, and
 * staging stops early.
 */
export const STAGING_GUARD_PERCENT = 10;

/** The thresholds of the environment the Worker runs in (`ENVIRONMENT`, set in `wrangler.toml`; no new value). */
export function guardPercents(environment: string | undefined): { keep: number; relay: number } {
  return environment === "staging" ? { keep: STAGING_GUARD_PERCENT, relay: STAGING_GUARD_PERCENT } : { keep: ROWS_KEEP_PERCENT, relay: ROWS_RELAY_PERCENT };
}

/**
 * The relay's own stops on the day's Durable Object requests and duration: new relays refused at `busy`, open ones
 * closed at `stop`. Staging scales both by the same factor, so new relays stop at its 10 % and open ones at 11.25 %.
 */
export function relayPercents(environment: string | undefined): { busy: number; stop: number } {
  if (environment !== "staging") {
    return { busy: RELAY_BUSY_PERCENT, stop: RELAY_STOP_PERCENT };
  }
  const scale = STAGING_GUARD_PERCENT / RELAY_BUSY_PERCENT;
  return { busy: RELAY_BUSY_PERCENT * scale, stop: RELAY_STOP_PERCENT * scale };
}
/** An isolate hands its objects' rows over at most this often. */
export const ROWS_REPORT_MS = 60_000;
/** How long an isolate trusts the last guard it heard. */
export const ROWS_GUARD_TTL_MS = 60_000;
/** How long an isolate lets writes go without asking again after a failed budget call (no retry storm). */
export const ROWS_GUARD_FAIL_MS = 10_000;

export interface RowsGuard {
  /** Rows written today over all objects, as the budget knows them, in percent of [DO_ROWS_WRITTEN_PER_DAY]. */
  percent: number;
  /** Durable Object requests today as the budget knows them, in percent of the Free plan's 100,000. */
  requestsPercent: number;
  /** New kept envelopes and wakes may still be written. */
  keep: boolean;
  /** Relay tickets may still be issued. */
  relay: boolean;
  /** Until 00:00 UTC, when the day starts again. */
  retryAfterMs: number;
}

export function guardOf(rows: number, retryAfterMs: number, requests = 0, environment?: string): RowsGuard {
  const percent = (rows / DO_ROWS_WRITTEN_PER_DAY) * 100;
  const requestsPercent = (requests / DO_REQUESTS_PER_DAY) * 100;
  const at = guardPercents(environment);
  return {
    percent,
    requestsPercent,
    keep: percent < at.keep && requestsPercent < at.keep,
    relay: percent < at.relay,
    retryAfterMs,
  };
}

let cached: { guard: RowsGuard; until: number } | undefined;

/** Remembers the budget's latest answer in this isolate (every report returns one), or a failure for [ttlMs]. */
export function rememberGuard(guard: RowsGuard, now = Date.now(), ttlMs = ROWS_GUARD_TTL_MS): void {
  cached = { guard, until: now + Math.min(ttlMs, guard.retryAfterMs) };
}

/** Forgets the remembered answer (tests). */
export function forgetGuard(): void {
  cached = undefined;
}

type BudgetEnv = { GLOBAL_BUDGET: DurableObjectNamespace<GlobalBudget> };

/**
 * The day's guard: the isolate's remembered answer while fresh, else one call to the budget. A failed call lets the
 * write go (the guard protects the quota, it must not stop the service on its own failure).
 */
export async function rowsGuard(env: BudgetEnv, now = Date.now()): Promise<RowsGuard> {
  if (cached !== undefined && now < cached.until) {
    return cached.guard;
  }
  try {
    const guard = await env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day")).rowsGuard(now);
    rememberGuard(guard, now);
    return guard;
  } catch {
    // Remembered for 10 s, so an overloaded budget object is not asked again by every write.
    const open = guardOf(0, ROWS_GUARD_FAIL_MS);
    rememberGuard(open, now, ROWS_GUARD_FAIL_MS);
    return open;
  }
}

/**
 * Rows written in this isolate not yet handed to the budget, summed over every object the isolate runs. No timer (a
 * pending timer would keep a room from hibernating and an object from being evicted): the write that finds the last
 * hand-over [ROWS_REPORT_MS] old or more hands the sum over with its object's `waitUntil`, so an isolate makes at most
 * one budget call per period. An isolate that ends loses at most that period's count: the guard then reads low by that
 * much, never stops anything by mistake.
 */
let unreported = 0;
let reportedAt = 0;
/**
 * Durable Object requests that entered the objects of this isolate and were not handed over yet:
 * each RPC call, `fetch`, alarm, and incoming WebSocket message at 1/20, counted by the object itself, so
 * the guard needs no analytics token. Relay sessions' messages are not counted here: their reports already add them.
 */
let unreportedRequests = 0;

type Waiter = { waitUntil(p: Promise<unknown>): void };

function handOverWhenDue(ctx: Waiter, env: BudgetEnv, now: number): void {
  if (now - reportedAt >= ROWS_REPORT_MS) {
    ctx.waitUntil(reportRows(env, now));
  }
}

/** Counts `n` rows an object wrote; hands the isolate's sum over when the last hand-over is a period old. */
export function countRows(ctx: Waiter, env: BudgetEnv, n = 1, now = Date.now()): void {
  if (n <= 0) {
    return;
  }
  unreported += n;
  handOverWhenDue(ctx, env, now);
}

/** Counts `n` requests that entered an object; handed over with the rows. */
export function countRequests(ctx: Waiter, env: BudgetEnv, n = 1, now = Date.now()): void {
  if (n <= 0) {
    return;
  }
  unreportedRequests += n;
  handOverWhenDue(ctx, env, now);
}

/** Hands the isolate's counted rows over now (the period's work; the tests call it). */
export async function reportRows(env: BudgetEnv, now = Date.now()): Promise<void> {
  reportedAt = now;
  if (unreported === 0 && unreportedRequests === 0) {
    return;
  }
  const n = unreported;
  const requests = unreportedRequests;
  unreported = 0;
  unreportedRequests = 0;
  try {
    rememberGuard(await env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day")).addRows(n, now, requests), now);
  } catch {
    // The counts wait for the next hand-over, a period later, instead of being lost.
    unreported += n;
    unreportedRequests += requests;
  }
}

/** One object's handle on the isolate's count. */
export class RowsTally {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: BudgetEnv,
  ) {}

  add(n = 1): void {
    countRows(this.ctx, this.env, n);
  }

  /** Counts a request that entered the object: 1 for an RPC call, `fetch` or alarm, 1/20 for a message. */
  request(n = 1): void {
    countRequests(this.ctx, this.env, n);
  }
}
