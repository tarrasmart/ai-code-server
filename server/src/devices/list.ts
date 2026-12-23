// `POST /v1/devices` and `POST /v1/devices/revoke`: append a signed device-list entry, and remove a device at once. The Worker checks what it
// can without trusting anyone (chain link, version, signer listed, signature, the 10-device limit, the plan for `add`, the device's registered
// keys, the shape of `nameSealed`) and stores the entry as JCS bytes. Every device still verifies the whole chain itself. Device names stay
// sealed to the account's devices: the Worker reads only the recipient IDs and lengths.
import type { Context, Hono } from "hono";
import type { AppEnv } from "../app";
import { deviceOf, requireDeviceToken } from "../auth/middleware";
import { canonicalJson } from "../crypto/jcs";
import { type D1Blob, blobBytes, bytesOfLength, fromBase64Url, sha256, utf8 } from "../crypto/encoding";
import { signedMessage, verifyEd25519, verifySignedDocument } from "../crypto/ed25519";
import type { LinkEnv } from "../env";
import { type JsonObject, isObject, must, readObject } from "../http/body";
import { ApiError } from "../http/errors";
import { limitListAppends } from "../limits/limits";
import { isId, newId } from "../http/ids";
import { json } from "../http/json";
import { wakeDevice } from "../link/wake";
import { BINDING_CONTEXT } from "./route";
import { planFor } from "./plan";

/** Device-list signing context. */
export const DEVICE_LIST_CONTEXT = "tarra-link/device-list/v1";
/** At most 10 listed devices. */
export const MAX_DEVICES = 10;
/** Largest stored entry (`device_lists.entry`): 4 KB, above any entry the app writes. */
export const MAX_ENTRY_BYTES = 4096;
/** Largest `nameSealed` text: 10 recipients of a 40-character name with padding fit in about 3 KB. */
const MAX_SEALED_TEXT = 4096;

/** Ops `POST /v1/devices` accepts here; `remove` is `POST /v1/devices/revoke`. `checkpoint` waits for list compaction. */
const APPEND_OPS = new Set(["genesis", "add", "rename", "rebind", "recovery", "rotate", "recover"]);
/** The `signer` of a `recover` entry, which the recovery key signs. */
const RECOVERY_SIGNER = "recovery";
const REASONS = new Set(["removed", "left", "lost"]);
const KINDS = new Set(["phone", "tablet", "computer"]);

/**
 * Most entries of one device-list chain. A chain grows by about 160 entries a year with 10
 * devices (a `rebind` each 23 days, renames, pairings), so this is years of use until `checkpoint` compaction
 * exists; above it an append is `413 too_large` (a `remove` still passes, at most one per listed device) and
 * storage per chain stays bounded. `GET /v1/devices` reads at most this many plus [MAX_DEVICES], so it never cuts a chain.
 */
export const MAX_CHAIN_ENTRIES = 1000;

/** Members every entry may carry; `prev` on every entry after `genesis`. */
const COMMON_MEMBERS = ["v", "accountId", "version", "prev", "op", "createdAt", "signer", "sig"];
/**
 * The body members of each `op` (table). An entry with any other member is `400
 * bad_request`, so nobody pads stored entries with members the Worker does not read.
 */
const OP_MEMBERS: Record<string, readonly string[]> = {
  genesis: ["device", "recovery", "recoverySig"],
  add: ["device"],
  rename: ["deviceId", "nameSealed"],
  remove: ["deviceId", "reason"],
  rotate: ["deviceId", "identityKey", "binding", "oldSig"],
  rebind: ["deviceId", "binding"],
  recovery: ["recoveryKey", "codeId", "recoverySig"],
  recover: ["device", "remove", "recoveryKey", "codeId", "recoverySig"],
};
/** Members of an entry's `device`, its `binding` and `genesis`'s `recovery`. */
const DEVICE_MEMBERS = new Set(["deviceId", "kind", "nameSealed", "identityKey", "binding"]);
const BINDING_MEMBERS = new Set(["v", "deviceId", "noiseKey", "notAfter", "sig"]);
const RECOVERY_MEMBERS = new Set(["recoveryKey", "codeId"]);

function onlyMembers(value: unknown, allowed: ReadonlySet<string>): boolean {
  return isObject(value) && Object.keys(value).every((k) => allowed.has(k));
}

/** Whether every member of `entry` (and of its nested objects) belongs to its `op`'s schema. */
function knownShape(entry: JsonObject, op: string): boolean {
  const body = OP_MEMBERS[op];
  if (body === undefined || !onlyMembers(entry, new Set([...COMMON_MEMBERS, ...body]))) {
    return false;
  }
  if ("device" in entry && !(onlyMembers(entry.device, DEVICE_MEMBERS) && onlyMembers((entry.device as JsonObject).binding, BINDING_MEMBERS))) {
    return false;
  }
  if ("binding" in entry && !onlyMembers(entry.binding, BINDING_MEMBERS)) {
    return false;
  }
  if ("recovery" in entry && !onlyMembers(entry.recovery, RECOVERY_MEMBERS)) {
    return false;
  }
  // Signatures are exactly 64 bytes; `sig` itself is checked by its verification below.
  return ["oldSig", "recoverySig"].every((k) => !(k in entry) || bytesOfLength(entry[k], 64) !== null);
}

/** `nameSealed` layout: version 1, count, ciphertext length, then per recipient ID, enc, ct. */
const SEALED_VERSION = 1;
const SEALED_HEADER = 4;
const RECIPIENT_FIXED = 16 + 32;
const SEALED_CT_LENGTHS = new Set([48, 80, 112, 144, 176]);
const ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

interface AccountRow {
  list_chain: number;
  list_head: number;
}

interface DeviceRow {
  device_id: string;
  kind: string;
  client: "app" | "connector";
  status: "guest" | "listed" | "removed";
  identity_key: D1Blob;
}

type LinkContext = Context<AppEnv<LinkEnv>>;

function safeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The 26-character ID of 16 raw bytes. */
function encodeId(bytes: Uint8Array): string {
  let value = 0n;
  for (const b of bytes) {
    value = (value << 8n) | BigInt(b);
  }
  let out = "";
  for (let i = 0; i < 26; i++) {
    out = (ID_ALPHABET[Number(value & 31n)] as string) + out;
    value >>= 5n;
  }
  return out;
}

/** Recipient device IDs of a sealed name, or null when its layout is wrong. */
export function sealedRecipients(value: unknown): string[] | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_SEALED_TEXT) {
    return null;
  }
  const bytes = fromBase64Url(value);
  if (bytes === null || bytes.length < SEALED_HEADER || bytes[0] !== SEALED_VERSION) {
    return null;
  }
  const count = bytes[1] as number;
  const ctLength = ((bytes[2] as number) << 8) | (bytes[3] as number);
  if (count < 1 || count > MAX_DEVICES || !SEALED_CT_LENGTHS.has(ctLength)) {
    return null;
  }
  const record = RECIPIENT_FIXED + ctLength;
  if (bytes.length !== SEALED_HEADER + count * record) {
    return null;
  }
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const at = SEALED_HEADER + i * record;
    const id = encodeId(bytes.subarray(at, at + 16));
    if (ids.length > 0 && id <= (ids[ids.length - 1] as string)) {
      return null;
    }
    ids.push(id);
  }
  return ids;
}

function sameSet(a: string[], b: Iterable<string>): boolean {
  const set = new Set(b);
  return a.length === set.size && a.every((x) => set.has(x));
}

function sameBytes(a: D1Blob, b: Uint8Array): boolean {
  const x = blobBytes(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

/** The binding of an entry, verified under `identityKey` for `deviceId`; returns the columns it sets. */
async function verifiedBinding(
  value: unknown,
  deviceId: string,
  identityKey: Uint8Array,
  now: number,
): Promise<{ noiseKey: Uint8Array; sig: Uint8Array; notAfter: number }> {
  const b = must(isObject(value) && value);
  must(b.v === 1 && b.deviceId === deviceId);
  const noiseKey = must(bytesOfLength(b.noiseKey, 32));
  const sig = must(bytesOfLength(b.sig, 64));
  const notAfter = must(safeInt(b.notAfter));
  if (notAfter <= now) {
    throw new ApiError("expired");
  }
  if (!(await verifySignedDocument(b, BINDING_CONTEXT, identityKey))) {
    throw new ApiError("bad_signature");
  }
  return { noiseKey, sig, notAfter };
}

async function listedIds(db: D1Database, accountId: string): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT device_id FROM devices WHERE account_id = ? AND status = 'listed'")
    .bind(accountId)
    .all<{ device_id: string }>();
  return results.map((r) => r.device_id);
}

async function deviceRow(db: D1Database, accountId: string, deviceId: string): Promise<DeviceRow | null> {
  return db
    .prepare("SELECT device_id, kind, client, status, identity_key FROM devices WHERE device_id = ? AND account_id = ?")
    .bind(deviceId, accountId)
    .first<DeviceRow>();
}

/** What an accepted entry changes besides the chain. */
interface Effects {
  statements: D1PreparedStatement[];
  /** The devices that leave the list. */
  removed: string[];
  /** The device that joins the list, if any. */
  added?: string;
  /** The other devices get a wake for their Security alert. */
  alert: boolean;
}

/** `rotate`: the new key signs `sig` and the old one `oldSig`, both over the entry without either. */
async function verifyRotate(entry: JsonObject, oldKey: Uint8Array, newKey: Uint8Array): Promise<boolean> {
  const sig = bytesOfLength(entry.sig, 64);
  const oldSig = bytesOfLength(entry.oldSig, 64);
  if (sig === null || oldSig === null) {
    return false;
  }
  const { sig: _sig, oldSig: _oldSig, ...unsigned } = entry;
  const text = canonicalJson(unsigned);
  if (text === null) {
    return false;
  }
  const message = signedMessage(DEVICE_LIST_CONTEXT, utf8(text));
  return (await verifyEd25519(newKey, sig, message)) && (await verifyEd25519(oldKey, oldSig, message));
}

/** The recovery public key at the head of the current chain (genesis, recovery or recover), or null. */
async function recoveryKey(db: D1Database, accountId: string, chain: number): Promise<Uint8Array | null> {
  const row = await db
    .prepare(
      "SELECT op, entry FROM device_lists WHERE account_id = ? AND chain = ? AND op IN ('genesis', 'recovery', 'recover') " +
        "ORDER BY version DESC LIMIT 1",
    )
    .bind(accountId, chain)
    .first<{ op: string; entry: D1Blob }>();
  if (row === null) {
    return null;
  }
  const entry = JSON.parse(new TextDecoder().decode(blobBytes(row.entry))) as JsonObject;
  const holder = row.op === "genesis" ? entry.recovery : entry;
  return isObject(holder) ? bytesOfLength(holder.recoveryKey, 32) : null;
}

/**
 * Checks `body` (`{expectedVersion, entry}`) for the calling device and returns the statements that store it. Throws
 * the error of the first failed check.
 */
export async function checkEntry(c: LinkContext, body: JsonObject, route: "append" | "revoke", now: number): Promise<{ entry: JsonObject; version: number; effects: Effects; chain: number }> {
  const caller = deviceOf(c);
  const db = c.env.DB;
  const expected = must(safeInt(body.expectedVersion));
  const entry = must(isObject(body.entry) && body.entry);
  const text = must(canonicalJson(entry));
  if (utf8(text).length > MAX_ENTRY_BYTES) {
    throw new ApiError("too_large");
  }
  const op = must(typeof entry.op === "string" && entry.op);
  must(route === "revoke" ? op === "remove" : APPEND_OPS.has(op));
  must(entry.v === 1 && entry.accountId === caller.accountId && safeInt(entry.createdAt) !== null);
  const version = must(safeInt(entry.version));
  must(entry.signer === (op === "recover" ? RECOVERY_SIGNER : caller.deviceId));
  must(knownShape(entry, op));
  // A removal still goes through on a full chain: each one takes a listed device off, so they stay few.
  // A full chain answers `413 too_large`, a final refusal in the shipped clients (the app's "refused, nothing
  // was changed", no retry schedule; the connector prints it), never `rate_limited`, which they retry for ever.
  if (version > MAX_CHAIN_ENTRIES && op !== "remove") {
    throw new ApiError("too_large");
  }

  const account = await db
    .prepare("SELECT list_chain, list_head FROM accounts WHERE account_id = ?")
    .bind(caller.accountId)
    .first<AccountRow>();
  if (account === null) {
    throw new ApiError("account_deleted");
  }
  if (expected !== account.list_head || version !== expected + 1) {
    throw new ApiError("list_conflict");
  }
  if (op === "genesis") {
    must(version === 1 && !("prev" in entry));
  } else {
    must(version > 1);
    // `recover` comes from the new device itself, still a guest; every other entry from a listed device.
    if (caller.status !== (op === "recover" ? "guest" : "listed")) {
      throw new ApiError("not_member");
    }
    const prev = must(bytesOfLength(entry.prev, 32));
    const head = await db
      .prepare("SELECT entry_hash FROM device_lists WHERE account_id = ? AND chain = ? AND version = ?")
      .bind(caller.accountId, account.list_chain, expected)
      .first<{ entry_hash: D1Blob }>();
    if (head === null || !sameBytes(head.entry_hash, prev)) {
      throw new ApiError("list_conflict");
    }
  }

  const signer = await deviceRow(db, caller.accountId, caller.deviceId);
  if (signer === null) {
    throw new ApiError("unauthenticated");
  }
  const signerKey = blobBytes(signer.identity_key);
  let verified: boolean;
  if (op === "rotate") {
    verified = await verifyRotate(entry, signerKey, must(bytesOfLength(entry.identityKey, 32)));
  } else if (op === "recover") {
    const key = await recoveryKey(db, caller.accountId, account.list_chain);
    verified = key !== null && (await verifySignedDocument(entry, DEVICE_LIST_CONTEXT, key));
  } else {
    verified = await verifySignedDocument(entry, DEVICE_LIST_CONTEXT, signerKey);
  }
  if (!verified) {
    throw new ApiError("bad_signature");
  }

  const listed = await listedIds(db, caller.accountId);
  const effects: Effects = { statements: [], removed: [], alert: false };
  switch (op) {
    case "genesis":
    case "add": {
      // Genesis only from the app, whose session needed App Check: a connector session, which
      // needs the Google sign-in alone, never turns an account's Link on, also not after Start over.
      if (op === "genesis" && signer.client !== "app") {
        throw new ApiError("not_member");
      }
      // The signing phone's own claim too, so a phone outside the 3 places cannot add devices.
      if (caller.plan !== "pro" || (await planFor(c.env, caller.accountId, now)) !== "pro") {
        throw new ApiError("plan_required");
      }
      const d = must(isObject(entry.device) && entry.device);
      const id = must(isId(d.deviceId) && d.deviceId);
      const kind = must(typeof d.kind === "string" && KINDS.has(d.kind) && d.kind);
      const identityKey = must(bytesOfLength(d.identityKey, 32));
      if (op === "genesis") {
        must(id === caller.deviceId && caller.status === "guest" && listed.length === 0);
        if ("recovery" in entry) {
          const r = must(isObject(entry.recovery) && entry.recovery);
          must(bytesOfLength(r.recoveryKey, 32) && bytesOfLength(r.codeId, 8));
        }
      }
      const row = await deviceRow(db, caller.accountId, id);
      // A device joins only after registering under this account with the same key.
      if (row === null || !sameBytes(row.identity_key, identityKey)) {
        throw new ApiError("not_member");
      }
      if (row.status !== "guest") {
        throw new ApiError("conflict");
      }
      must(row.kind === kind);
      if (listed.length + 1 > MAX_DEVICES) {
        throw new ApiError("device_limit");
      }
      const recipients = must(sealedRecipients(d.nameSealed));
      must(sameSet(recipients, [...listed, id]));
      const b = await verifiedBinding(d.binding, id, identityKey, now);
      effects.statements.push(
        db
          .prepare(
            "UPDATE devices SET status = 'listed', noise_key = ?, noise_key_sig = ?, noise_not_after = ? WHERE device_id = ? AND status = 'guest'",
          )
          .bind(b.noiseKey, b.sig, b.notAfter, id),
      );
      effects.added = id;
      effects.alert = op === "add";
      break;
    }
    case "rotate": {
      // Renew keys: the device's identity key and binding change together; tokens follow the new key.
      must(entry.deviceId === caller.deviceId);
      const identityKey = must(bytesOfLength(entry.identityKey, 32));
      must(!sameBytes(signer.identity_key, identityKey));
      const b = await verifiedBinding(entry.binding, caller.deviceId, identityKey, now);
      effects.statements.push(
        db
          .prepare("UPDATE devices SET identity_key = ?, noise_key = ?, noise_key_sig = ?, noise_not_after = ? WHERE device_id = ?")
          .bind(identityKey, b.noiseKey, b.sig, b.notAfter, caller.deviceId),
      );
      effects.alert = true;
      break;
    }
    case "recover": {
      // Every device lost: the calling guest joins, the named devices leave, the recovery key changes.
      must(bytesOfLength(entry.recoveryKey, 32) && bytesOfLength(entry.codeId, 8));
      const leaving = must(Array.isArray(entry.remove) && entry.remove.length <= MAX_DEVICES && entry.remove);
      const gone = new Set<string>();
      for (const id of leaving) {
        must(isId(id) && !gone.has(id));
        if (!listed.includes(id)) {
          throw new ApiError("not_found");
        }
        gone.add(id);
      }
      const d = must(isObject(entry.device) && entry.device);
      must(d.deviceId === caller.deviceId);
      const kind = must(typeof d.kind === "string" && KINDS.has(d.kind) && d.kind);
      const identityKey = must(bytesOfLength(d.identityKey, 32));
      if (!sameBytes(signer.identity_key, identityKey)) {
        throw new ApiError("not_member");
      }
      must(signer.kind === kind);
      const staying = listed.filter((id) => !gone.has(id));
      if (staying.length + 1 > MAX_DEVICES) {
        throw new ApiError("device_limit");
      }
      const recipients = must(sealedRecipients(d.nameSealed));
      must(sameSet(recipients, [...staying, caller.deviceId]));
      const b = await verifiedBinding(d.binding, caller.deviceId, identityKey, now);
      effects.statements.push(
        db
          .prepare(
            "UPDATE devices SET status = 'listed', noise_key = ?, noise_key_sig = ?, noise_not_after = ? WHERE device_id = ? AND status = 'guest'",
          )
          .bind(b.noiseKey, b.sig, b.notAfter, caller.deviceId),
      );
      for (const id of gone) {
        effects.statements.push(
          db.prepare("UPDATE devices SET status = 'removed', paid_token_hash = NULL, last_used_at = NULL, removed_at = ? WHERE device_id = ?").bind(now, id),
          db.prepare("DELETE FROM push_tokens WHERE device_id = ?").bind(id),
        );
      }
      effects.added = caller.deviceId;
      effects.removed = [...gone];
      effects.alert = true;
      break;
    }
    case "rename": {
      const id = must(isId(entry.deviceId) && entry.deviceId);
      if (!listed.includes(id)) {
        throw new ApiError("not_found");
      }
      const recipients = must(sealedRecipients(entry.nameSealed));
      must(sameSet(recipients, listed));
      break;
    }
    case "rebind": {
      must(entry.deviceId === caller.deviceId);
      const b = await verifiedBinding(entry.binding, caller.deviceId, signerKey, now);
      effects.statements.push(
        db
          .prepare("UPDATE devices SET noise_key = ?, noise_key_sig = ?, noise_not_after = ? WHERE device_id = ?")
          .bind(b.noiseKey, b.sig, b.notAfter, caller.deviceId),
      );
      break;
    }
    case "recovery": {
      must(bytesOfLength(entry.recoveryKey, 32) && bytesOfLength(entry.codeId, 8));
      break;
    }
    case "remove": {
      const id = must(isId(entry.deviceId) && entry.deviceId);
      must(typeof entry.reason === "string" && REASONS.has(entry.reason));
      if (!listed.includes(id)) {
        throw new ApiError("not_found");
      }
      effects.statements.push(
        db.prepare("UPDATE devices SET status = 'removed', paid_token_hash = NULL, last_used_at = NULL, removed_at = ? WHERE device_id = ?").bind(now, id),
        db.prepare("DELETE FROM push_tokens WHERE device_id = ?").bind(id),
      );
      effects.removed = [id];
      effects.alert = true;
      break;
    }
    default:
      throw new ApiError("bad_request");
  }
  return { entry, version, effects, chain: account.list_chain };
}

/**
 * Stores the entry and moves the head in one batch, which commits only while the chain and head are the ones checked.
 * D1 rolls a batch back on an error, not on an UPDATE that matched no row, so the first statement turns a moved chain
 * (a concurrent append, or the Start over Cron's new chain) into an error: its `chain` value is NULL then, which the
 * NOT NULL column refuses, and nothing of the batch stays.
 */
export async function storeEntry(c: LinkContext, entry: JsonObject, version: number, chain: number, effects: Effects, now: number): Promise<number> {
  const db = c.env.DB;
  const { accountId } = deviceOf(c);
  const bytes = utf8(canonicalJson(entry) as string);
  const hash = await sha256(bytes);
  let head = version;
  const statements = [
    db
      .prepare(
        "INSERT INTO device_lists (account_id, chain, version, op, signer, entry, entry_hash, created_at) VALUES (?, " +
          "(SELECT list_chain FROM accounts WHERE account_id = ? AND list_chain = ? AND list_head = ?), ?, ?, ?, ?, ?, ?)",
      )
      .bind(accountId, accountId, chain, version - 1, version, entry.op as string, entry.signer as string, bytes, hash, now),
    db
      .prepare("UPDATE accounts SET list_head = ? WHERE account_id = ? AND list_chain = ? AND list_head = ?")
      .bind(version, accountId, chain, version - 1),
    ...effects.statements,
  ];
  if (effects.removed.length > 0 && effects.added === undefined) {
    // Removing the last device turns Link off; the next device starts a new chain with `genesis`.
    statements.push(
      db
        .prepare(
          "UPDATE accounts SET list_chain = list_chain + 1, list_head = 0 WHERE account_id = ? AND " +
            "NOT EXISTS (SELECT 1 FROM devices WHERE account_id = ? AND status = 'listed')",
        )
        .bind(accountId, accountId),
    );
  }
  let results: D1Result[];
  try {
    results = await db.batch(statements);
  } catch {
    throw new ApiError("list_conflict");
  }
  if (results[1]?.meta.changes !== 1) {
    throw new ApiError("list_conflict");
  }
  if (effects.removed.length > 0 && effects.added === undefined && results[results.length - 1]?.meta.changes === 1) {
    head = 0;
  }
  return head;
}

/**
 * Removed devices' sockets close in the account room and in every share room they host or joined, at once.
 * Their relays end at their next tick (within 60 s) because their D1 check now fails.
 */
export async function cutOff(env: LinkEnv, accountId: string, removed: readonly string[], budget?: CallBudget): Promise<void> {
  const room = env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(`account:${accountId}`));
  for (const id of removed) {
    await room.removeDevice(id);
    if (budget !== undefined) {
      budget.left -= 1;
      if (budget.left < 1) {
        // The Cron's invocation is spent; the share rooms refuse the device at its token's end
        // (1 h) and its relays at their next tick, both from D1, which already says removed.
        budget.deferred += 1;
        continue;
      }
      budget.left -= 1;
    }
    for (const name of await shareRooms(env.DB, id)) {
      if (budget !== undefined) {
        if (budget.left < 1) {
          budget.deferred += 1;
          break;
        }
        budget.left -= 1;
      }
      await env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(name)).removeDevice(id);
    }
  }
}

/** Subrequests a Cron job may still make in its invocation, and room calls it had to leave out. */
export interface CallBudget {
  left: number;
  deferred: number;
}

/** Share rooms the device hosts or is a member of: they close its sockets too. */
async function shareRooms(db: D1Database, deviceId: string): Promise<string[]> {
  const { results } = await db
    .prepare(
      "SELECT share_id FROM shares WHERE owner_device_id = ?1 UNION SELECT share_id FROM share_members WHERE device_id = ?1",
    )
    .bind(deviceId)
    .all<{ share_id: string }>();
  return results.map((r) => `share:${r.share_id}`);
}

/** After an add or a removal: one wake to every other listed device, so the Security alert reaches it. */
export async function wakeOthers(env: LinkEnv, accountId: string, except: string[], now: number): Promise<void> {
  for (const id of await listedIds(env.DB, accountId)) {
    if (except.includes(id)) {
      continue;
    }
    try {
      await wakeDevice(env, id, newId(), now);
    } catch {
      // Best effort: a rate-limited or failed wake leaves the alert for the device's next list read.
    }
  }
}

async function append(c: LinkContext, route: "append" | "revoke"): Promise<Response> {
  const now = Date.now();
  const body = await readObject(c);
  if (route === "append") {
    // 200 appends a UTC day per account, any chain, so new chains (remove the last device, pair
    // again) never add up to the day's D1 writes; a removal is not counted.
    await limitListAppends(c.env, deviceOf(c).accountId);
  }
  const { entry, version, effects, chain } = await checkEntry(c, body, route, now);
  const head = await storeEntry(c, entry, version, chain, effects, now);
  const { accountId, deviceId } = deviceOf(c);
  const room = c.env.SIGNAL_ROOM.get(c.env.SIGNAL_ROOM.idFromName(`account:${accountId}`));
  // Their tokens are refused from now on (requireDeviceToken reads D1).
  await cutOff(c.env, accountId, effects.removed);
  await room.listChanged(head);
  if (effects.alert) {
    const except = [deviceId, effects.added, ...effects.removed].filter((x): x is string => x !== undefined);
    c.executionCtx.waitUntil(wakeOthers(c.env, accountId, except, now));
  }
  return json({ head }, 201);
}

export function deviceListRoutes(app: Hono<AppEnv<LinkEnv>>): void {
  // `POST /v1/devices`: append an entry (genesis, add, rename, rebind, recovery, rotate, recover).
  app.post("/v1/devices", requireDeviceToken, (c) => append(c, "append"));
  // `POST /v1/devices/revoke`: a signed `remove` entry; the device loses signalling, relay and pushes at once.
  app.post("/v1/devices/revoke", requireDeviceToken, (c) => append(c, "revoke"));
}
