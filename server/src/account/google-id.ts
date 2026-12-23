// The Google identity tag. A purchase bought while signed in keeps Play's obfuscated ID
// of the buying account for good; after that account is deleted, the row may link again only to the same Google account
// (the Firebase UID changes, because the deletion Cron deletes the Firebase user). The row keeps a keyed tag of the
// Google account ID, never the ID itself, and the tag cannot be recomputed from a Google ID without the Worker's
// SEAL_KEY: HMAC-SHA-256 under a subkey derived from each key-ring entry with a fixed label, over a domain-separated
// message. The session's `gid` claim carries the tag under every key of the ring (`<kid>:<tag>,...`, newest first), so a
// row tagged before a key rotation still matches while its key stays in the ring (it must until every sealed row was
// re-sealed).
import { concat, toBase64Url, utf8 } from "../crypto/encoding";
import type { KeyEntry } from "../crypto/keyring";

const SUBKEY_LABEL = utf8("tarra-code/google-id-subkey/v1");
const MESSAGE_PREFIX = utf8("tarra-code/google/v1\u0000");
/** One `<kid>:<tag>` entry: a key-ring kid and a base64url HMAC-SHA-256 (43 characters). */
const ENTRY = /^([a-z0-9]{1,8}):([A-Za-z0-9_-]{43})$/;

async function hmac(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, message));
}

/** The tag of [googleId] under one key-ring entry: HMAC(HMAC(key, label), prefix || googleId). */
export async function googleIdTag(key: KeyEntry, googleId: string): Promise<string> {
  const subkey = await hmac(key.bytes, SUBKEY_LABEL);
  return `${key.kid}:${toBase64Url(await hmac(subkey, concat(MESSAGE_PREFIX, utf8(googleId))))}`;
}

/** The session's `gid` claim: the tag under every key of the ring, newest first. */
export async function googleIdClaim(keys: KeyEntry[], googleId: string): Promise<string> {
  return (await Promise.all(keys.map((k) => googleIdTag(k, googleId)))).join(",");
}

function entries(claim: string | undefined): string[] {
  if (claim === undefined) {
    return [];
  }
  return claim.split(",").filter((e) => ENTRY.test(e));
}

/** What an account deletion stores on the purchases it unlinks: the tag under the newest key; none without a claim. */
export function storedTag(claim: string | undefined): string | null {
  return entries(claim)[0] ?? null;
}

/** True when the row's stored tag is one of the caller's (same key, same tag). */
export function tagMatches(stored: string | null | undefined, claim: string | undefined): boolean {
  return typeof stored === "string" && ENTRY.test(stored) && entries(claim).includes(stored);
}
