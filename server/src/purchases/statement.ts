// The signed entitlement statement: base64url of the JCS bytes of the statement, Ed25519 over
// `"tarra-code/entitlement/v1" || 0x00 || bytes`, and the `kid` of the signing key. The key is the
// Worker secret `ENTITLEMENT_KEY`; the app pins its public halves, current and next.
import { signedMessage } from "../crypto/ed25519";
import { concat, fromBase64Url, toBase64Url, utf8 } from "../crypto/encoding";
import { canonicalJson } from "../crypto/jcs";
import type { Env } from "../env";
import { ApiError } from "../http/errors";
import { logEvent } from "../log/redact";
import type { Plan, PlayState, ProductId } from "./state";

export const ENTITLEMENT_CONTEXT = "tarra-code/entitlement/v1";

/** Key IDs as the app pins them (`PinnedKey`): 1 to 32 of a-z, 0-9 and '-'. */
const KID = /^[a-z0-9-]{1,32}$/;

/** PKCS#8 wrapper of a raw 32-byte Ed25519 private key (RFC 8410): WebCrypto imports Ed25519 private keys this way. */
const PKCS8_PREFIX = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

export interface Statement {
  v: 1;
  plan: Plan;
  source?: "subscription" | "one_time" | "promo" | "team";
  productId?: ProductId;
  basePlan?: string;
  offer?: string;
  playState?: PlayState;
  /** Null for one-time products (Founder never expires). */
  periodEnd?: number | null;
  checkedAt: number;
  tokenHash?: string;
  accountId?: string;
  /** `phone_limit` on `GET /v1/entitlement` for a 4th phone (client rule 4). */
  reason?: "phone_limit";
}

export interface SignedStatement {
  statement: string;
  sig: string;
  kid: string;
}

interface SigningKey {
  secret: string;
  kid: string;
  key: CryptoKey;
}

let cached: SigningKey | undefined;

/** True when the secret is set; a set but broken secret still fails closed with `not_configured`. */
export function signingConfigured(env: Env): boolean {
  return env.ENTITLEMENT_KEY !== undefined && env.ENTITLEMENT_KEY.trim().length > 0;
}

function notConfigured(): never {
  logEvent("config_missing", { code: "entitlement_key" });
  throw new ApiError("not_configured");
}

/**
 * The newest key of `ENTITLEMENT_KEY` ("<kid>:<base64url 32-byte seed>[,...]", newest first). Older entries are kept
 * only so a rotation reads the same shape as the other keyrings; statements are always signed with the first.
 */
async function signingKey(env: Env): Promise<SigningKey> {
  const secret = env.ENTITLEMENT_KEY;
  if (secret === undefined || secret.trim().length === 0) {
    notConfigured();
  }
  if (cached?.secret === secret) {
    return cached;
  }
  const entries = secret.split(",").map((part) => part.trim().split(":"));
  const kids = new Set<string>();
  for (const entry of entries) {
    const [kid, seed, extra] = entry;
    const bytes = seed === undefined ? null : fromBase64Url(seed);
    if (kid === undefined || !KID.test(kid) || bytes === null || bytes.length !== 32 || extra !== undefined || kids.has(kid)) {
      notConfigured();
    }
    kids.add(kid);
  }
  const [kid, seed] = entries[0] as [string, string];
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey("pkcs8", concat(PKCS8_PREFIX, fromBase64Url(seed) as Uint8Array), { name: "Ed25519" }, false, ["sign"]);
  } catch {
    notConfigured();
  }
  cached = { secret, kid, key };
  return cached;
}

/** Fails with `503 not_configured` before any Play call when the signing key is absent or broken. */
export async function requireSigningKey(env: Env): Promise<void> {
  await signingKey(env);
}

/**
 * Signs a statement: fields left `undefined` are absent, JCS bytes (with `null` allowed for `periodEnd`), then Ed25519
 * under the newest key.
 */
export async function signStatement(env: Env, statement: Statement): Promise<SignedStatement> {
  const key = await signingKey(env);
  const present = Object.fromEntries(Object.entries(statement).filter(([, value]) => value !== undefined));
  const text = canonicalJson(present, { nulls: true });
  if (text === null) {
    throw new ApiError("internal");
  }
  const bytes = utf8(text);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key.key, signedMessage(ENTITLEMENT_CONTEXT, bytes)));
  return { statement: toBase64Url(bytes), sig: toBase64Url(sig), kid: key.kid };
}

/** Forgets the imported key (tests). */
export function clearStatementCache(): void {
  cached = undefined;
}
