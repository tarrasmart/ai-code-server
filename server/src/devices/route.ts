// `POST /v1/devices/register`, `POST /v1/device/challenge`, `POST /v1/device/token`, `GET /v1/devices` and `PUT /v1/devices/push`: registration, device tokens, the device-list read and the push token.
import type { Hono } from "hono";
import type { AppEnv } from "../app";
import { CHALLENGE_TTL_MS, DEVICE_TOKEN_CONTEXT, checkChallenge, makeChallenge } from "../auth/challenge";
import { accountOf, deviceOf, requireAccountSession, requireDeviceToken } from "../auth/middleware";
import { signDeviceToken } from "../auth/tokens";
import { signedMessage, verifyEd25519, verifySignedDocument } from "../crypto/ed25519";
import { type D1Blob, blobBytes, bytesOfLength, toBase64Url } from "../crypto/encoding";
import { requireKeyring } from "../crypto/keyring";
import { isObject, must, readObject } from "../http/body";
import { ApiError } from "../http/errors";
import { isId } from "../http/ids";
import { json } from "../http/json";
import { limitAccountReads, limitByIpAndDevice, limitPushWrites, limitRegister, limitVerifiedDevice } from "../limits/limits";
import { MAX_CHAIN_ENTRIES, MAX_DEVICES } from "./list";
import { claimPhonePlace } from "./phones";
import { REMOVED_PRUNE_MS, TOMBSTONE } from "./tombstone";
import { planFor } from "./plan";

/** Context of the Noise-key binding signature. */
export const BINDING_CONTEXT = "tarra-link/noise-binding/v1";
/**
 * Most non-removed device rows of one account; a new registration above it is `429 device_rows`. Guest
 * computers are not among them: no screen lists or removes them, so they have their own cap below.
 */
export const MAX_DEVICE_ROWS = 30;
/**
 * Most guest computers of one account: each "Make new keys" or reinstall of the connector adds one, and only
 * a phone's Link can list it. A new computer at the cap takes the place of the guest computer used longest ago that
 * holds no share, so an account never locks itself out; a computer on the Link (listed) is never touched.
 */
export const MAX_GUEST_COMPUTERS = 10;
/**
 * Most device rows of one account of any status, removed ones of the last 30 days included.
 * Older removed rows are tombstones ([MAX_TOMBSTONES] in phones.ts), not counted here and at most 50 an
 * account, so an account can never grow its rows (and the reads of every count over them) without bound; above it a
 * new registration is `429 device_rows`.
 */
export const MAX_ACCOUNT_ROWS = 100;
/** The rows [MAX_ACCOUNT_ROWS] counts (`?1` the account, `?2` the tombstone cutoff): every row but a tombstone. */
const ACCOUNT_ROWS = `account_id = ?1 AND NOT (${TOMBSTONE.replace("?1", "?2")})`;
/** The rows the 30 count: every non-removed row except guest computers. */
const COUNTED_ROWS = "account_id = ? AND status != 'removed' AND NOT (kind = 'computer' AND status = 'guest')";
/** An account's guest computers. */
const GUEST_COMPUTERS = "account_id = ? AND kind = 'computer' AND status = 'guest'";
const KINDS = ["phone", "tablet", "computer"] as const;
const FCM_TOKEN = /^[A-Za-z0-9_:.-]{1,4096}$/;
/** An unchanged push token is written again at most once a day, to keep it from the 270-day prune. */
const PUSH_REFRESH_MS = 24 * 3_600_000;

function smallInt(value: unknown, max: number): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
}

interface DeviceRow {
  account_id: string;
  status: "guest" | "listed" | "removed";
  identity_key: D1Blob;
}

async function deviceRow(db: D1Database, deviceId: string): Promise<DeviceRow | null> {
  return db
    .prepare("SELECT account_id, status, identity_key FROM devices WHERE device_id = ?")
    .bind(deviceId)
    .first<DeviceRow>();
}

function sameBytes(a: D1Blob, b: Uint8Array): boolean {
  const x = blobBytes(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

/**
 * At [MAX_GUEST_COMPUTERS], removes the account's guest computers used longest ago that own or joined no
 * share (the 90-day prune keeps those too), as many as the new one needs, also for an account that had more before this
 * cap. Their tokens, pushes and sockets are refused from now on, as for a removed phone; a guest is in no account room
 * and no list, so nothing else holds it.
 */
async function evictGuestComputers(db: D1Database, accountId: string, now: number): Promise<void> {
  const held = await db.prepare(`SELECT COUNT(*) AS n FROM devices WHERE ${GUEST_COMPUTERS}`).bind(accountId).first<{ n: number }>();
  const excess = (held?.n ?? 0) - MAX_GUEST_COMPUTERS + 1;
  if (excess <= 0) {
    return;
  }
  await db.batch([
    db
      .prepare(
        "UPDATE devices SET status = 'removed', paid_token_hash = NULL, last_used_at = NULL, removed_at = ?1 WHERE device_id IN (SELECT device_id FROM devices " +
          `WHERE ${GUEST_COMPUTERS.replace("?", "?2")} ` +
          "AND NOT EXISTS (SELECT 1 FROM shares s WHERE s.owner_device_id = devices.device_id) " +
          "AND NOT EXISTS (SELECT 1 FROM share_members m WHERE m.device_id = devices.device_id) " +
          "ORDER BY COALESCE(last_used_at, added_at), device_id LIMIT ?3)",
      )
      .bind(now, accountId, excess),
    db
      .prepare(
        "DELETE FROM push_tokens WHERE device_id IN (SELECT device_id FROM devices WHERE account_id = ? AND kind = 'computer' " +
          "AND status = 'removed' AND removed_at = ?)",
      )
      .bind(accountId, now),
  ]);
}

export function deviceRoutes(app: Hono<AppEnv>): void {
  // `POST /v1/devices/register`: register this device's public keys (state `guest`); the connector's session is accepted here only.
  app.post("/v1/devices/register", requireAccountSession({ allow: ["connector"] }), async (c) => {
    const session = accountOf(c);
    const body = await readObject(c);
    const deviceId = must(isId(body.deviceId) && body.deviceId);
    const kind = must(KINDS.find((k) => k === body.kind));
    const client = must((body.client === "app" || body.client === "connector") && body.client);
    must(client === (session.cli ?? "app"));
    // The kind follows the client, so a connector never registers as a phone (and takes no
    // Pro place) and an app never as a computer. A repeat keeps the stored kind (the UPDATE below leaves it alone).
    must(client === "connector" ? kind === "computer" : kind !== "computer");
    const identityKey = must(bytesOfLength(body.identityKey, 32));
    const binding = must(isObject(body.binding) && body.binding);
    const protocol = must(isObject(body.protocol) && body.protocol);
    const major = must(smallInt(protocol.major, 65535));
    const minor = must(smallInt(protocol.minor, 65535));
    must(binding.v === 1 && binding.deviceId === deviceId);
    const noiseKey = must(bytesOfLength(binding.noiseKey, 32));
    const signature = must(bytesOfLength(binding.sig, 64));
    const now = Date.now();
    const notAfter = must(smallInt(binding.notAfter, Number.MAX_SAFE_INTEGER));
    if (notAfter <= now) {
      throw new ApiError("expired");
    }
    if (!(await verifySignedDocument(binding, BINDING_CONTEXT, identityKey))) {
      throw new ApiError("bad_signature");
    }

    const db = c.env.DB;
    const existing = await deviceRow(db, deviceId);
    if (existing !== null) {
      if (existing.account_id !== session.accountId || !sameBytes(existing.identity_key, identityKey)) {
        throw new ApiError("conflict");
      }
      if (existing.status === "removed") {
        throw new ApiError("device_removed");
      }
      // A repeat from the same key holder: protocol always, the binding only while the signed list does not own it.
      await db
        .prepare(
          "UPDATE devices SET proto_major = ?, proto_minor = ?, " +
            "noise_key = CASE WHEN status = 'guest' THEN ? ELSE noise_key END, " +
            "noise_key_sig = CASE WHEN status = 'guest' THEN ? ELSE noise_key_sig END, " +
            "noise_not_after = CASE WHEN status = 'guest' THEN ? ELSE noise_not_after END WHERE device_id = ?",
        )
        .bind(major, minor, noiseKey, signature, notAfter, deviceId)
        .run();
      return json({ deviceId, status: existing.status }, 201);
    }
    // A new device spends the account's daily registration bucket first, so even refused calls cost
    // at most [MAX_ACCOUNT_ROWS] rows read each, 50 times a day.
    await limitRegister(c.env, session.accountId);
    const total = await db
      .prepare(`SELECT COUNT(*) AS n FROM devices WHERE ${ACCOUNT_ROWS}`)
      .bind(session.accountId, now - REMOVED_PRUNE_MS)
      .first<{ n: number }>();
    if ((total?.n ?? 0) >= MAX_ACCOUNT_ROWS) {
      throw new ApiError("device_rows");
    }
    const computer = kind === "computer";
    if (computer) {
      await evictGuestComputers(db, session.accountId, now);
    }
    const insert = await db
      .prepare(
        "INSERT INTO devices (device_id, account_id, kind, client, status, identity_key, noise_key, noise_key_sig, " +
          "noise_not_after, proto_major, proto_minor, added_at, last_used_at) SELECT ?, ?, ?, ?, 'guest', ?, ?, ?, ?, ?, ?, ?, NULL " +
          `WHERE (SELECT COUNT(*) FROM devices WHERE ${computer ? GUEST_COMPUTERS : COUNTED_ROWS}) < ? ` +
          `AND (SELECT COUNT(*) FROM devices WHERE ${ACCOUNT_ROWS.replace("?1", "?").replace("?2", "?")}) < ? ` +
          "ON CONFLICT (device_id) DO NOTHING",
      )
      .bind(
        deviceId,
        session.accountId,
        kind,
        client,
        identityKey,
        noiseKey,
        signature,
        notAfter,
        major,
        minor,
        now,
        session.accountId,
        computer ? MAX_GUEST_COMPUTERS : MAX_DEVICE_ROWS,
        session.accountId,
        now - REMOVED_PRUNE_MS,
        MAX_ACCOUNT_ROWS,
      )
      .run();
    if (insert.meta.changes !== 1) {
      // The cap and a device ID taken meanwhile both insert nothing; the row tells which.
      throw new ApiError((await deviceRow(db, deviceId)) === null ? "device_rows" : "conflict");
    }
    return json({ deviceId, status: "guest" }, 201);
  });

  // `POST /v1/device/challenge`: a stateless one-time challenge. Nothing is read, so the answer says nothing about the device ID. Anyone
  // may ask for any device ID, so the limit is per IP and device ID together, never per device ID alone.
  app.post("/v1/device/challenge", async (c) => {
    const body = await readObject(c);
    const deviceId = must(isId(body.deviceId) && body.deviceId);
    await limitByIpAndDevice(c.env, "challenge", c.req.raw, deviceId);
    const keys = requireKeyring(c.env.CHALLENGE_KEY, "CHALLENGE_KEY");
    const now = Date.now();
    const challenge = await makeChallenge(keys, deviceId, now);
    return json({ challenge: toBase64Url(challenge), expiresAt: now + CHALLENGE_TTL_MS });
  });

  // `POST /v1/device/token`: the identity key's signature over the challenge buys a 1 h device token.
  app.post("/v1/device/token", async (c) => {
    const body = await readObject(c);
    const deviceId = must(isId(body.deviceId) && body.deviceId);
    // Junk for someone else's device ID spends only the caller's own address bucket; the device's bucket counts only
    // once its identity key signed.
    await limitByIpAndDevice(c.env, "deviceTokenIp", c.req.raw, deviceId);
    const challenge = must(typeof body.challenge === "string" && bytesOfLength(body.challenge, 40));
    const signature = must(bytesOfLength(body.sig, 64));
    const keys = requireKeyring(c.env.CHALLENGE_KEY, "CHALLENGE_KEY");
    const now = Date.now();
    const check = await checkChallenge(keys, deviceId, challenge, now);
    if (check === "expired") {
      throw new ApiError("expired");
    }
    if (check === "invalid") {
      throw new ApiError("unauthenticated");
    }
    const device = await deviceRow(c.env.DB, deviceId);
    if (device === null) {
      throw new ApiError("unauthenticated");
    }
    if (device.status === "removed") {
      throw new ApiError("device_removed");
    }
    const message = signedMessage(DEVICE_TOKEN_CONTEXT, challenge);
    if (!(await verifyEd25519(blobBytes(device.identity_key), signature, message))) {
      throw new ApiError("bad_signature");
    }
    await limitVerifiedDevice(c.env, device.account_id, deviceId);
    // The 3-phone rule holds on the server too; a phone outside the places gets a Free claim. A phone not
    // counted yet takes its place as it is granted, so two new phones never share the last place.
    const plan = (await planFor(c.env, device.account_id, now)) === "pro" && (await claimPhonePlace(c.env.DB, device.account_id, deviceId, now)) ? "pro" : "free";
    const listed = device.status === "listed";
    const token = await signDeviceToken(c.env, { accountId: device.account_id, deviceId, plan, listed });
    return json({ deviceToken: token.token, expiresAt: token.expiresAt, plan, listed });
  });

  // `GET /v1/devices`: the account's signed device-list chain after `from` (the current chain only). `chain` is the chain number
  // It moves on when Start over or the last removal ends a chain, so a device holding the old chain sees that
  // it ended and drops it, and refuses an answer older than the chain it already read.
  app.get("/v1/devices", requireDeviceToken, async (c) => {
    const device = deviceOf(c);
    const fromParam = c.req.query("from");
    const from = fromParam === undefined ? 0 : must(/^\d{1,9}$/.test(fromParam) && Number(fromParam));
    const db = c.env.DB;
    const account = await db
      .prepare("SELECT list_chain, list_head, reset_at FROM accounts WHERE account_id = ?")
      .bind(device.accountId)
      .first<{ list_chain: number; list_head: number; reset_at: number | null }>();
    if (account === null) {
      throw new ApiError("account_deleted");
    }
    // A read that can return entries spends the account's daily bucket by their number first, so
    // one account can never read more than 40,000 entries a day through this route; a read at the head reads nothing.
    const span = Math.min(account.list_head - from, MAX_CHAIN_ENTRIES + MAX_DEVICES);
    if (span > 0) {
      await limitAccountReads(c.env, device.accountId, span);
    }
    const { results } = span <= 0
      ? { results: [] as { entry: D1Blob }[] }
      : await db
        .prepare("SELECT entry FROM device_lists WHERE account_id = ? AND chain = ? AND version > ? ORDER BY version LIMIT ?")
        .bind(device.accountId, account.list_chain, from, MAX_CHAIN_ENTRIES + MAX_DEVICES)
        .all<{ entry: D1Blob }>();
    const decoder = new TextDecoder();
    const entries = results.map((r) => JSON.parse(decoder.decode(blobBytes(r.entry))) as unknown);
    return json({ accountId: device.accountId, chain: account.list_chain, head: account.list_head, entries, resetPending: account.reset_at });
  });

  // `PUT /v1/devices/push`: store or replace this device's FCM token (one per device): the token already stored for
  // this device and account, refreshed within the day, writes nothing; any other call first spends the device's 50
  // writes a day, then the account's 100. The daily refresh keeps a token in use from the 270-day idle prune
  // (`updated_at`).
  app.put("/v1/devices/push", requireDeviceToken, async (c) => {
    const device = deviceOf(c);
    const body = await readObject(c);
    const fcmToken = must(typeof body.fcmToken === "string" && FCM_TOKEN.test(body.fcmToken) && body.fcmToken);
    const now = Date.now();
    const stored = await c.env.DB.prepare("SELECT account_id, fcm_token, updated_at FROM push_tokens WHERE device_id = ?")
      .bind(device.deviceId)
      .first<{ account_id: string; fcm_token: string; updated_at: number }>();
    if (stored !== null && stored.account_id === device.accountId && stored.fcm_token === fcmToken && stored.updated_at > now - PUSH_REFRESH_MS) {
      return c.body(null, 204);
    }
    await limitPushWrites(c.env, device.accountId, device.deviceId);
    await c.env.DB.prepare(
      "INSERT INTO push_tokens (device_id, account_id, fcm_token, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (device_id) DO UPDATE SET fcm_token = excluded.fcm_token, updated_at = excluded.updated_at",
    )
      .bind(device.deviceId, device.accountId, fcmToken, now)
      .run();
    return c.body(null, 204);
  });
}
