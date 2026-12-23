// Fixed-window counters for the hourly limits of (counters in Durable Objects where the Workers
// rate-limiting binding, whose windows are 10 or 60 s, cannot express the limit). One object per scope and subject.
//
// Stored counts are coalesced. The count lives in memory and is written at most once per
// [RATE_FLUSH_MS] per object, [RATE_FLUSH_MS] after the first count not yet written, so a burst of calls writes one
// row, not one per call (counts every scope's rows written). An object that leaves memory before its write
// loses at most that long of counts: the limiter then under-counts by those calls only.
import { DurableObject } from "cloudflare:workers";
import type { LinkEnv } from "../env";
import { RowsTally } from "../link/rows";

/** The longest a counted call waits in memory before its count is written. */
export const RATE_FLUSH_MS = 10_000;

/**
 * The flush period of the high-volume day buckets (wakes, kept envelopes, device tokens): at most 1,440
 * rows a day per object whatever its limit; an object lost before its write under-counts by at most this much.
 */
export const RATE_FLUSH_SLOW_MS = 60_000;

const DAY_MS = 86_400_000;

export interface HitResult {
  ok: boolean;
  /** Milliseconds until the window ends; 0 when allowed. */
  retryAfterMs: number;
  /**
   * The window's first refusal of this object since it was loaded: only that one is counted in
   * `usage_daily`, so a caller hammering a full bucket writes no D1 row per refused call.
   */
  firstRefusal?: boolean;
  /** The key of [RateLimiter.hitMany] that refused, so the caller names the right scope. */
  refusedKey?: string;
}

/** One bucket of [RateLimiter.hitMany]; `windowMs`, shorter than the call's window, counts it per its own window. */
export interface ManyItem {
  key: string;
  limit: number;
  windowMs?: number;
  /**
   * The name of the item's first-refusal mark: the first refusal of each mark in the call's window is
   * reported as first, so one bucket's refusals never hide another's. Without it the key is the mark.
   */
  mark?: string;
}

export class RateLimiter extends DurableObject<LinkEnv> {
  /** The current window's count. Memory-only scopes (IP) live here and nowhere else (never stored). */
  private window = -1;
  private count = 0;
  /** The stored key and window end of [count] (persisted scopes), to write it again after a cleanup. */
  private hitKey: string | undefined;
  private hitEnd = 0;
  /** The window whose refusal was already reported as the first (memory only). */
  private refusedWindow = -1;
  /** The marks of [hitMany] whose refusal in [manyWindow] was already reported as the first. */
  private refusedMarks = new Set<string>();
  /** The current window's counts of [hitMany] (one stored row per object and window). */
  private manyWindow = -1;
  private many: Record<string, number> = {};
  private manyKey: string | undefined;
  private manyEnd = 0;
  /** Counts not written yet, by storage key without its `rate:` prefix, and the end of the latest window among them. */
  private dirty = new Map<string, unknown>();
  private dirtyEnd = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  /** The flush period the object's callers asked (an object holds one kind of bucket), for counts written again. */
  private flushMs = RATE_FLUSH_MS;
  /** Rows this object writes, summed in the isolate and handed to the global budget. */
  private readonly rows = new RowsTally(this.ctx, this.env);

  /**
   * Counts `cost` hits (one by default) in the window of `windowMs`; a call whose cost would pass `limit` is refused and
   * counts nothing. `persist` keeps the count in storage under `rate:<scope>:<window>` so it survives
   * eviction; it is false for IP-keyed scopes, which are never stored. A cost above 1 meters rows read.
   * `settle` adds `cost` whatever the count, for rows a call has already read: the bucket's next call is then
   * refused, so one call can pass the limit by its own rows only.
   */
  async hit(
    scope: string,
    limit: number,
    windowMs: number,
    persist: boolean,
    cost = 1,
    settle = false,
    flushMs = RATE_FLUSH_MS,
  ): Promise<HitResult> {
    this.rows.request();
    const now = Date.now();
    const window = Math.floor(now / windowMs);
    const end = (window + 1) * windowMs;
    if (window !== this.window) {
      this.window = window;
      this.count = persist ? ((await this.ctx.storage.get<number>(`rate:${scope}:${window}`)) ?? 0) : 0;
    }
    if (!settle && this.count + cost > limit) {
      const firstRefusal = this.refusedWindow !== window;
      this.refusedWindow = window;
      return { ok: false, retryAfterMs: end - now, firstRefusal };
    }
    this.count += cost;
    if (persist) {
      this.hitKey = `rate:${scope}:${window}`;
      this.hitEnd = end;
      this.markDirty(this.hitKey, this.count, end, flushMs);
      this.flushMs = flushMs;
    }
    return { ok: true, retryAfterMs: 0 };
  }

  /**
   * One call that counts several buckets of one subject together: every `key` must stay
   * at or under its `limit`, else nothing is counted and the call is refused; when allowed every key gains one and the
   * counts are kept as one storage row, `rate:<scope>:<window>`. An item with its own shorter `windowMs` is counted
   * under `<key>@<its window>`; its earlier windows are dropped from the row.
   */
  async hitMany(scope: string, windowMs: number, items: ManyItem[], flushMs = RATE_FLUSH_MS): Promise<HitResult> {
    this.rows.request();
    const now = Date.now();
    const window = Math.floor(now / windowMs);
    const end = (window + 1) * windowMs;
    if (window !== this.manyWindow) {
      this.manyWindow = window;
      this.refusedMarks.clear();
      // A count stored by `hit` before the object moved to `hitMany` (heads) is a plain number;
      // it is read as the count of the object's own bucket (`a`), never as an object to write into.
      const stored = await this.ctx.storage.get<Record<string, number> | number>(`rate:${scope}:${window}`);
      this.many = typeof stored === "number" ? { a: stored } : typeof stored === "object" && stored !== null ? { ...stored } : {};
    }
    const keyOf = (i: ManyItem): string => (i.windowMs === undefined ? i.key : `${i.key}@${Math.floor(now / i.windowMs)}`);
    const refused = items.find((i) => (this.many[keyOf(i)] ?? 0) + 1 > i.limit);
    if (refused !== undefined) {
      const mark = refused.mark ?? refused.key;
      const firstRefusal = !this.refusedMarks.has(mark);
      this.refusedMarks.add(mark);
      const itemEnd = refused.windowMs === undefined ? end : (Math.floor(now / refused.windowMs) + 1) * refused.windowMs;
      return { ok: false, retryAfterMs: Math.min(end, itemEnd) - now, firstRefusal, refusedKey: refused.key };
    }
    for (const i of items) {
      const key = keyOf(i);
      if (i.windowMs !== undefined) {
        for (const old of Object.keys(this.many)) {
          if (old !== key && old.startsWith(`${i.key}@`)) {
            delete this.many[old];
          }
        }
      }
      this.many[key] = (this.many[key] ?? 0) + 1;
    }
    this.manyKey = `rate:${scope}:${window}`;
    this.manyEnd = end;
    this.markDirty(this.manyKey, { ...this.many }, end, flushMs);
    this.flushMs = flushMs;
    return { ok: true, retryAfterMs: 0 };
  }

  /** Writes every count not written yet, now (the timer's work; the tests call it before they read storage). */
  /** The call from outside, counted as a request; the object's own calls use [flushNow]. */
  async flush(): Promise<void> {
    this.rows.request();
    return this.flushNow();
  }

  private async flushNow(): Promise<void> {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.dirty.size === 0) {
      return;
    }
    const entries = [...this.dirty];
    const end = this.dirtyEnd;
    this.dirty.clear();
    // One row per changed count; the writes of one flush commit together (the object's output gate).
    for (const [rest, value] of entries) {
      await this.ctx.storage.put(`rate:${rest}`, value);
    }
    this.rows.add(entries.length);
    // One cleanup alarm, at the end of the UTC day the window ends in: an hourly scope's windows of a day go together,
    // so a window costs no alarm of its own.
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Math.ceil(end / DAY_MS) * DAY_MS);
      this.rows.add(1);
    }
  }

  private markDirty(key: string, value: unknown, end: number, flushMs = this.flushMs): void {
    this.dirty.set(key.slice("rate:".length), value);
    this.dirtyEnd = Math.max(this.dirtyEnd, end);
    if (this.flushTimer === undefined) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        this.ctx.waitUntil(this.flushNow());
      }, flushMs);
    }
  }

  /** Every stored counter goes; a count in memory whose window has not ended is written again (with a new alarm). */
  override async alarm(): Promise<void> {
    this.rows.request();
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.dirty.clear();
    // The fired alarm and every key it deletes are rows written.
    this.rows.add(1 + (await this.ctx.storage.list({ prefix: "rate:" })).size);
    await this.ctx.storage.deleteAll();
    const now = Date.now();
    if (this.hitKey !== undefined && this.hitEnd > now) {
      this.markDirty(this.hitKey, this.count, this.hitEnd);
    }
    if (this.manyKey !== undefined && this.manyEnd > now) {
      this.markDirty(this.manyKey, { ...this.many }, this.manyEnd);
    }
  }
}
