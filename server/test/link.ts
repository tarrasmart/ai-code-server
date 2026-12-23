// Link test helpers: Pro accounts with listed devices through the real routes, room and relay sockets with device
// tokens, envelopes, and a stand-in for Google's token endpoint and FCM that records every call.
import { env } from "cloudflare:workers";
import { syncGlobalBudget } from "../src/link/global-budget";
import { importSPKI, jwtVerify, type JWTPayload } from "jose";
import {
  deviceToken,
  newDevice,
  register,
  registerBody,
  signIn,
  testId,
  type TestDevice,
} from "./accounts";
import { api } from "./client";
import type { Google } from "./google";

export const CANARY = "LINK-CANARY-7f3a";
export const FCM_SEND =
  "https://fcm.googleapis.com/v1/projects/tarra-code-test/messages:send";
export const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";

export interface TestAccount {
  accountId: string;
  session: string;
}

export interface TestLinkDevice {
  device: TestDevice;
  deviceId: string;
  token: string;
}

let counter = 0;

/** A signed-in account; `pro` and `trial` add a live purchase before any device token is issued. */
export async function account(
  google: Google,
  plan: "pro" | "trial" | "free" = "pro",
): Promise<TestAccount> {
  counter += 1;
  const { session, accountId } = await signIn(
    google,
    `link-${counter}-${crypto.randomUUID()}`,
  );
  if (plan !== "free") {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO purchases (token_hash, token_sealed, product_id, base_plan, offer, plan, source, play_state, period_end, " +
        "checked_at, next_check_at, account_id, state_since, created_at) " +
        "VALUES (?, x'00', 'code_pro', 'monthly', ?, 'pro', 'subscription', ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(
        `hash-${accountId}`,
        plan === "trial" ? "trial14" : null,
        plan === "trial" ? "trial" : "active",
        now + 86_400_000,
        now,
        now,
        accountId,
        now,
        now,
      )
      .run();
  }
  return { accountId, session };
}

/** Registers a device; `listed` marks it as in the signed device list (`POST /v1/devices`). */
export async function addDevice(
  acc: TestAccount,
  listed = true,
): Promise<TestLinkDevice> {
  const device = await newDevice();
  const res = await register(acc.session, await registerBody(device));
  if (res.status !== 201) {
    throw new Error(`register failed: ${res.status}`);
  }
  if (listed) {
    await env.DB.prepare(
      "UPDATE devices SET status = 'listed' WHERE device_id = ?",
    )
      .bind(device.deviceId)
      .run();
  }
  const token = await deviceToken(device);
  // `POST /v1/device/token` must answer 200, else a later call sends `Bearer undefined` and fails far from the cause.
  if (token.status !== 200 || typeof token.body.deviceToken !== "string") {
    throw new Error(`device token failed: ${token.status} ${JSON.stringify(token.body)}`);
  }
  return {
    device,
    deviceId: device.deviceId,
    token: token.body.deviceToken,
  };
}

export async function setPushToken(
  d: TestLinkDevice,
  fcmToken: string,
): Promise<void> {
  const res = await api("/v1/devices/push", {
    method: "PUT",
    headers: { Authorization: `Bearer ${d.token}` },
    body: JSON.stringify({ fcmToken }),
  });
  if (res.status !== 204) {
    throw new Error(`push token failed: ${res.status}`);
  }
}

/**
 * How long a test waits for a message or a condition that must arrive. It only bounds a hang (a wait that never ends
 * fails after it), so it is far above any healthy time: on a busy machine a 2 s test can take 50 s. Checks that
 * nothing arrives pass an explicit short time (300 ms) and are not affected.
 */
export const MESSAGE_WAIT_MS = 30_000;

export interface Client {
  ws: WebSocket;
  next(timeoutMs?: number): Promise<string | ArrayBuffer>;
  nextJson(timeoutMs?: number): Promise<Record<string, unknown>>;
  nextOfType(
    type: string,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  /** Raw text of the next message of `type`. */
  nextTextOfType(type: string, timeoutMs?: number): Promise<string>;
  closed: Promise<{ code: number; reason: string }>;
  send(value: unknown): void;
}

/** Opens a WebSocket route; answers the error response when the upgrade is refused. */
export async function open(
  path: string,
  token: string,
): Promise<Client | Response> {
  const res = await api(path, {
    headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
  });
  if (res.status !== 101 || res.webSocket === null) {
    return res;
  }
  const ws = res.webSocket;
  ws.binaryType = "arraybuffer";
  const queue: (string | ArrayBuffer)[] = [];
  const waiters: ((m: string | ArrayBuffer) => void)[] = [];
  let resolveClosed: (v: { code: number; reason: string }) => void = () =>
    undefined;
  const closed = new Promise<{ code: number; reason: string }>((r) => {
    resolveClosed = r;
  });
  ws.addEventListener("message", (e) => {
    const data = e.data as string | ArrayBuffer;
    const waiter = waiters.shift();
    if (waiter !== undefined) {
      waiter(data);
    } else {
      queue.push(data);
    }
  });
  ws.addEventListener("close", (e) =>
    resolveClosed({ code: e.code, reason: e.reason }),
  );
  ws.accept();
  const next = (timeoutMs = MESSAGE_WAIT_MS): Promise<string | ArrayBuffer> => {
    const queued = queue.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.indexOf(waiter);
        if (i >= 0) {
          waiters.splice(i, 1);
        }
        reject(new Error("timeout waiting for a message"));
      }, timeoutMs);
      const waiter = (m: string | ArrayBuffer): void => {
        clearTimeout(timer);
        resolve(m);
      };
      waiters.push(waiter);
    });
  };
  const nextText = async (timeoutMs?: number): Promise<string> => {
    const m = await next(timeoutMs);
    if (typeof m !== "string") {
      throw new Error("expected a text message");
    }
    return m;
  };
  const nextTextOfType = async (
    type: string,
    timeoutMs?: number,
  ): Promise<string> => {
    for (;;) {
      const text = await nextText(timeoutMs);
      if ((JSON.parse(text) as { type?: unknown }).type === type) {
        return text;
      }
    }
  };
  return {
    ws,
    next,
    nextJson: async (timeoutMs) =>
      JSON.parse(await nextText(timeoutMs)) as Record<string, unknown>,
    nextOfType: async (type, timeoutMs) =>
      JSON.parse(await nextTextOfType(type, timeoutMs)) as Record<
        string,
        unknown
      >,
    nextTextOfType,
    closed,
    send: (value) =>
      ws.send(typeof value === "string" ? value : JSON.stringify(value)),
  };
}

export function isClient(value: Client | Response): value is Client {
  return !(value instanceof Response);
}

export async function mustOpen(path: string, token: string): Promise<Client> {
  const c = await open(path, token);
  if (!isClient(c)) {
    throw new Error(`upgrade failed: ${c.status} ${await c.text()}`);
  }
  return c;
}

/** Joins a room and reads its `welcome`. */
export async function join(
  d: TestLinkDevice,
  room: string,
  create = false,
): Promise<{ client: Client; welcome: Record<string, unknown> }> {
  const client = await mustOpen(
    `/v1/signal?room=${encodeURIComponent(room)}${create ? "&create=1" : ""}`,
    d.token,
  );
  const welcome = await client.nextOfType("welcome");
  return { client, welcome };
}

/**
 * An envelope as a client would write it, with the canary in `ct` and deliberately unusual but valid JSON
 * spacing and escapes, so byte-identical forwarding is visible.
 */
export function envelopeText(
  room: string,
  from: string,
  to: string,
  kind = "offer",
  marker = CANARY,
): string {
  const ts = Date.now();
  return (
    `{ "v":1, "kind":"${kind}","room" : "${room}", "from":"${from}","to":"${to}", "ts":${ts},` +
    `"nonce":"kq3Vb9Xw1o2Lr7Tn5sYc8A","enc":"BJ4m\\u0041bc","ct":"${marker}-\\u00e9\\n-${crypto.randomUUID()}","sig":"Y8f2" }`
  );
}

/** A `send` frame around the envelope text, kept as text so the envelope's bytes are exactly known. */
export function sendText(to: string, envText: string, wake?: boolean): string {
  return `{"type":"send","to":"${to}",${wake === undefined ? "" : `"wake":${wake},`}"env":${envText}}`;
}

/** The raw `env` member of a `deliver` message, cut by position (the room writes it last). */
export function rawEnvOf(deliverText: string): string {
  const marker = '"env":';
  const at = deliverText.indexOf(marker);
  return deliverText.slice(at + marker.length, -1);
}

export interface FcmCall {
  body: Record<string, unknown>;
  text: string;
  authorization: string | null;
}

export interface FcmMock {
  tokenRequests: {
    assertion: JWTPayload;
    header: Record<string, unknown>;
    form: Record<string, string>;
  }[];
  sends: FcmCall[];
  /** Answer of FCM for the next sends; 200 by default. */
  status: number;
  /** The JSON body FCM answers with a non-200, non-404 [status]; `{}` when unset. */
  errorBody?: unknown;
}

/** Serves Google's token endpoint (checking the service-account JWT) and FCM's send endpoint. */
export function serveFcm(google: Google): FcmMock {
  const mock: FcmMock = { tokenRequests: [], sends: [], status: 200 };
  const publicKey = importSPKI(env.TEST_FCM_PUBLIC_KEY, "RS256");
  let issued = 0;
  google.extra = async (request) => {
    if (request.url === GOOGLE_TOKEN && request.method === "POST") {
      const form = Object.fromEntries(
        new URLSearchParams(await request.text()),
      );
      const { payload, protectedHeader } = await jwtVerify(
        form.assertion ?? "",
        await publicKey,
        {
          issuer: "fcm-wake@example.invalid",
          audience: GOOGLE_TOKEN,
        },
      );
      mock.tokenRequests.push({
        assertion: payload,
        header: protectedHeader as Record<string, unknown>,
        form,
      });
      issued += 1;
      return Response.json({
        access_token: `ya29.test-${issued}`,
        expires_in: 3599,
        token_type: "Bearer",
      });
    }
    if (request.url === FCM_SEND && request.method === "POST") {
      const text = await request.text();
      mock.sends.push({
        body: JSON.parse(text) as Record<string, unknown>,
        text,
        authorization: request.headers.get("Authorization"),
      });
      if (mock.status === 404) {
        return Response.json(
          {
            error: {
              code: 404,
              status: "NOT_FOUND",
              details: [{ errorCode: "UNREGISTERED" }],
            },
          },
          { status: 404 },
        );
      }
      return mock.status === 200
        ? Response.json({ name: "projects/tarra-code-test/messages/1" })
        : new Response(JSON.stringify(mock.errorBody ?? {}), { status: mock.status });
    }
    return undefined;
  };
  return mock;
}

export async function waitFor(
  check: () => Promise<boolean> | boolean,
  timeoutMs = MESSAGE_WAIT_MS,
): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("condition not met in time");
}

const TABLES = [
  "accounts",
  "devices",
  "push_tokens",
  "device_lists",
  "shares",
  "share_members",
  "purchases",
  "founder_sales",
  "deletions",
  "usage_daily",
  "milestones_daily",
];

/** Every value of every D1 table, as text. */
export async function everyRow(): Promise<string> {
  const decoder = new TextDecoder();
  const parts: string[] = [];
  for (const table of TABLES) {
    const { results } = await env.DB.prepare(`SELECT * FROM ${table}`).all<
      Record<string, unknown>
    >();
    for (const row of results) {
      for (const v of Object.values(row)) {
        parts.push(
          Array.isArray(v)
            ? decoder.decode(new Uint8Array(v as number[]))
            : String(v),
        );
      }
    }
  }
  return parts.join("\n");
}

/** A counter the global budget keeps and the hourly Cron copies to D1: copied first, then read. */
export async function flushedUsage(
  metric: "relay_tickets" | "connection_attempts" | "relay_seconds" | "relay_bytes",
): Promise<number> {
  await syncGlobalBudget(env);
  return usage(metric);
}

export async function usage(metric: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT value FROM usage_daily WHERE day = ? AND metric = ?",
  )
    .bind(new Date().toISOString().slice(0, 10), metric)
    .first<{ value: number }>();
  return row?.value ?? 0;
}

export function accountRoom(
  accountId: string,
): DurableObjectStub<import("../src/link/signal-room").SignalRoom> {
  return env.SIGNAL_ROOM.get(
    env.SIGNAL_ROOM.idFromName(`account:${accountId}`),
  );
}

export async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

// Shares. ---------------------------------------------------------------------------------------------

export const HOUR = 3_600_000;

function bearerJson(
  token: string,
  body: unknown,
  method = "POST",
): RequestInit {
  return {
    method,
    headers: { Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

/** `POST /v1/shares` with the sharing device's token. */
export function postShare(
  d: TestLinkDevice,
  body: Record<string, unknown>,
): Promise<Response> {
  return api("/v1/shares", bearerJson(d.token, body));
}

/** Creates a share through `POST /v1/shares` and answers its ID. */
export async function createShare(
  d: TestLinkDevice,
  role = "view",
  lengthMs = HOUR,
): Promise<string> {
  const shareId = testId();
  const res = await postShare(d, {
    shareId,
    role,
    expiresAt: Date.now() + lengthMs,
  });
  if (res.status !== 201) {
    throw new Error(`share failed: ${res.status} ${await res.text()}`);
  }
  return shareId;
}

/** `POST /v1/shares/:id/join`: an account session asks to join with one of its devices. */
export function joinShare(
  acc: TestAccount,
  shareId: string,
  deviceId: string,
): Promise<Response> {
  return api(
    `/v1/shares/${shareId}/join`,
    bearerJson(acc.session, { deviceId }),
  );
}

export function approveShare(
  d: TestLinkDevice,
  shareId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return api(`/v1/shares/${shareId}/approve`, bearerJson(d.token, body));
}

/** `POST /v1/shares/:id/revoke` with any bearer: the sharing device's token or the owner's account session. */
export function revokeShare(
  bearer: string,
  shareId: string,
  body: Record<string, unknown> = {},
): Promise<Response> {
  return api(`/v1/shares/${shareId}/revoke`, bearerJson(bearer, body));
}

/** Writes a share member straight into D1, for rooms that need a member without the join round trip. */
export async function addMember(
  shareId: string,
  acc: TestAccount,
  deviceId: string,
  state: "allowed" | "requested" = "allowed",
): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO share_members (share_id, account_id, device_id, state, requested_at, lapses_at, allowed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      shareId,
      acc.accountId,
      deviceId,
      state,
      now,
      state === "requested" ? now + 120_000 : null,
      state === "allowed" ? now : null,
    )
    .run();
}
