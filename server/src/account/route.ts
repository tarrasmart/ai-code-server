// `POST /v1/account/session`, for the app, the desktop connector and the web
// deletion page. `GET /v1/account/export` (export) is in export.ts, `DELETE /v1/account` (delete) in delete.ts.
import type { Hono } from "hono";
import type { AppEnv } from "../app";
import { verifyAppCheckToken, verifyFirebaseIdToken } from "../auth/firebase";
import { bearer, type SessionClient, signAccountSession } from "../auth/tokens";
import { concat, sha256, toBase64Url, utf8 } from "../crypto/encoding";
import { requireKeyring } from "../crypto/keyring";
import { googleIdClaim } from "./google-id";
import { DELETION_BLOCKS_MS } from "./deletion-jobs";
import { seal } from "../crypto/seal";
import { utcDay } from "../day";
import { must, readObject } from "../http/body";
import { ApiError } from "../http/errors";
import { newId } from "../http/ids";
import { json } from "../http/json";
import { limitByIp, limitSessionAccount } from "../limits/limits";
import { logEvent } from "../log/redact";

const INSTALL_HASH = /^[A-Za-z0-9_-]{16,64}$/;

/** `accounts.fuid_hash`: base64url SHA-256("tarra-code/fuid/v1" || Firebase sub). */
export async function fuidHash(uid: string): Promise<string> {
  return toBase64Url(await sha256(concat(utf8("tarra-code/fuid/v1"), utf8(uid))));
}

export function accountRoutes(app: Hono<AppEnv>): void {
  app.post("/v1/account/session", async (c) => {
    const body = await readObject(c, { allowEmpty: true });
    must(body.installHash === undefined || (typeof body.installHash === "string" && INSTALL_HASH.test(body.installHash)));
    must(body.client === undefined || body.client === "connector" || body.client === "app" || body.client === "web");
    const client: SessionClient | undefined = body.client === "connector" || body.client === "web" ? body.client : undefined;

    await limitByIp(c.env, client === "connector" ? "sessionConnector" : client === "web" ? "sessionWeb" : "session", c.req.raw);
    const sealKeys = requireKeyring(c.env.SEAL_KEY, "SEAL_KEY");
    const identity = await verifyFirebaseIdToken(c.env, bearer(c.req.header("Authorization")));
    // The connector and the web page cannot attest an app; their sessions open only `POST /v1/devices/register`, `GET /v1/account/export` and `DELETE /v1/account`.
    if (client === undefined) {
      await verifyAppCheckToken(c.env, c.req.header("X-Firebase-AppCheck"));
    }

    const fuid = await fuidHash(identity.uid);
    // Per Google account, every client together, only once the tokens verified.
    await limitSessionAccount(c.env, fuid);
    const db = c.env.DB;
    // Only while the deletion job is fresh; a job Google keeps failing on is still retried by
    // the Cron, but no longer locks this Google account out of AI Code for ever.
    const deleting = await db
      .prepare("SELECT 1 AS present FROM deletions WHERE fuid_hash = ? AND requested_at > ?")
      .bind(fuid, Date.now() - DELETION_BLOCKS_MS)
      .first();
    if (deleting !== null) {
      throw new ApiError("account_deleted");
    }
    // The job row goes once the Firebase user is gone, but a token minted before the deletion is
    // still valid for up to an hour; it must not create the account again. Kept 24 h (deletion-jobs.ts).
    const marker = await db.prepare("SELECT deleted_at FROM deletion_markers WHERE fuid_hash = ?").bind(fuid).first<{ deleted_at: number }>();
    if (marker !== null && identity.issuedAt * 1000 <= marker.deleted_at) {
      throw new ApiError("account_deleted");
    }

    const now = Date.now();
    const today = utcDay(now);
    let created = false;
    let row = await db
      .prepare("SELECT account_id, last_seen_day FROM accounts WHERE fuid_hash = ?")
      .bind(fuid)
      .first<{ account_id: string; last_seen_day: string }>();
    if (row === null && client !== undefined) {
      // Only the app, attested by App Check, creates an account. The web page exports and deletes; the
      // connector joins an account an app already made, so neither inserts a row without App Check.
      throw new ApiError("not_found");
    }
    if (row === null) {
      // A deletion job older than DELETION_BLOCKS_MS for this Firebase user (a fresh one refused
      // above) would later delete the Firebase user this new account signs in with; the person came back, so the job
      // is superseded and dropped, logged and counted (`usage_daily` `deletion_jobs_superseded`).
      const superseded = await db.prepare("DELETE FROM deletions WHERE fuid_hash = ?").bind(fuid).run();
      if (superseded.meta.changes > 0) {
        logEvent("deletion_job_superseded", { count: superseded.meta.changes });
        await db
          .prepare(
            "INSERT INTO usage_daily (day, metric, value) VALUES (?, 'deletion_jobs_superseded', ?) " +
              "ON CONFLICT (day, metric) DO UPDATE SET value = value + excluded.value",
          )
          .bind(today, superseded.meta.changes)
          .run();
      }
      const accountId = newId();
      const sealed = await seal(sealKeys, "accounts.fuid_sealed", accountId, utf8(identity.uid));
      const insert = await db
        .prepare(
          "INSERT INTO accounts (account_id, fuid_hash, fuid_sealed, created_day, last_seen_day) VALUES (?, ?, ?, ?, ?) " +
            "ON CONFLICT (fuid_hash) DO NOTHING",
        )
        .bind(accountId, fuid, sealed, today, today)
        .run();
      created = insert.meta.changes === 1;
      row = await db
        .prepare("SELECT account_id, last_seen_day FROM accounts WHERE fuid_hash = ?")
        .bind(fuid)
        .first<{ account_id: string; last_seen_day: string }>();
      if (row === null) {
        throw new ApiError("internal");
      }
    } else if (row.last_seen_day !== today) {
      await db.prepare("UPDATE accounts SET last_seen_day = ? WHERE account_id = ?").bind(today, row.account_id).run();
    }

    const session = await signAccountSession(c.env, {
      accountId: row.account_id,
      fuid,
      ...(identity.googleId !== undefined ? { gid: await googleIdClaim(sealKeys, identity.googleId) } : {}),
      at: identity.authTime,
      ...(client !== undefined ? { cli: client } : {}),
      ...(identity.email !== undefined ? { email: identity.email } : {}),
      ...(identity.name !== undefined ? { name: identity.name } : {}),
    });
    return json({
      accountSession: session.token,
      expiresAt: session.expiresAt,
      accountId: row.account_id,
      created,
      deletionPending: false,
    });
  });
}
