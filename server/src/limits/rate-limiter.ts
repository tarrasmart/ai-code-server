// Fixed-window counters for the hourly limits of (counters in Durable Objects where the Workers
// rate-limiting binding, whose windows are 10 or 60 s, cannot express the limit). One object per scope and subject.
import { DurableObject } from "cloudflare:workers";

export interface HitResult {
  ok: boolean;
  /** Milliseconds until the window ends; 0 when allowed. */
  retryAfterMs: number;
}

export class RateLimiter extends DurableObject {
  /** The current window's count. Memory-only scopes (IP) live here and nowhere else (never stored). */
  private window = -1;
  private count = 0;

  /**
   * Counts one hit in the window of `windowMs`. `persist` keeps the count in storage under `rate:<scope>:<window>`
   * So it survives eviction; it is false for IP-keyed scopes, which are never stored.
   */
  async hit(scope: string, limit: number, windowMs: number, persist: boolean): Promise<HitResult> {
    const now = Date.now();
    const window = Math.floor(now / windowMs);
    const end = (window + 1) * windowMs;
    if (window !== this.window) {
      this.window = window;
      this.count = persist ? ((await this.ctx.storage.get<number>(`rate:${scope}:${window}`)) ?? 0) : 0;
    }
    if (this.count >= limit) {
      return { ok: false, retryAfterMs: end - now };
    }
    this.count += 1;
    if (persist) {
      await this.ctx.storage.put(`rate:${scope}:${window}`, this.count);
      if ((await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(end);
      }
    }
    return { ok: true, retryAfterMs: 0 };
  }

  /** At the window's end every stored counter goes. */
  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
