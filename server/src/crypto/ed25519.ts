// Ed25519 verification through WebCrypto (standard cryptography only).
import { canonicalJson } from "./jcs";
import { bytesOfLength, concat, utf8 } from "./encoding";

export async function verifyEd25519(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): Promise<boolean> {
  if (publicKey.length !== 32 || signature.length !== 64) {
    return false;
  }
  try {
    const key = await crypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, signature, message);
  } catch {
    return false;
  }
}

/** The signed message: `context || 0x00 || payload`. */
export function signedMessage(context: string, payload: Uint8Array): Uint8Array {
  return concat(utf8(context), new Uint8Array([0]), payload);
}

/**
 * Verifies a signed JSON document: `sig` over `context || 0x00 || JCS(doc without "sig")`.
 * False for a missing or malformed `sig` and for documents JCS cannot encode.
 */
export async function verifySignedDocument(
  doc: Record<string, unknown>,
  context: string,
  publicKey: Uint8Array,
): Promise<boolean> {
  const signature = bytesOfLength(doc.sig, 64);
  if (signature === null) {
    return false;
  }
  const { sig: _sig, ...unsigned } = doc;
  const text = canonicalJson(unsigned);
  if (text === null) {
    return false;
  }
  return verifyEd25519(publicKey, signature, signedMessage(context, utf8(text)));
}
