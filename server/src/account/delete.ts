// `DELETE /v1/account`. Every
// row of the account goes in one D1 batch, at once; a `deletions` job keeps only what the hourly Cron needs to delete
// the Firebase Auth user (deletion-jobs.ts). Then the account's signalling rooms close their sockets.
import type { Context, Hono } from "hono";
import type { AppEnv } from "../app";
import { verifyAppCheckToken } from "../auth/firebase";
import { accountOf, requireAccountSession } from "../auth/middleware";
import { blobBytes, type D1Blob } from "../crypto/encoding";
import { requireKeyring } from "../crypto/keyring";
import { seal, unseal } from "../crypto/seal";
import type { Env } from "../env";
import { must, readObject } from "../http/body";
import { ApiError } from "../http/errors";
import { newId } from "../http/ids";
import { logEvent } from "../log/redact";
import { storedTag } from "./google-id";

/** "Recent sign-in" for `DELETE /v1/account`: the session's Firebase `auth_time` within the last 5 minutes. */
export const RECENT_SIGN_IN_S = 300;
/** Seconds of clock difference allowed between Google and Cloudflare on `auth_time`. */
const SKEW_S = 5;

/** What the rooms need to know about a deleted account. */
export interface DeletedAccount {
  accountId: string;
  /** Every device the account had, listed or not. */
  deviceIds: string[];
  /** Shares the account owned: their rooms end for everyone. */
  ownedShares: string[];
  /** Shares of other accounts it had joined: only its own sockets leave those rooms. */
  joinedShares: string[];
}

/** Tells the account's signalling rooms (the entry's Link bindings); an entry without Link rooms passes none. */
export type RoomNotifier<B extends Env> = (env: B, gone: DeletedAccount) => Promise<void>;

interface AccountRow {
  fuid_hash: string;
  fuid_sealed: D1Blob;
}

/**
 * Deletes every row of the account in one batch and answers what its rooms must close. `gid` is the Google identity tag
 * to keep on the live purchases the deletion unlinks (`storedTag`); none when the session carries none.
 */
export async function deleteAccountRows(env: Env, accountId: string, now: number, gid: string | null = null): Promise<DeletedAccount> {
  const db = env.DB;
  const sealKeys = requireKeyring(env.SEAL_KEY, "SEAL_KEY");
  const [account, devices, owned, joined] = await db.batch([
    db.prepare("SELECT fuid_hash, fuid_sealed FROM accounts WHERE account_id = ?").bind(accountId),
    db.prepare("SELECT device_id FROM devices WHERE account_id = ?").bind(accountId),
    db.prepare("SELECT share_id FROM shares WHERE owner_account_id = ?").bind(accountId),
    db
      .prepare("SELECT DISTINCT m.share_id FROM share_members m JOIN shares s ON s.share_id = m.share_id WHERE m.account_id = ? AND s.owner_account_id <> ?")
      .bind(accountId, accountId),
  ]);
  const row = (account?.results as AccountRow[] | undefined)?.[0];
  if (row === undefined) {
    throw new ApiError("account_deleted");
  }
  // The Firebase UID moves from the account row's seal to the job's: same key ring, bound to the job's own row.
  const uid = await unseal(sealKeys, "accounts.fuid_sealed", accountId, blobBytes(row.fuid_sealed));
  if (uid === null) {
    logEvent("config_missing", { code: "seal_key_open" });
    throw new ApiError("internal");
  }
  const jobId = newId();
  const sealed = await seal(sealKeys, "deletions.fuid_sealed", jobId, uid);
  await db.batch([
    db
      // A new deletion of a Google account whose earlier job is still waiting (parked) restarts
      // that job fresh, re-sealed under today's key, so `POST /v1/account/session` refuses it again and the Cron tries it first.
      .prepare(
        "INSERT INTO deletions (job_id, fuid_hash, fuid_sealed, requested_at) VALUES (?, ?, ?, ?) ON CONFLICT (fuid_hash) DO UPDATE SET " +
          "job_id = excluded.job_id, fuid_sealed = excluded.fuid_sealed, requested_at = excluded.requested_at, attempts = 0, last_error = NULL",
      )
      .bind(jobId, row.fuid_hash, sealed, now),
    // `POST /v1/account/session` refuses ID tokens issued before this time for 24 h, after the job row is gone.
    db
      .prepare("INSERT INTO deletion_markers (fuid_hash, deleted_at) VALUES (?, ?) ON CONFLICT (fuid_hash) DO UPDATE SET deleted_at = excluded.deleted_at")
      .bind(row.fuid_hash, now),
    // The row keeps only the deleted account's keyed Google identity tag (never the account ID,
    // an email, the UID or the Google ID), so a purchase bought while signed in links again when the same Google
    // account signs in later. Not `fuid_hash`: the Cron deletes the Firebase user, so a later sign-in has a new Firebase
    // UID. An ended row (expired, revoked) grants nothing and keeps no tag.
    db
      .prepare("UPDATE purchases SET account_id = NULL, owner_gid_hash = CASE WHEN play_state IN ('expired', 'revoked') THEN NULL ELSE ? END WHERE account_id = ?")
      .bind(gid, accountId),
    db
      .prepare("DELETE FROM share_members WHERE account_id = ? OR share_id IN (SELECT share_id FROM shares WHERE owner_account_id = ?)")
      .bind(accountId, accountId),
    db.prepare("DELETE FROM shares WHERE owner_account_id = ?").bind(accountId),
    db
      .prepare("DELETE FROM push_tokens WHERE account_id = ? OR device_id IN (SELECT device_id FROM devices WHERE account_id = ?)")
      .bind(accountId, accountId),
    db.prepare("DELETE FROM device_lists WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM devices WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM accounts WHERE account_id = ?").bind(accountId),
  ]);
  return {
    accountId,
    deviceIds: (devices?.results as { device_id: string }[]).map((d) => d.device_id),
    ownedShares: (owned?.results as { share_id: string }[]).map((s) => s.share_id),
    joinedShares: (joined?.results as { share_id: string }[]).map((s) => s.share_id),
  };
}

async function deleteRoute(c: Context<AppEnv>, notify: (gone: DeletedAccount) => Promise<void>): Promise<Response> {
  const session = accountOf(c);
  // The app attests itself; the web page cannot and proves the owner by the fresh sign-in alone.
  if (session.cli === undefined) {
    await verifyAppCheckToken(c.env, c.req.header("X-Firebase-AppCheck"));
  }
  const body = await readObject(c);
  must(body.confirm === "DELETE" && Object.keys(body).length === 1);
  const nowS = Math.floor(Date.now() / 1000);
  if (session.at < nowS - RECENT_SIGN_IN_S || session.at > nowS + SKEW_S) {
    throw new ApiError("reauth_required");
  }
  // A session issued before the `gid` claim existed (sessions last 1 h) stores no
  // tag, so that deletion's purchases never link again.
  const gone = await deleteAccountRows(c.env, session.accountId, Date.now(), storedTag(session.gid));
  try {
    await notify(gone);
  } catch {
    // The rows are gone already, so every token and join is refused from now on; open sockets end at their token's
    // expiry and relays at their next tick. The answer stays a success.
    logEvent("rooms_not_told", { code: "account_deleted" });
  }
  return new Response(null, { status: 204 });
}

/**
 * `DELETE /v1/account` on an entry's app. The app's session (with App Check) and the web page's are accepted; the connector's is
 * not. A repeat after success answers `410 account_deleted` because the account row is gone.
 */
export function accountDeletionRoutes<B extends Env>(app: Hono<AppEnv<B>>, notify: RoomNotifier<B>): void {
  app.delete("/v1/account", requireAccountSession({ allow: ["web"] }), (c) =>
    // The route reads only the base bindings; the notifier gets the entry's own.
    deleteRoute(c as unknown as Context<AppEnv>, (gone) => notify(c.env as B, gone)),
  );
}
