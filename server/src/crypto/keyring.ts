// Worker secrets with a key ID so they can rotate: "<kid>:<base64url of 32 bytes>", comma-separated,
// newest first. The first key signs or seals; every listed key verifies or opens.
import { ApiError } from "../http/errors";
import { logEvent } from "../log/redact";
import { fromBase64Url } from "./encoding";

export interface KeyEntry {
  kid: string;
  bytes: Uint8Array;
}

const KID = /^[a-z0-9]{1,8}$/;

/** Parsed keyring; null when the secret is absent or malformed. */
export function parseKeyring(secret: string | undefined): KeyEntry[] | null {
  if (secret === undefined || secret.trim().length === 0) {
    return null;
  }
  const out: KeyEntry[] = [];
  for (const part of secret.split(",")) {
    const [kid, value, extra] = part.trim().split(":");
    const bytes = value === undefined ? null : fromBase64Url(value);
    if (kid === undefined || !KID.test(kid) || bytes === null || bytes.length !== 32 || extra !== undefined) {
      return null;
    }
    if (out.some((k) => k.kid === kid)) {
      return null;
    }
    out.push({ kid, bytes });
  }
  return out;
}

/** The keyring of a required secret. A missing or broken secret is a deployment fault: `500 internal`, one log line. */
export function requireKeyring(secret: string | undefined, name: string): KeyEntry[] {
  const keys = parseKeyring(secret);
  if (keys === null) {
    logEvent("config_missing", { code: name.toLowerCase() });
    throw new ApiError("internal");
  }
  return keys;
}
