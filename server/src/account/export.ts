// `GET /v1/account/export`. Every row the server holds about the account, read in
// one D1 batch so the file is one consistent moment. Secrets are named only as present: never a purchase token, a push
// token value, a Firebase UID or its sealed copy. D1 has no content column, so the file has none either.
import type { Hono } from "hono";
import type { AppEnv } from "../app";
import { accountOf, requireAccountSession } from "../auth/middleware";
import { blobBytes, type D1Blob, toBase64Url } from "../crypto/encoding";
import { ApiError } from "../http/errors";
import { limitExport } from "../limits/limits";
import { utcDay } from "../day";
import type { LinkEnv } from "../env";
import { json } from "../http/json";
import type { RelayDay } from "../link/signal-room";

/** The last line of every export (`plan_export_note`). */
export const EXPORT_FOOTER = "Your projects, sessions and keys are not on Tarrasmart's servers. Back them up in the app.";
const SIGN_IN_NOTE = "Name, email and photo are held by Firebase Authentication for sign-in.";

interface AccountRow {
  account_id: string;
  created_day: string;
  last_seen_day: string;
  reset_at: number | null;
  list_chain: number;
  list_head: number;
}

interface DeviceRow {
  device_id: string;
  kind: string;
  client: string;
  status: string;
  identity_key: D1Blob;
  noise_key: D1Blob;
  noise_not_after: number;
  proto_major: number;
  proto_minor: number;
  added_at: number;
  last_used_at: number | null;
  removed_at: number | null;
  push: number;
  paid: number;
  has_sig: number;
}

interface ListRow {
  chain: number;
  version: number;
  op: string;
  signer: string | null;
  created_at: number;
}

interface ShareRow {
  share_id: string;
  owner_device_id: string;
  role: string;
  state: string;
  created_at: number;
  expires_at: number;
  extended: number;
  members: number;
}

interface MembershipRow {
  share_id: string;
  device_id: string;
  state: string;
  requested_at: number;
  allowed_at: number | null;
  lapses_at: number | null;
}

interface PurchaseRow {
  product_id: string;
  base_plan: string | null;
  offer: string | null;
  plan: string;
  source: string;
  play_state: string;
  period_end: number | null;
  checked_at: number;
  created_at: number;
  trial: number;
  renewal_stop: number;
}

/**
 * The most rows each list of the export reads, above anything an account can hold under its
 * caps (100 device rows, 20 shares, the purchases of one Google account), so one call reads a bounded number of rows.
 * The device-list history keeps its newest entries when an account holds more.
 */
export const EXPORT_ROWS = 200;
export const EXPORT_LIST_ENTRIES = 2000;

/** The export document of `accountId`, or null when the account row is gone. */
export async function exportAccount(db: D1Database, accountId: string, now: number, relay: Record<string, RelayDay> = {}): Promise<Record<string, unknown> | null> {
  const [account, devices, list, shares, memberships, purchases] = await db.batch([
    db.prepare("SELECT account_id, created_day, last_seen_day, reset_at, list_chain, list_head FROM accounts WHERE account_id = ?").bind(accountId),
    db
      .prepare(
        "SELECT d.device_id, d.kind, d.client, d.status, d.identity_key, d.noise_key, d.noise_not_after, d.proto_major, d.proto_minor, " +
          "d.added_at, d.last_used_at, d.removed_at, EXISTS (SELECT 1 FROM push_tokens p WHERE p.device_id = d.device_id) AS push, " +
          "d.paid_token_hash IS NOT NULL AS paid, length(d.noise_key_sig) > 0 AS has_sig " +
          "FROM devices d WHERE d.account_id = ? ORDER BY d.added_at, d.device_id LIMIT ?",
      )
      .bind(accountId, EXPORT_ROWS),
    db
      .prepare(
        "SELECT chain, version, op, signer, created_at FROM (SELECT chain, version, op, signer, created_at FROM device_lists " +
          "WHERE account_id = ? ORDER BY chain DESC, version DESC LIMIT ?) ORDER BY chain, version",
      )
      .bind(accountId, EXPORT_LIST_ENTRIES),
    db
      .prepare(
        "SELECT s.share_id, s.owner_device_id, s.role, s.state, s.created_at, s.expires_at, s.extended, " +
          "(SELECT COUNT(*) FROM share_members m WHERE m.share_id = s.share_id) AS members " +
          "FROM shares s WHERE s.owner_account_id = ? ORDER BY s.created_at, s.share_id LIMIT ?",
      )
      .bind(accountId, EXPORT_ROWS),
    db
      .prepare(
        "SELECT share_id, device_id, CASE WHEN state = 'requested' AND lapses_at IS NULL THEN 'denied' ELSE state END AS state, " +
          "requested_at, allowed_at, lapses_at FROM share_members WHERE account_id = ? " +
          "ORDER BY requested_at, share_id LIMIT ?",
      )
      .bind(accountId, EXPORT_ROWS),
    db
      .prepare(
        "SELECT product_id, base_plan, offer, plan, source, play_state, period_end, checked_at, created_at, trial, renewal_stop_for IS NOT NULL AS renewal_stop FROM purchases " +
          "WHERE account_id = ? ORDER BY created_at LIMIT ?",
      )
      .bind(accountId, EXPORT_ROWS),
  ]);
  const row = (account?.results as AccountRow[] | undefined)?.[0];
  if (row === undefined) {
    return null;
  }
  return {
    exportedAt: now,
    account: { accountId: row.account_id, createdDay: row.created_day, lastSeenDay: row.last_seen_day },
    signIn: { provider: "google.com", note: SIGN_IN_NOTE },
    devices: (devices?.results as DeviceRow[]).map((d) => ({
      deviceId: d.device_id,
      kind: d.kind,
      client: d.client,
      status: d.status,
      identityKey: toBase64Url(blobBytes(d.identity_key)),
      noiseKey: toBase64Url(blobBytes(d.noise_key)),
      noiseKeyNotAfter: d.noise_not_after,
      protocol: { major: d.proto_major, minor: d.proto_minor },
      addedAt: d.added_at,
      lastUsedAt: d.last_used_at,
      removedAt: d.removed_at,
      pushToken: d.push === 1,
      // Whether this phone verified one of the account's purchases on its own Google account (no hash).
      ownPurchase: d.paid === 1,
      // The key signature is stored; its bytes are not copied.
      keySignaturePresent: d.has_sig === 1,
    })),
    deviceList: {
      chain: row.list_chain,
      version: row.list_head,
      entries: (list?.results as ListRow[]).map((e) => ({
        chain: e.chain,
        version: e.version,
        op: e.op,
        signer: e.signer,
        createdAt: e.created_at,
      })),
    },
    shares: (shares?.results as ShareRow[]).map((s) => ({
      shareId: s.share_id,
      deviceId: s.owner_device_id,
      role: s.role,
      state: s.state,
      createdAt: s.created_at,
      expiresAt: s.expires_at,
      extended: s.extended === 1,
      members: s.members,
    })),
    sharesJoined: (memberships?.results as MembershipRow[]).map((m) => ({
      shareId: m.share_id,
      deviceId: m.device_id,
      state: m.state,
      requestedAt: m.requested_at,
      allowedAt: m.allowed_at,
      lapsesAt: m.lapses_at,
    })),
    purchases: (purchases?.results as PurchaseRow[]).map((p) => ({
      productId: p.product_id,
      basePlan: p.base_plan,
      offer: p.offer,
      plan: p.plan,
      source: p.source,
      state: p.play_state,
      expiresAt: p.period_end,
      checkedAt: p.checked_at,
      createdAt: p.created_at,
      trial: p.trial === 1,
      renewalStopPending: p.renewal_stop === 1,
      linked: true,
    })),
    // Relay minutes and bytes of the account room, today and yesterday (the only days it keeps).
    relay,
    // Each device-list entry also holds an encrypted device name and a signature; they are stored, not copied.
    deviceListEntriesEncrypted: true,
    resetPending: row.reset_at,
    footer: EXPORT_FOOTER,
  };
}

export function exportRoutes(app: Hono<AppEnv>): void {
  // `GET /v1/account/export`. The app's session and the web page's (the same export after Google sign-in on the web).
  app.get("/v1/account/export", requireAccountSession({ allow: ["web"] }), async (c) => {
    const { accountId } = accountOf(c);
    // 3 exports a UTC day per account, before anything is read.
    await limitExport(c.env, accountId);
    const now = Date.now();
    // Entries without Link (no SIGNAL_ROOM binding) have no relay totals to show.
    const rooms = (c.env as Partial<LinkEnv>).SIGNAL_ROOM;
    const relay: Record<string, RelayDay> = {};
    if (rooms !== undefined) {
      const room = rooms.get(rooms.idFromName(`account:${accountId}`));
      for (const day of [utcDay(now), utcDay(now - 86_400_000)]) {
        relay[day] = await room.relayUsage(day);
      }
    }
    const doc = await exportAccount(c.env.DB, accountId, now, relay);
    if (doc === null) {
      throw new ApiError("account_deleted");
    }
    return json(doc, 200, { "Cache-Control": "no-store" });
  });
}
