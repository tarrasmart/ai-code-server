// Account sessions and device tokens: HS256 JWTs under the Worker secret SESSION_KEY, `kid` naming
// the key so it can rotate. `typ` keeps the two kinds apart, so one can never be used as the other.
import { jwtVerify, SignJWT, type JWTPayload } from "jose";
import { requireKeyring } from "../crypto/keyring";
import type { Env } from "../env";
import { ApiError } from "../http/errors";
import { isId } from "../http/ids";

/** Lifetime of both token kinds: 1 h. */
export const TOKEN_TTL_S = 3600;
const ISSUER = "tarra-code";

export interface AccountSession {
  accountId: string;
  /** `fuid` claim: the `accounts.fuid_hash` of the session's Firebase user. */
  fuid: string;
  /**
   * `gid` claim: the keyed tags of the Google account behind the Firebase user (`google-id.ts`), when
   * its ID token named one. They stay the same after an account deletion, while `fuid` does not (a new Firebase user).
   */
  gid?: string;
  /** Firebase `auth_time`, seconds; "recent sign-in" reads it. */
  at: number;
  /**
   * Set only for a session that is not the app's: the desktop connector's, which `POST /v1/devices/register` alone accepts, and the web
   * deletion page's, which only `GET /v1/account/export` and `DELETE /v1/account` accept.
   */
  cli?: SessionClient;
  email?: string;
  name?: string;
}

/** The clients whose sessions carry a `cli` claim; the app's session has none. */
export type SessionClient = "connector" | "web";

export type Plan = "free" | "pro";

export interface DeviceToken {
  accountId: string;
  deviceId: string;
  plan: Plan;
  listed: boolean;
  /** Expiry of a verified token, Unix ms; set by `verifyDeviceToken`, ignored when signing. */
  expiresAt?: number;
}

async function sign(env: Env, typ: "acct" | "dev", claims: JWTPayload, subject: string): Promise<{ token: string; expiresAt: number }> {
  const [key] = requireKeyring(env.SESSION_KEY, "SESSION_KEY");
  if (key === undefined) {
    throw new ApiError("internal");
  }
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ ...claims, typ })
    .setProtectedHeader({ alg: "HS256", kid: key.kid })
    .setIssuer(ISSUER)
    .setSubject(subject)
    .setIssuedAt(now)
    .setExpirationTime(now + TOKEN_TTL_S)
    .sign(key.bytes);
  return { token, expiresAt: (now + TOKEN_TTL_S) * 1000 };
}

async function verify(env: Env, typ: "acct" | "dev", token: string): Promise<JWTPayload> {
  const keys = requireKeyring(env.SESSION_KEY, "SESSION_KEY");
  try {
    const { payload } = await jwtVerify(
      token,
      (header) => {
        const key = keys.find((k) => k.kid === header.kid);
        if (key === undefined) {
          throw new Error("unknown kid");
        }
        return key.bytes;
      },
      { algorithms: ["HS256"], issuer: ISSUER, requiredClaims: ["exp", "iat", "sub", "typ"] },
    );
    if (payload.typ !== typ || !isId(payload.sub)) {
      throw new Error("wrong token kind");
    }
    return payload;
  } catch {
    throw new ApiError("unauthenticated");
  }
}

export function signAccountSession(env: Env, s: AccountSession): Promise<{ token: string; expiresAt: number }> {
  const claims: JWTPayload = { fuid: s.fuid, at: s.at };
  if (s.gid !== undefined) {
    claims.gid = s.gid;
  }
  if (s.cli !== undefined) {
    claims.cli = s.cli;
  }
  if (s.email !== undefined) {
    claims.email = s.email;
  }
  if (s.name !== undefined) {
    claims.name = s.name;
  }
  return sign(env, "acct", claims, s.accountId);
}

export async function verifyAccountSession(env: Env, token: string): Promise<AccountSession> {
  const p = await verify(env, "acct", token);
  if (typeof p.fuid !== "string" || typeof p.at !== "number" || (p.cli !== undefined && p.cli !== "connector" && p.cli !== "web")) {
    throw new ApiError("unauthenticated");
  }
  const session: AccountSession = { accountId: p.sub as string, fuid: p.fuid, at: p.at };
  if (typeof p.gid === "string") {
    session.gid = p.gid;
  }
  if (p.cli === "connector" || p.cli === "web") {
    session.cli = p.cli;
  }
  if (typeof p.email === "string") {
    session.email = p.email;
  }
  if (typeof p.name === "string") {
    session.name = p.name;
  }
  return session;
}

export function signDeviceToken(env: Env, t: DeviceToken): Promise<{ token: string; expiresAt: number }> {
  return sign(env, "dev", { dev: t.deviceId, plan: t.plan, listed: t.listed }, t.accountId);
}

export async function verifyDeviceToken(env: Env, token: string): Promise<DeviceToken> {
  const p = await verify(env, "dev", token);
  if (!isId(p.dev) || (p.plan !== "free" && p.plan !== "pro") || typeof p.listed !== "boolean") {
    throw new ApiError("unauthenticated");
  }
  return { accountId: p.sub as string, deviceId: p.dev, plan: p.plan, listed: p.listed, expiresAt: (p.exp as number) * 1000 };
}

/** The bearer value of `Authorization`, or `401 unauthenticated`. */
export function bearer(header: string | undefined): string {
  if (header === undefined || !header.startsWith("Bearer ")) {
    throw new ApiError("unauthenticated");
  }
  const token = header.slice(7).trim();
  if (token.length === 0 || token.length > 8192) {
    throw new ApiError("unauthenticated");
  }
  return token;
}
