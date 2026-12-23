// Link counters in `usage_daily`: numbers per UTC day, no account, device or room. The hourly quota
// watch reads `relay_seconds` and `relay_bytes` from here.
import { utcDay } from "../day";

export type LinkMetric = "relay_bytes" | "relay_seconds" | "relay_tickets" | "pairings" | "connection_attempts";

/** `POST /v1/purchases/verify`'s `429` answers per limiter scope (`limited_verifyIp48`, ...), read by the weekly check. */
export type LimitMetric = `limited_${string}`;

/** Adds to today's counters in one D1 batch; zero amounts are skipped. */
export async function addUsage(db: D1Database, amounts: Partial<Record<LinkMetric | LimitMetric, number>>, now = Date.now()): Promise<void> {
  const day = utcDay(now);
  const statements = Object.entries(amounts)
    .filter(([, value]) => value !== undefined && value > 0)
    .map(([metric, value]) =>
      db
        .prepare(
          "INSERT INTO usage_daily (day, metric, value) VALUES (?, ?, ?) " +
            "ON CONFLICT (day, metric) DO UPDATE SET value = value + excluded.value",
        )
        .bind(day, metric, Math.round(value as number)),
    );
  if (statements.length > 0) {
    await db.batch(statements);
  }
}
