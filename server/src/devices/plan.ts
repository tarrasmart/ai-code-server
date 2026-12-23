// The plan claim of a device token: from `purchases` at issue time. Play checks and Cron
// keep these rows current; this reads only what is stored.
import type { Plan } from "../auth/tokens";
import { blobBytes, type D1Blob } from "../crypto/encoding";
import { requireKeyring } from "../crypto/keyring";
import { unseal } from "../crypto/seal";
import { logEvent } from "../log/redact";

/** Play states that still grant the plan; `canceled` keeps it until `period_end`. */
export const LIVE_STATES = ["active", "trial", "grace", "canceled"] as const;

/**
 * A subscription whose stored period end passed keeps its plan this long while the server has not yet heard
 * Play's renewal. Play renews at the period end and this Worker learns it only by asking (no real-time notifications),
 * so without it a paying subscriber was Free from the period end until the next Cron re-check (10 to 70 minutes, a day
 * when Play answered a renewal not yet settled). Only states Play renews get it ([RENEWING_STATES]): a `canceled`
 * subscription is never renewed and ends at its period end. The bound is absolute, from the period end. An expired,
 * revoked, on-hold, paused or pending answer from Play ends the plan at once; Play not answering at all ends it when
 * this runs out.
 */
export const RENEWAL_GRACE_MS = 48 * 3_600_000;

/** Play states that renew at the period end, so they keep the plan for [RENEWAL_GRACE_MS] after it. */
export const RENEWING_STATES = ["active", "trial", "grace"] as const;

/** What the plan reads need of the Worker: the database, the seal keys and the environment name. */
export interface PlanEnv {
  DB: D1Database;
  SEAL_KEY?: string;
  ENVIRONMENT?: string;
}

/**
 * Only staging and dev keep seed rows (a `token_sealed` no key opens, written by hand to test Pro without
 * money). Anywhere else, including a Worker that does not know its environment, a row whose token cannot be
 * unsealed grants nothing: a seed that reached prod stays dead.
 */
export function keepsSeedRows(env: PlanEnv): boolean {
  return env.ENVIRONMENT === "staging" || env.ENVIRONMENT === "dev";
}

/**
 * The rows a plan may rest on: all of them where seed rows are kept, else those whose sealed token opens.
 *
 * Outside the seed environments a missing or malformed `SEAL_KEY` is a deployment fault, not a reason
 * to sign Free. Opening nothing would make `GET /v1/entitlement` sign `{plan: "free"}` and `POST /v1/device/token` a `free` claim for every paying
 * account, which each phone accepts as newer than its own statement. So it throws `500 internal` with one
 * `config_missing seal_key` line, as `POST /v1/purchases/verify` does, and phones keep their last state and offline grace. A row that does
 * not open under a valid key still grants nothing and is logged by code (`seal_open_failed`), so a
 * rotation that dropped a live key shows in the logs.
 */
export async function openable<T extends { token_hash: string; token_sealed: D1Blob }>(env: PlanEnv, rows: T[]): Promise<T[]> {
  if (keepsSeedRows(env) || rows.length === 0) {
    return rows;
  }
  const keys = requireKeyring(env.SEAL_KEY, "SEAL_KEY");
  const out: T[] = [];
  for (const row of rows) {
    if ((await unseal(keys, "purchases.token_sealed", row.token_hash, blobBytes(row.token_sealed))) !== null) {
      out.push(row);
    }
  }
  if (out.length < rows.length) {
    logEvent("seal_open_failed", { code: "purchase", count: rows.length - out.length });
  }
  return out;
}

interface LiveRow {
  token_hash: string;
  token_sealed: D1Blob;
  play_state: string;
  trial: number;
}

async function liveRows(env: PlanEnv, accountId: string, now: number): Promise<LiveRow[]> {
  const { results } = await env.DB
    .prepare(
      `SELECT token_hash, token_sealed, play_state, trial FROM purchases WHERE account_id = ? AND plan IN ('pro', 'founder') ` +
        `AND play_state IN (${LIVE_STATES.map(() => "?").join(", ")}) AND (period_end IS NULL OR period_end > ? ` +
        `OR (play_state IN (${RENEWING_STATES.map(() => "?").join(", ")}) AND period_end > ?)) ` +
        // A stored test Founder licence grants nothing outside staging and dev.
        "AND (? = 1 OR test = 0 OR plan <> 'founder')",
    )
    // A renewing subscription past its stored period end still grants inside the renewal grace, as `grants` does.
    // `openable` below runs after this, so a prod seed row never enters the grace.
    .bind(accountId, ...LIVE_STATES, now, ...RENEWING_STATES, now - RENEWAL_GRACE_MS, keepsSeedRows(env) ? 1 : 0)
    .all<LiveRow>();
  return openable(env, results);
}

export async function planFor(env: PlanEnv, accountId: string, now: number): Promise<Plan> {
  return (await liveRows(env, accountId, now)).length === 0 ? "free" : "pro";
}

/**
 * A trial account: its Pro rests only on purchases in the trial's free phase, so Link's
 * relay gives it half the daily allowance. A trial cancelled in Play (`canceled` until its end) is still one. A live
 * paid purchase or Founder beside it makes it a full account.
 */
export async function isTrial(env: PlanEnv, accountId: string, now: number): Promise<boolean> {
  const rows = await liveRows(env, accountId, now);
  const trial = rows.filter((r) => r.play_state === "trial" || r.trial === 1).length;
  return trial > 0 && trial === rows.length;
}
