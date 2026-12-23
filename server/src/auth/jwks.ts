// Google's public keys for Firebase ID tokens and App Check tokens, cached as their Cache-Control allows.
import { type JSONWebKeySet, createLocalJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyOptions } from "jose";
import { ApiError } from "../http/errors";
import { logEvent } from "../log/redact";

export const FIREBASE_JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
export const APP_CHECK_JWKS_URL = "https://firebaseappcheck.googleapis.com/v1/jwks";

/** Without a usable max-age the keys are kept 5 minutes; never longer than 6 hours (App Check's own advice). */
const DEFAULT_TTL_MS = 5 * 60_000;
const MAX_TTL_MS = 6 * 3_600_000;
/** An unknown `kid` refetches at most once a minute, so forged tokens cannot make the Worker hammer Google. */
const REFETCH_COOLDOWN_MS = 60_000;

interface Entry {
  keys: JSONWebKeySet;
  fetchedAt: number;
  expiresAt: number;
}

const cache = new Map<string, Entry>();

/** Drops every cached key set (tests). */
export function clearJwksCache(): void {
  cache.clear();
}

function ttlFrom(header: string | null): number {
  const match = header === null ? null : /(?:^|,)\s*max-age=(\d+)/i.exec(header);
  if (match?.[1] === undefined) {
    return DEFAULT_TTL_MS;
  }
  return Math.min(Number(match[1]) * 1000, MAX_TTL_MS);
}

function isKeySet(value: unknown): value is JSONWebKeySet {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { keys?: unknown }).keys) &&
    (value as { keys: unknown[] }).keys.every((k) => typeof k === "object" && k !== null)
  );
}

async function fetchKeys(url: string, now: number): Promise<Entry | null> {
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) {
      return null;
    }
    const body: unknown = await res.json();
    if (!isKeySet(body)) {
      return null;
    }
    const entry = { keys: body, fetchedAt: now, expiresAt: now + ttlFrom(res.headers.get("Cache-Control")) };
    cache.set(url, entry);
    return entry;
  } catch {
    return null;
  }
}

/** Cached keys, refreshed when expired. A failed refresh keeps using the last good set; none at all is `500 internal`. */
async function keysFor(url: string, now: number, refresh: boolean): Promise<Entry> {
  const cached = cache.get(url);
  if (cached !== undefined && !refresh && now < cached.expiresAt) {
    return cached;
  }
  if (cached !== undefined && refresh && now - cached.fetchedAt < REFETCH_COOLDOWN_MS) {
    return cached;
  }
  const fresh = await fetchKeys(url, now);
  if (fresh !== null) {
    return fresh;
  }
  if (cached !== undefined) {
    return cached;
  }
  logEvent("jwks_unavailable", { code: url === FIREBASE_JWKS_URL ? "firebase" : "app_check" });
  throw new ApiError("internal");
}

/**
 * Verifies an RS256 JWT against the key set at `url`. An unknown `kid` refetches the set once (key rotation). Any
 * verification failure is null; only an unreachable key source with nothing cached throws.
 */
export async function verifyWithJwks(
  token: string,
  url: string,
  options: JWTVerifyOptions,
): Promise<{ payload: JWTPayload; header: Record<string, unknown> } | null> {
  const now = Date.now();
  for (const refresh of [false, true]) {
    const entry = await keysFor(url, now, refresh);
    try {
      const result = await jwtVerify(token, createLocalJWKSet(entry.keys), { ...options, algorithms: ["RS256"] });
      return { payload: result.payload, header: result.protectedHeader as Record<string, unknown> };
    } catch (err) {
      if (!(err instanceof errors.JWKSNoMatchingKey) || refresh) {
        return null;
      }
    }
  }
  return null;
}
