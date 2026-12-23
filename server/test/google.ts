// A stand-in for Google's key endpoints: locally generated RSA keys, served by a mocked `fetch`. No test ever calls
// Google (or any network).
import { exportJWK, generateKeyPair, type JWK, SignJWT, type JWTPayload } from "jose";
import { vi } from "vitest";

export const PROJECT_ID = "tarra-code-test";
export const PROJECT_NUMBER = "123456789012";
export const FIREBASE_JWKS = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
export const APP_CHECK_JWKS = "https://firebaseappcheck.googleapis.com/v1/jwks";
export const GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";

export interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  jwk: JWK;
}

export async function rsaKey(kid: string): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  return { kid, privateKey, jwk };
}

export interface Google {
  firebase: SigningKey[];
  appCheck: SigningKey[];
  /** Calls per URL. */
  calls: Map<string, number>;
  /** Answer for the GraphQL Analytics API, when a test sets one. */
  graphql?: () => Response;
  /** Requests that reached the GraphQL endpoint. */
  graphqlBodies: string[];
  cacheControl: string;
  /** Further endpoints a test serves (Google's token endpoint and FCM); `undefined` falls through to 599. */
  extra?: (request: Request) => Promise<Response | undefined>;
}

/** Replaces global `fetch` (the Worker runs in the test's isolate) with the key endpoints of `google`. */
export function serveGoogle(google: Google): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    google.calls.set(request.url, (google.calls.get(request.url) ?? 0) + 1);
    const keys = (set: SigningKey[]): Response =>
      new Response(JSON.stringify({ keys: set.map((k) => k.jwk) }), {
        headers: { "Content-Type": "application/json", "Cache-Control": google.cacheControl },
      });
    if (request.url === FIREBASE_JWKS) {
      return keys(google.firebase);
    }
    if (request.url === APP_CHECK_JWKS) {
      return keys(google.appCheck);
    }
    if (request.url === GRAPHQL && google.graphql !== undefined) {
      google.graphqlBodies.push(await request.text());
      return google.graphql();
    }
    const extra = await google.extra?.(request);
    if (extra !== undefined) {
      return extra;
    }
    return new Response("unexpected outbound call", { status: 599 });
  });
}

export async function newGoogle(): Promise<Google> {
  return {
    firebase: [await rsaKey("fb1")],
    appCheck: [await rsaKey("ac1")],
    calls: new Map(),
    graphqlBodies: [],
    cacheControl: "public, max-age=3600",
  };
}

const now = (): number => Math.floor(Date.now() / 1000);

/** A Firebase ID token as Google would issue it; `claims` and `header` override any field. */
export async function idToken(
  key: SigningKey,
  claims: JWTPayload = {},
  header: Record<string, unknown> = {},
): Promise<string> {
  const t = now();
  return new SignJWT({
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    aud: PROJECT_ID,
    sub: "firebase-user-1",
    iat: t - 10,
    exp: t + 3000,
    auth_time: t - 20,
    email: "person@example.com",
    name: "Canary Person",
    firebase: { sign_in_provider: "google.com", identities: { "google.com": ["109876543210"] } },
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: key.kid, typ: "JWT", ...header })
    .sign(key.privateKey);
}

/** An App Check token as Firebase would issue it. */
export async function appCheckToken(key: SigningKey, claims: JWTPayload = {}): Promise<string> {
  const t = now();
  return new SignJWT({
    iss: `https://firebaseappcheck.googleapis.com/${PROJECT_NUMBER}`,
    aud: [`projects/${PROJECT_NUMBER}`, `projects/${PROJECT_ID}`],
    sub: "1:123456789012:android:0a1b2c3d4e5f",
    iat: t - 10,
    exp: t + 3000,
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: key.kid, typ: "JWT" })
    .sign(key.privateKey);
}
