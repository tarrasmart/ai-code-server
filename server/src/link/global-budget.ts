// The global relay budget: one object, name `day`, adds up the UTC day's
// Durable Object duration and relay use over all accounts. At 80 % of the free limit new relay sessions are refused
// (`429 relay_busy`); at 90 % open relays close. Signalling, pairing and wakes never ask it, so they keep the rest.
// Storage: `day:<YYYY-MM-DD>` with numbers only, no account or device.
import { DurableObject } from "cloudflare:workers";
import { utcDay } from "../day";
import type { Env } from "../env";
import { DO_GB_PER_OBJECT } from "../quota/caps";
import { DO_REQUESTS_PER_DAY, DO_SECONDS_PER_DAY, RELAY_BUSY_PERCENT, RELAY_STOP_PERCENT, WS_MESSAGES_PER_REQUEST } from "./limits";

const DAY_MS = 86_400_000;

export interface DayBudget {
  /** Durable Object duration observed by the quota watch, in seconds of one 128 MB object. */
  doSeconds: number;
  /** Relay connection time reported by relay sessions. */
  relaySeconds: number;
  /** Durable Object requests: the quota watch's figure, plus relay messages (20 per request) reported since. */
  requests: number;
  /** Relay tickets issued. */
  relayOpen: number;
}

export interface BudgetState {
  /** Highest share of a free daily limit in use, in percent. */
  percent: number;
  /** New relay sessions are refused (`429 relay_busy`). */
  busy: boolean;
  /** Open relay sessions close. */
  stop: boolean;
  /** Until 00:00 UTC, when the budget starts again. */
  retryAfterMs: number;
}

const EMPTY: DayBudget = { doSeconds: 0, relaySeconds: 0, requests: 0, relayOpen: 0 };

export function nextUtcMidnight(now: number): number {
  return (Math.floor(now / DAY_MS) + 1) * DAY_MS;
}

function stateOf(day: DayBudget, now: number): BudgetState {
  const seconds = Math.max(day.doSeconds, day.relaySeconds) / DO_SECONDS_PER_DAY;
  const requests = day.requests / DO_REQUESTS_PER_DAY;
  const percent = Math.max(seconds, requests) * 100;
  return {
    percent,
    busy: percent >= RELAY_BUSY_PERCENT,
    stop: percent >= RELAY_STOP_PERCENT,
    retryAfterMs: nextUtcMidnight(now) - now,
  };
}

export class GlobalBudget extends DurableObject<Env> {
  private async read(now: number): Promise<{ date: string; day: DayBudget }> {
    const date = utcDay(now);
    const day = (await this.ctx.storage.get<DayBudget>(`day:${date}`)) ?? { ...EMPTY };
    return { date, day };
  }

  private async write(date: string, day: DayBudget, now: number): Promise<void> {
    await this.ctx.storage.put(`day:${date}`, day);
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(nextUtcMidnight(now) + DAY_MS);
    }
  }

  async check(now = Date.now()): Promise<BudgetState> {
    return stateOf((await this.read(now)).day, now);
  }

  /** Counts a new relay ticket unless the day is past 80 %. */
  async openRelay(now = Date.now()): Promise<BudgetState> {
    const { date, day } = await this.read(now);
    const state = stateOf(day, now);
    if (!state.busy) {
      day.relayOpen += 1;
      await this.write(date, day, now);
    }
    return state;
  }

  /** Relay sessions add their connected seconds and messages each minute and at close. */
  async report(seconds: number, messages: number, now = Date.now()): Promise<BudgetState> {
    const { date, day } = await this.read(now);
    day.relaySeconds += Math.max(0, seconds);
    day.requests += Math.max(0, messages) / WS_MESSAGES_PER_REQUEST;
    await this.write(date, day, now);
    return stateOf(day, now);
  }

  /** The hourly quota watch hands over the day's measured Durable Object duration (GB-s) and requests. */
  async observe(doGbS: number, doRequests: number, now = Date.now()): Promise<BudgetState> {
    const { date, day } = await this.read(now);
    day.doSeconds = Math.max(day.doSeconds, Math.floor(doGbS / DO_GB_PER_OBJECT));
    day.requests = Math.max(day.requests, doRequests);
    await this.write(date, day, now);
    return stateOf(day, now);
  }

  /** Keeps today and yesterday only (the day plus one day). */
  override async alarm(): Promise<void> {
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
 * from the GraphQL Analytics API) to the global budget, so signalling's own use counts against the relay's 80 %.
 */
export async function syncGlobalBudget(env: { DB: D1Database; GLOBAL_BUDGET: DurableObjectNamespace<GlobalBudget> }, now = Date.now()): Promise<void> {
  const rows = await env.DB.prepare("SELECT metric, value FROM usage_daily WHERE day = ? AND metric IN ('do_gb_s', 'do_requests')")
    .bind(utcDay(now))
    .all<{ metric: string; value: number }>();
  const value = (metric: string): number => rows.results.find((r) => r.metric === metric)?.value ?? 0;
  await env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day")).observe(value("do_gb_s"), value("do_requests"), now);
}
