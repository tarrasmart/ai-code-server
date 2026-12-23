import { describe, expect, it } from "vitest";
import { checkChallenge, makeChallenge } from "../src/auth/challenge";
import { fromBase64Url, toBase64Url } from "../src/crypto/encoding";
import { canonicalJson } from "../src/crypto/jcs";
import { parseKeyring } from "../src/crypto/keyring";
import { seal, unseal } from "../src/crypto/seal";

const keyring = (spec: string) => {
  const keys = parseKeyring(spec);
  if (keys === null) {
    throw new Error("bad keyring");
  }
  return keys;
};
const k = (kid: string, fill: number): string => `${kid}:${Buffer.alloc(32, fill).toString("base64url")}`;

describe("standard building blocks", () => {
  it("JCS sorts keys, keeps integers and refuses what signed documents may not hold (RFC 8785)", () => {
    expect(canonicalJson({ b: 1, a: [true, "x\u0000é"], c: { z: 0, y: -5 } })).toBe('{"a":[true,"x\\u0000é"],"b":1,"c":{"y":-5,"z":0}}');
    expect(canonicalJson({ "€": 1, "\r": 2, "1": 3 })).toBe('{"\\r":2,"1":3,"€":1}');
    expect(canonicalJson({ a: 1.5 })).toBeNull();
    expect(canonicalJson({ a: null })).toBeNull();
    expect(canonicalJson({ a: 2 ** 60 })).toBeNull();
  });

  it("base64url is strict: no padding, no other alphabet, canonical only", () => {
    expect(toBase64Url(new Uint8Array([251, 255]))).toBe("-_8");
    expect(fromBase64Url("-_8")).toEqual(new Uint8Array([251, 255]));
    for (const bad of ["-_8=", "+/8", "a", "-_9"]) {
      expect(fromBase64Url(bad)).toBeNull();
    }
  });

  it("keyrings need a short key ID and 32 bytes, no duplicates", () => {
    expect(parseKeyring(`${k("s2", 1)},${k("s1", 2)}`)?.map((e) => e.kid)).toEqual(["s2", "s1"]);
    for (const bad of [undefined, "", "s1", "s1:AAAA", `KEY1:${Buffer.alloc(32).toString("base64url")}`, `${k("s1", 1)},${k("s1", 2)}`, `${k("s1", 1)}:x`]) {
      expect(parseKeyring(bad)).toBeNull();
    }
  });

  it("sealed values open only for their own slot and row, under a listed key", async () => {
    const keys = keyring(`${k("k2", 5)},${k("k1", 6)}`);
    const sealed = await seal(keys, "accounts.fuid_sealed", "row-1", new TextEncoder().encode("uid"));
    expect(new TextDecoder().decode((await unseal(keys, "accounts.fuid_sealed", "row-1", sealed)) ?? new Uint8Array())).toBe("uid");
    expect(await unseal(keys, "accounts.fuid_sealed", "row-2", sealed)).toBeNull();
    expect(await unseal(keys, "deletions.fuid_sealed", "row-1", sealed)).toBeNull();
    expect(await unseal(keyring(k("k1", 6)), "accounts.fuid_sealed", "row-1", sealed)).toBeNull();
    const rotated = keyring(`${k("k3", 7)},${k("k2", 5)}`);
    expect(await unseal(rotated, "accounts.fuid_sealed", "row-1", sealed)).not.toBeNull();
    sealed[sealed.length - 1] = (sealed[sealed.length - 1] ?? 0) ^ 1;
    expect(await unseal(keys, "accounts.fuid_sealed", "row-1", sealed)).toBeNull();
  });

  it("challenges verify under a rotated key and only for their device", async () => {
    const old = keyring(k("ch1", 9));
    const now = Date.now();
    const challenge = await makeChallenge(old, "dev-a", now);
    expect(challenge).toHaveLength(40);
    expect(await checkChallenge(keyring(`${k("ch2", 8)},${k("ch1", 9)}`), "dev-a", challenge, now)).toBe("ok");
    expect(await checkChallenge(keyring(k("ch2", 8)), "dev-a", challenge, now)).toBe("invalid");
    expect(await checkChallenge(old, "dev-b", challenge, now)).toBe("invalid");
    expect(await checkChallenge(old, "dev-a", challenge, now + 120_001)).toBe("expired");
    expect(await checkChallenge(old, "dev-a", challenge.subarray(0, 39), now)).toBe("invalid");
  });
});
