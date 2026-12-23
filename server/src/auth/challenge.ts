// Device-token challenge (`POST /v1/device/challenge` and `POST /v1/device/token`), stateless:
// challenge = ts(8) || random(16) || HMAC-SHA256(CHALLENGE_KEY, ts || random || deviceId)[0..16], valid 2 min.
import { concat, utf8 } from "../crypto/encoding";
import type { KeyEntry } from "../crypto/keyring";

export const CHALLENGE_TTL_MS = 120_000;
export const CHALLENGE_BYTES = 40;
/** Context of the identity-key signature over the challenge. */
export const DEVICE_TOKEN_CONTEXT = "tarra-code/device-token/v1";

async function mac(key: KeyEntry, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key.bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data)).subarray(0, 16);
}

function timestamp(ms: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(ms));
  return out;
}

export async function makeChallenge(keys: KeyEntry[], deviceId: string, now: number): Promise<Uint8Array> {
  const key = keys[0];
  if (key === undefined) {
    throw new Error("empty keyring");
  }
  const head = concat(timestamp(now), crypto.getRandomValues(new Uint8Array(16)));
  return concat(head, await mac(key, concat(head, utf8(deviceId))));
}

export type ChallengeCheck = "ok" | "invalid" | "expired";

/** Re-computes the MAC under every listed key (constant time) and checks the 2 min window. */
export async function checkChallenge(keys: KeyEntry[], deviceId: string, challenge: Uint8Array, now: number): Promise<ChallengeCheck> {
  if (challenge.length !== CHALLENGE_BYTES) {
    return "invalid";
  }
  const head = challenge.subarray(0, 24);
  const tag = challenge.subarray(24);
  let valid = false;
  for (const key of keys) {
    const expected = await mac(key, concat(head, utf8(deviceId)));
    if (crypto.subtle.timingSafeEqual(expected, tag)) {
      valid = true;
    }
  }
  if (!valid) {
    return "invalid";
  }
  const issued = Number(new DataView(head.buffer, head.byteOffset, 8).getBigUint64(0));
  return issued <= now + 5_000 && now - issued <= CHALLENGE_TTL_MS ? "ok" : "expired";
}
