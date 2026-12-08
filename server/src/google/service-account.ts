// A Google service account's OAuth 2.0 access token from the Worker (RFC 7523 JWT bearer grant, RS256 through
// WebCrypto with `jose`), cached about 55 minutes. The Play Developer API client uses it; FCM keeps its own
// copy of the same steps (push/fcm.ts).
import { importPKCS8, SignJWT } from "jose";

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

/** Access tokens live 1 h; reuse one for about 55 min. */
const TOKEN_REUSE_MS = 55 * 60_000;

interface Account {
  secret: string;
  clientEmail: string;
  keyId: string | undefined;
  key: CryptoKey;
}

/** Why a token could not be had: the secret is absent or broken, or Google refused or failed. */
export class ServiceAccountError extends Error {
  constructor(readonly reason: "missing" | "invalid" | "token", readonly status = 0) {
    super(reason);
    this.name = "ServiceAccountError";
  }
}

/** One service account and scope, with its parsed key and access token kept between requests of one isolate. */
export class ServiceAccountAuth {
  private account: Account | undefined;
  private cached: { secret: string; token: string; reuseUntil: number } | undefined;

  constructor(private readonly scope: string) {}

  /** True when `secret` is present at all; a present but broken secret fails later with `invalid`. */
  static present(secret: string | undefined): secret is string {
    return secret !== undefined && secret.trim().length > 0;
  }

  /** A bearer token; `fresh` skips the cache (after a 401). */
  async token(secret: string | undefined, now: number, fresh = false): Promise<string> {
    const sa = await this.load(secret);
    if (!fresh && this.cached !== undefined && this.cached.secret === sa.secret && now < this.cached.reuseUntil) {
      return this.cached.token;
    }
    return this.fetchToken(sa, now);
  }

  /** Forgets the key and the token (tests; a new secret is picked up without it). */
  clear(): void {
    this.account = undefined;
    this.cached = undefined;
  }

  private async load(secret: string | undefined): Promise<Account> {
    if (!ServiceAccountAuth.present(secret)) {
      throw new ServiceAccountError("missing");
    }
    if (this.account?.secret === secret) {
      return this.account;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(secret);
    } catch {
      throw new ServiceAccountError("invalid");
    }
    const { client_email: clientEmail, private_key: privateKey, private_key_id: keyId } = (parsed ?? {}) as Record<string, unknown>;
    if (typeof clientEmail !== "string" || !clientEmail.includes("@") || typeof privateKey !== "string") {
      throw new ServiceAccountError("invalid");
    }
    let key: CryptoKey;
    try {
      key = await importPKCS8(privateKey, "RS256");
    } catch {
      throw new ServiceAccountError("invalid");
    }
    this.account = { secret, clientEmail, keyId: typeof keyId === "string" ? keyId : undefined, key };
    return this.account;
  }

  private async fetchToken(sa: Account, now: number): Promise<string> {
    const iat = Math.floor(now / 1000);
    const header: { alg: "RS256"; typ: "JWT"; kid?: string } = { alg: "RS256", typ: "JWT" };
    if (sa.keyId !== undefined) {
      header.kid = sa.keyId;
    }
    const assertion = await new SignJWT({ scope: this.scope })
      .setProtectedHeader(header)
      .setIssuer(sa.clientEmail)
      .setAudience(GOOGLE_TOKEN_URL)
      .setIssuedAt(iat)
      .setExpirationTime(iat + 3600)
      .sign(sa.key);
    let res: Response;
    try {
      res = await fetch(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      });
    } catch {
      throw new ServiceAccountError("token");
    }
    const body = res.ok ? ((await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null) : null;
    if (typeof body?.access_token !== "string" || body.access_token.length === 0) {
      throw new ServiceAccountError("token", res.status);
    }
    const lifetimeMs = typeof body.expires_in === "number" ? body.expires_in * 1000 : 3_600_000;
    this.cached = { secret: sa.secret, token: body.access_token, reuseUntil: now + Math.min(TOKEN_REUSE_MS, lifetimeMs - 60_000) };
    return body.access_token;
  }
}
