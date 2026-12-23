// Signs in through the real route and registers devices with real Ed25519 keys (WebCrypto).
import { env } from "cloudflare:workers";
import { canonicalJson } from "../src/crypto/jcs";
import { SCOPES, ipSubject } from "../src/limits/limits";
import { api } from "./client";
import { appCheckToken, type Google, idToken } from "./google";

const encoder = new TextEncoder();
let ipCounter = 0;
let idCounter = 0;

export function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** A fresh, valid 26-character ID, unique per call. */
export function testId(): string {
  idCounter += 1;
  const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
  let n = idCounter;
  let tail = "";
  for (let i = 0; i < 6; i++) {
    tail = alphabet[n % 32] + tail;
    n = Math.floor(n / 32);
  }
  const random = Array.from(crypto.getRandomValues(new Uint8Array(19)), (b) => alphabet[b % 32]).join("");
  return `0${random}${tail}`;
}

/** A client IP no other call has used, so the per-IP limit never couples tests. */
export function nextIp(): string {
  ipCounter += 1;
  const [a, b] = crypto.getRandomValues(new Uint8Array(2));
  return `10.${a}.${b}.${ipCounter % 250}`;
}

export async function signIn(google: Google, sub: string, connector = false): Promise<{ session: string; accountId: string }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${await idToken(google.firebase[0]!, { sub })}`,
    "CF-Connecting-IP": nextIp(),
  };
  if (!connector) {
    headers["X-Firebase-AppCheck"] = await appCheckToken(google.appCheck[0]!);
  }
  const res = await api("/v1/account/session", {
    method: "POST",
    headers,
    body: JSON.stringify(connector ? { client: "connector" } : {}),
  });
  if (res.status !== 200) {
    throw new Error(`sign-in failed: ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as { accountSession: string; accountId: string };
  return { session: body.accountSession, accountId: body.accountId };
}

export interface TestDevice {
  deviceId: string;
  identity: CryptoKeyPair;
  identityKey: Uint8Array;
}

export async function newDevice(): Promise<TestDevice> {
  const identity = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const identityKey = new Uint8Array((await crypto.subtle.exportKey("raw", identity.publicKey)) as ArrayBuffer);
  return { deviceId: testId(), identity, identityKey };
}

export async function signWith(key: CryptoKey, context: string, payload: Uint8Array): Promise<Uint8Array> {
  const message = new Uint8Array([...encoder.encode(context), 0, ...payload]);
  return new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, message));
}

/** A Noise-key binding signed by the device's identity key. */
export async function binding(device: TestDevice, overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const doc: Record<string, unknown> = {
    v: 1,
    deviceId: device.deviceId,
    noiseKey: b64url(crypto.getRandomValues(new Uint8Array(32))),
    notAfter: Date.now() + 30 * 86_400_000,
    ...overrides,
  };
  const sig = await signWith(device.identity.privateKey, "tarra-link/noise-binding/v1", encoder.encode(canonicalJson(doc)!));
  return { ...doc, sig: b64url(sig) };
}

export async function registerBody(device: TestDevice, client: "app" | "connector" = "app"): Promise<Record<string, unknown>> {
  return {
    deviceId: device.deviceId,
    kind: client === "app" ? "phone" : "computer",
    identityKey: b64url(device.identityKey),
    binding: await binding(device),
    protocol: { major: 1, minor: 0 },
    client,
  };
}

export function register(session: string, body: unknown): Promise<Response> {
  return api("/v1/devices/register", {
    method: "POST",
    headers: { Authorization: `Bearer ${session}` },
    body: JSON.stringify(body),
  });
}

export async function deviceToken(device: TestDevice): Promise<{ status: number; body: Record<string, unknown> }> {
  const ch = await api("/v1/device/challenge", { method: "POST", body: JSON.stringify({ deviceId: device.deviceId }) });
  const { challenge } = (await ch.json()) as { challenge: string };
  const sig = await signWith(device.identity.privateKey, "tarra-code/device-token/v1", Buffer.from(challenge, "base64url"));
  const res = await api("/v1/device/token", {
    method: "POST",
    body: JSON.stringify({ deviceId: device.deviceId, challenge, sig: b64url(sig) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Signs in, registers a phone and returns its device token. */
export async function readyDevice(google: Google, sub: string): Promise<{ accountId: string; session: string; device: TestDevice; token: string }> {
  const { session, accountId } = await signIn(google, sub);
  const device = await newDevice();
  const reg = await register(session, await registerBody(device));
  if (reg.status !== 201) {
    throw new Error(`register failed: ${reg.status}`);
  }
  const token = await deviceToken(device);
  return { accountId, session, device, token: token.body.deviceToken as string };
}

/** Spends `n` hits of a limiter bucket straight on its Durable Object, as `n` earlier requests would have. */
export async function spend(scope: keyof typeof SCOPES, subject: string, n: number): Promise<void> {
  const rule = SCOPES[scope];
  const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`${scope}:${subject}`));
  for (let i = 0; i < n; i++) {
    const hit = await stub.hit(scope, rule.limit, rule.windowMs, rule.persist);
    if (!hit.ok) {
      throw new Error(`bucket ${scope} full after ${i} hits`);
    }
  }
}

/**
 * Spends `n` of buckets kept together in one object of an account (`<scope>:<accountId>`, one row), as
 * the Worker counts them: `items` name each bucket's scope and key (`d:<deviceId>`, `h`, `a`).
 */
export async function spendMany(object: string, items: { scope: keyof typeof SCOPES; key: string }[], n: number): Promise<void> {
  const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(object));
  const day = 86_400_000;
  const mapped = items.map((i) => {
    const rule = SCOPES[i.scope];
    return rule.windowMs === day ? { key: i.key, limit: rule.limit } : { key: i.key, limit: rule.limit, windowMs: rule.windowMs };
  });
  // In batches at once (the object counts them one by one), so the day buckets of thousands fill in seconds.
  for (let done = 0; done < n; ) {
    const batch = Math.min(250, n - done);
    const hits = await Promise.all(Array.from({ length: batch }, () => stub.hitMany(object.split(":")[0] as string, day, mapped)));
    if (hits.some((h) => !h.ok)) {
      throw new Error(`bucket ${object} full within hits ${done} to ${done + batch}`);
    }
    done += batch;
  }
}

/** The limiter subject of an IP (HMAC of the address, as the Worker computes it). */
export function ipKey(ip: string): Promise<string> {
  return ipSubject(env, ip);
}
