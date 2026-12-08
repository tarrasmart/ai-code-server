// Sealed columns: AES-256-GCM under SEAL_KEY, associated data "<table>.<column>/v1" || primary
// key, so a value cannot be moved to another row. Layout: kidLength(1) || kid || iv(12) || ciphertext with tag.
import { concat, utf8 } from "./encoding";
import type { KeyEntry } from "./keyring";

async function aesKey(entry: KeyEntry, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", entry.bytes, { name: "AES-GCM" }, false, [usage]);
}

function associatedData(slot: string, primaryKey: string): Uint8Array {
  return concat(utf8(`${slot}/v1`), utf8(primaryKey));
}

/** Seals `plain` for the column `slot` ("accounts.fuid_sealed") of the row `primaryKey`, with the newest key. */
export async function seal(keys: KeyEntry[], slot: string, primaryKey: string, plain: Uint8Array): Promise<Uint8Array> {
  const entry = keys[0];
  if (entry === undefined) {
    throw new Error("empty keyring");
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: associatedData(slot, primaryKey) },
    await aesKey(entry, "encrypt"),
    plain,
  );
  const kid = utf8(entry.kid);
  return concat(new Uint8Array([kid.length]), kid, iv, new Uint8Array(ciphertext));
}

/** Opens a sealed value; null when the key ID is unknown, the row or slot differs, or the bytes were changed. */
export async function unseal(
  keys: KeyEntry[],
  slot: string,
  primaryKey: string,
  sealed: Uint8Array,
): Promise<Uint8Array | null> {
  const kidLength = sealed[0];
  if (kidLength === undefined || sealed.length < 1 + kidLength + 12 + 16) {
    return null;
  }
  const kid = new TextDecoder().decode(sealed.subarray(1, 1 + kidLength));
  const entry = keys.find((k) => k.kid === kid);
  if (entry === undefined) {
    return null;
  }
  const iv = sealed.subarray(1 + kidLength, 13 + kidLength);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: associatedData(slot, primaryKey) },
      await aesKey(entry, "decrypt"),
      sealed.subarray(13 + kidLength),
    );
    return new Uint8Array(plain);
  } catch {
    return null;
  }
}
