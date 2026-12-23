// Free-tier use from the Cloudflare GraphQL Analytics API: one subrequest per Cron run, with a
// read-only Analytics token. Without the token or account tag the watch runs on the D1 counters alone.
import type { Env } from "../env";
import { DO_GB_PER_OBJECT } from "./caps";

export const GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";

export const USAGE_QUERY = `query Usage($account: string!, $date: Date!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      workersInvocationsAdaptive(limit: 10000, filter: { date: $date }) { sum { requests } }
      durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: { date: $date }) { sum { requests } }
      durableObjectsPeriodicGroups(limit: 10000, filter: { date: $date }) { sum { activeTime } }
      d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date: $date }) { sum { rowsRead rowsWritten } }
      d1StorageAdaptiveGroups(limit: 10000, filter: { date: $date }) { max { databaseSizeBytes } }
    }
  }
}`;

export type Usage = Partial<Record<string, number>>;

function groups(account: Record<string, unknown>, name: string): Record<string, Record<string, unknown>>[] {
  const value = account[name];
  return Array.isArray(value) ? (value as Record<string, Record<string, unknown>>[]) : [];
}

function total(rows: Record<string, Record<string, unknown>>[], part: "sum" | "max", field: string, combine: "sum" | "max"): number {
  let out = 0;
  for (const row of rows) {
    const v = row[part]?.[field];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      out = combine === "sum" ? out + v : Math.max(out, v);
    }
  }
  return Math.round(out);
}

/** Today's use, or null when the API is not configured or did not answer usably. */
export async function fetchUsage(env: Env, day: string): Promise<Usage | null> {
  const account = env.CF_ACCOUNT_ID;
  const token = env.CF_ANALYTICS_TOKEN;
  if (account === undefined || token === undefined || !/^[0-9a-f]{32}$/.test(account) || token.length === 0) {
    return null;
  }
  try {
    const res = await fetch(GRAPHQL_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: USAGE_QUERY, variables: { account, date: day } }),
    });
    if (!res.ok) {
      return null;
    }
    const body = (await res.json()) as { data?: { viewer?: { accounts?: Record<string, unknown>[] } }; errors?: unknown[] };
    const acc = body.data?.viewer?.accounts?.[0];
    if (acc === undefined || (Array.isArray(body.errors) && body.errors.length > 0)) {
      return null;
    }
    const activeMicros = total(groups(acc, "durableObjectsPeriodicGroups"), "sum", "activeTime", "sum");
    return {
      workers_requests: total(groups(acc, "workersInvocationsAdaptive"), "sum", "requests", "sum"),
      do_requests: total(groups(acc, "durableObjectsInvocationsAdaptiveGroups"), "sum", "requests", "sum"),
      do_gb_s: Math.round((activeMicros / 1_000_000) * DO_GB_PER_OBJECT),
      d1_rows_read: total(groups(acc, "d1AnalyticsAdaptiveGroups"), "sum", "rowsRead", "sum"),
      d1_rows_written: total(groups(acc, "d1AnalyticsAdaptiveGroups"), "sum", "rowsWritten", "sum"),
      d1_storage_bytes: total(groups(acc, "d1StorageAdaptiveGroups"), "max", "databaseSizeBytes", "max"),
    };
  } catch {
    return null;
  }
}
