// The hourly Cron's deletion jobs: for every `deletions` row, delete the Firebase
// Auth user through the Identity Toolkit API, then the row. A user that is already gone (the app or the web page
// deleted it right after `DELETE /v1/account`) counts as done. A failure adds one to `attempts` and keeps an error code only.
import { cronFailed } from "../quota/cron-failures";
import { blobBytes, type D1Blob } from "../crypto/encoding";
import { parseKeyring } from "../crypto/keyring";
import { unseal } from "../crypto/seal";
import type { Env } from "../env";
import { ServiceAccountAuth, ServiceAccountError } from "../google/service-account";
import { logEvent } from "../log/redact";
import { utcDay } from "../day";

/** Jobs per run: one Identity Toolkit call and one D1 write each, inside the 50 subrequests of a free invocation. */
export const DELETION_LIMIT = 10;
const SCOPE = "https://www.googleapis.com/auth/identitytoolkit";
const auth = new ServiceAccountAuth(SCOPE);

/** Tests: drop the cached key and token. */
export function resetDeletionAuth(): void {
  auth.clear();
}

export function deleteUserUrl(projectId: string): string {
  return `https://identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts:delete`;
}

interface JobRow {
  job_id: string;
  fuid_sealed: D1Blob;
}

type Outcome = "deleted" | "gone" | `http_${number}` | "network" | "unauthorized";

async function deleteUser(env: Env, projectId: string, uid: string, now: number): Promise<Outcome> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await auth.token(env.AUTH_SERVICE_ACCOUNT, now, attempt > 0);
    let res: Response;
    try {
      res = await fetch(deleteUserUrl(projectId), {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ localId: uid }),
      });
    } catch {
      return "network";
    }
    if (res.ok) {
      return "deleted";
    }
    const text = await res.text().catch(() => "");
    if (res.status === 400 && text.includes("USER_NOT_FOUND")) {
      return "gone";
    }
    if (res.status === 401 && attempt === 0) {
      continue;
    }
    return res.status === 401 ? "unauthorized" : `http_${res.status}`;
  }
  return "unauthorized";
}

/**
 * How long a `deletion_markers` row outlives the deletion: longer than any Firebase ID token (1 h)
 * minted before it, with a margin for a job that waits on Google.
 */
export const MARKER_KEEP_MS = 24 * 60 * 60 * 1000;

/**
 * A job that failed this many times for its own reason is parked: it no longer takes a place
 * among the jobs that run every hour, so a row-specific failure that never clears (a `seal` after a `SEAL_KEY` rotation
 * dropped its kid, a 4xx Google keeps answering) never holds back the jobs behind it. 24 failures is at least a day of
 * hourly tries. Parked jobs are tried again once a day, at [PARKED_HOUR] UTC, with the places left, and their number is
 * written to `usage_daily` (`deletion_jobs_parked`) every run for the weekly check (never silent).
 */
export const DELETION_PARK_AFTER = 24;
/** The UTC hour whose run also tries parked jobs, after the fresh ones. */
export const PARKED_HOUR = 4;
/**
 * `POST /v1/account/session` refuses a Google account while its deletion job is younger than this. An older job is
 * still retried, but no longer locks the person out of AI Code for ever.
 */
export const DELETION_BLOCKS_MS = 7 * 24 * 60 * 60 * 1000;

/** Stores today's count of parked deletion jobs (`usage_daily`). */
async function countParked(db: D1Database, now: number): Promise<void> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM deletions WHERE attempts >= ?").bind(DELETION_PARK_AFTER).first<{ n: number }>();
  const parked = row?.n ?? 0;
  await db
    .prepare("INSERT INTO usage_daily (day, metric, value) VALUES (?, 'deletion_jobs_parked', ?) ON CONFLICT (day, metric) DO UPDATE SET value = excluded.value")
    .bind(utcDay(now), parked)
    .run();
  if (parked > 0) {
    logEvent("deletion_jobs_parked", { count: parked });
  }
}

/**
 * Finishes due deletion jobs, fewest failures first and then oldest, at most [DELETION_LIMIT] a run; parked jobs only in
 * the [PARKED_HOUR] run, with the places left. Answers how many rows were finished.
 */
export async function runDeletionJobs(env: Env, now = Date.now()): Promise<number> {
  const db = env.DB;
  // A marker is dropped only once its job row is gone too, so a job that waits on Google keeps refusing old tokens.
  await db
    .prepare("DELETE FROM deletion_markers WHERE deleted_at < ? AND fuid_hash NOT IN (SELECT fuid_hash FROM deletions)")
    .bind(now - MARKER_KEEP_MS)
    .run();
  await countParked(db, now);
  const fresh = await db
    .prepare("SELECT job_id, fuid_sealed FROM deletions WHERE attempts < ? ORDER BY attempts, requested_at, job_id LIMIT ?")
    .bind(DELETION_PARK_AFTER, DELETION_LIMIT)
    .all<JobRow>();
  const jobs = fresh.results;
  if (jobs.length < DELETION_LIMIT && new Date(now).getUTCHours() === PARKED_HOUR) {
    const parked = await db
      .prepare("SELECT job_id, fuid_sealed FROM deletions WHERE attempts >= ? ORDER BY attempts, requested_at, job_id LIMIT ?")
      .bind(DELETION_PARK_AFTER, DELETION_LIMIT - jobs.length)
      .all<JobRow>();
    jobs.push(...parked.results);
  }
  if (jobs.length === 0) {
    return 0;
  }
  if (!ServiceAccountAuth.present(env.AUTH_SERVICE_ACCOUNT)) {
    logEvent("cron_skipped", { code: "auth_service_account" });
    // Deletions are waiting and none can run, so it is counted for the ops route.
    await cronFailed(db, "deletion_config");
    return 0;
  }
  const projectId = env.FIREBASE_PROJECT_ID ?? "";
  const sealKeys = parseKeyring(env.SEAL_KEY);
  if (!/^[a-z][a-z0-9-]{4,29}$/.test(projectId) || sealKeys === null) {
    logEvent("config_missing", { code: sealKeys === null ? "seal_key" : "firebase_project" });
    await cronFailed(db, "deletion_config");
    return 0;
  }
  let finished = 0;
  for (const job of jobs) {
    const uid = await unseal(sealKeys, "deletions.fuid_sealed", job.job_id, blobBytes(job.fuid_sealed));
    let outcome: Outcome | "seal" | "token";
    if (uid === null) {
      outcome = "seal";
    } else {
      try {
        outcome = await deleteUser(env, projectId, new TextDecoder().decode(uid), now);
      } catch (e) {
        outcome = e instanceof ServiceAccountError ? "token" : "network";
      }
    }
    if (outcome === "deleted" || outcome === "gone") {
      await db.prepare("DELETE FROM deletions WHERE job_id = ?").bind(job.job_id).run();
      finished += 1;
      continue;
    }
    // A credential or network failure is not this row's fault, so it never counts toward parking.
    const wide = outcome === "token" || outcome === "unauthorized" || outcome === "network";
    const failed = await db
      .prepare("UPDATE deletions SET attempts = attempts + ?, last_error = ? WHERE job_id = ? RETURNING attempts")
      .bind(wide ? 0 : 1, outcome, job.job_id)
      .first<{ attempts: number }>();
    logEvent("deletion_job_failed", { code: outcome });
    await cronFailed(db, "deletion_job", {}, `deletion_${outcome}`);
    if (!wide && failed?.attempts === DELETION_PARK_AFTER) {
      logEvent("deletion_job_parked", { code: outcome });
    }
    if (outcome === "token" || outcome === "unauthorized" || outcome === "network") {
      // The credential or Google is the problem, not this row: the rest wait for the next hour.
      break;
    }
  }
  return finished;
}
