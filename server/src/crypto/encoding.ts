// Encodings: base64url without padding for binary in JSON, UTF-8 for text.

const encoder = new TextEncoder();
const B64URL = /^[A-Za-z0-9_-]*$/;

export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Strict base64url without padding; null for anything else (wrong alphabet, padding, impossible length). */
export function fromBase64Url(text: string): Uint8Array | null {
  if (!B64URL.test(text) || text.length % 4 === 1) {
    return null;
  }
  const padded = text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (text.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return null;
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return toBase64Url(out) === text ? out : null;
}

/** Decodes base64url and requires an exact byte length (keys, signatures, hashes). */
export function bytesOfLength(value: unknown, length: number): Uint8Array | null {
  if (typeof value !== "string") {
    return null;
  }
  const bytes = fromBase64Url(value);
  return bytes !== null && bytes.length === length ? bytes : null;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

/** A D1 BLOB as read back (D1 returns an array of numbers; local runs may give an ArrayBuffer). */
export type D1Blob = number[] | ArrayBuffer;

export function blobBytes(value: D1Blob): Uint8Array {
  return new Uint8Array(value);
}
