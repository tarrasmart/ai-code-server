// Device-list writer for tests: sealed names in the layout, entry signing and a chain that keeps the
// head and its hash as a device would. Shared by device-list.test.ts and attack-regressions.test.ts.
import { canonicalJson } from "../src/crypto/jcs";
import { b64url, binding, signWith } from "./accounts";
import { api } from "./client";
import type { TestAccount, TestLinkDevice } from "./link";

export const encoder = new TextEncoder();
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

export function idBytes(id: string): Uint8Array {
  let v = 0n;
  for (const ch of id) {
    v = (v << 5n) | BigInt(ALPHABET.indexOf(ch));
  }
  const out = new Uint8Array(16);
  for (let i = 15; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/**
 * A `nameSealed` with the layout of the (version, count, ciphertext length, then per recipient its
 * ID, `enc` and `ct`). The ciphertext here is random: the server never opens it, the Kotlin side tests real HPKE.
 */
export function sealed(recipients: string[], ctLength = 48): string {
  const ids = [...recipients].sort();
  const out = new Uint8Array(4 + ids.length * (48 + ctLength));
  out.set([1, ids.length, ctLength >> 8, ctLength & 0xff]);
  ids.forEach((id, i) => {
    const at = 4 + i * (48 + ctLength);
    out.set(idBytes(id), at);
    out.set(crypto.getRandomValues(new Uint8Array(32 + ctLength)), at + 16);
  });
  return b64url(out);
}

export async function hashOf(entry: Record<string, unknown>): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(canonicalJson(entry)!))));
}

export async function sign(d: TestLinkDevice, entry: Record<string, unknown>): Promise<Record<string, unknown>> {
  const sig = await signWith(d.device.identity.privateKey, "tarra-link/device-list/v1", encoder.encode(canonicalJson(entry)!));
  return { ...entry, sig: b64url(sig) };
}

/** A device-list writer for one account: keeps the head and its hash as a device would. */
export class Chain {
  head = 0;
  last: Record<string, unknown> | null = null;
  constructor(readonly acc: TestAccount) {}

  async entry(signer: TestLinkDevice, op: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const e: Record<string, unknown> = {
      v: 1,
      accountId: this.acc.accountId,
      version: this.head + 1,
      op,
      createdAt: Date.now(),
      signer: signer.deviceId,
      ...body,
    };
    if (this.last !== null) {
      e.prev = await hashOf(this.last);
    }
    return sign(signer, e);
  }

  async device(d: TestLinkDevice, recipients: string[], kind = "phone"): Promise<Record<string, unknown>> {
    return { deviceId: d.deviceId, kind, nameSealed: sealed(recipients), identityKey: b64url(d.device.identityKey), binding: await binding(d.device) };
  }

  async post(caller: TestLinkDevice, entry: Record<string, unknown>, path = "/v1/devices", expected = this.head): Promise<Response> {
    const res = await api(path, {
      method: "POST",
      headers: { Authorization: `Bearer ${caller.token}` },
      body: JSON.stringify({ expectedVersion: expected, entry }),
    });
    if (res.status === 201) {
      this.head = entry.version as number;
      this.last = entry;
    }
    return res;
  }

  async genesis(d: TestLinkDevice): Promise<Response> {
    return this.post(d, await this.entry(d, "genesis", { device: await this.device(d, [d.deviceId]) }));
  }

  async add(signer: TestLinkDevice, n: TestLinkDevice, listed: string[]): Promise<Response> {
    return this.post(signer, await this.entry(signer, "add", { device: await this.device(n, [...listed, n.deviceId]) }));
  }

  async remove(signer: TestLinkDevice, id: string, reason = "removed"): Promise<Response> {
    return this.post(signer, await this.entry(signer, "remove", { deviceId: id, reason }), "/v1/devices/revoke");
  }
}
