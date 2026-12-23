// The public keys of one device as a `peer_key` message: the pairing room sends the creating device's,
// a share room the sharing device's, so the recipient can encrypt to it. Read from D1 by the Worker; rooms only pass it on.
import { blobBytes, type D1Blob, toBase64Url } from "../crypto/encoding";

export interface PeerKey {
  type: "peer_key";
  deviceId: string;
  identityKey: string;
  binding: { v: 1; deviceId: string; noiseKey: string; notAfter: number; sig: string };
}

/** The keys of a device of `accountId` that is not removed, or null. */
export async function loadPeerKey(db: D1Database, deviceId: string, accountId: string): Promise<PeerKey | null> {
  const row = await db
    .prepare(
      "SELECT identity_key, noise_key, noise_key_sig, noise_not_after FROM devices WHERE device_id = ? AND account_id = ? AND status != 'removed'",
    )
    .bind(deviceId, accountId)
    .first<{ identity_key: D1Blob; noise_key: D1Blob; noise_key_sig: D1Blob; noise_not_after: number }>();
  if (row === null) {
    return null;
  }
  return {
    type: "peer_key",
    deviceId,
    identityKey: toBase64Url(blobBytes(row.identity_key)),
    binding: {
      v: 1,
      deviceId,
      noiseKey: toBase64Url(blobBytes(row.noise_key)),
      notAfter: row.noise_not_after,
      sig: toBase64Url(blobBytes(row.noise_key_sig)),
    },
  };
}
