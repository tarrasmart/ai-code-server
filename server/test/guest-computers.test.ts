// (branch): guest computers, which no screen lists or removes, never lock an account out of new devices.
// They have their own cap (MAX_GUEST_COMPUTERS); a new computer at the cap replaces the one used longest ago that holds
// no share; listed computers and phones keep the 30-row cap.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { MAX_DEVICE_ROWS, MAX_GUEST_COMPUTERS } from "../src/devices/route";
import { deviceToken, newDevice, register, registerBody, signIn, testId, type TestDevice } from "./accounts";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import { errorCode } from "./link";

let google: Google;

beforeAll(async () => {
  google = await newGoogle();
});

beforeEach(() => {
  clearJwksCache();
  serveGoogle(google);
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface Sessions {
  accountId: string;
  app: string;
  connector: string;
}

async function sessions(): Promise<Sessions> {
  const sub = `guest-pc-${crypto.randomUUID()}`;
  const app = await signIn(google, sub);
  const connector = await signIn(google, sub, true);
  return { accountId: app.accountId, app: app.session, connector: connector.session };
}

async function computer(s: Sessions, usedAt?: number): Promise<TestDevice> {
  const d = await newDevice();
  const res = await register(s.connector, await registerBody(d, "connector"));
  expect(res.status).toBe(201);
  if (usedAt !== undefined) {
    await env.DB.prepare("UPDATE devices SET last_used_at = ? WHERE device_id = ?").bind(usedAt, d.deviceId).run();
  }
  return d;
}

async function status(deviceId: string): Promise<string | undefined> {
  return (await env.DB.prepare("SELECT status FROM devices WHERE device_id = ?").bind(deviceId).first<{ status: string }>())?.status;
}

describe("guest computers and the row cap (F-3)", () => {
  it("lets phones register beside 20 guest computers, which no longer count towards the 30 rows", async () => {
    const s = await sessions();
    // Rows as they were before this fix: 20 guest computers written straight into the table.
    for (let i = 0; i < 20; i++) {
      const d = await newDevice();
      await env.DB.prepare(
        "INSERT INTO devices (device_id, account_id, kind, client, status, identity_key, noise_key, noise_key_sig, noise_not_after, proto_major, proto_minor, added_at, last_used_at) " +
          "VALUES (?, ?, 'computer', 'connector', 'guest', randomblob(32), randomblob(32), randomblob(64), 0, 1, 0, ?, NULL)",
      )
        .bind(d.deviceId, s.accountId, Date.now() - 1000 + i)
        .run();
    }
    for (let i = 0; i < MAX_DEVICE_ROWS - 20; i++) {
      expect((await register(s.app, await registerBody(await newDevice()))).status, `phone ${i + 1}`).toBe(201);
    }
    // 30 rows in all, yet a phone still registers: the 30 count phones and listed devices only.
    const phone = await register(s.app, await registerBody(await newDevice()));
    expect(phone.status).toBe(201);
    // And a computer registers too: the guest computers used longest ago make room, down to the cap.
    await computer(s);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE account_id = ? AND kind = 'computer' AND status = 'guest'")
      .bind(s.accountId)
      .first<{ n: number }>();
    expect(left?.n).toBe(MAX_GUEST_COMPUTERS);
  });

  it(`keeps at most ${MAX_GUEST_COMPUTERS} guest computers: the one used longest ago makes room and its token is refused`, async () => {
    const s = await sessions();
    const base = Date.now() - 100_000;
    const pcs: TestDevice[] = [];
    for (let i = 0; i < MAX_GUEST_COMPUTERS; i++) {
      pcs.push(await computer(s, base + i));
    }
    const oldest = pcs[0]!;
    const token = (await deviceToken(oldest)).body.deviceToken as string;
    const next = await computer(s);
    expect(await status(oldest.deviceId)).toBe("removed");
    expect(await status(next.deviceId)).toBe("guest");
    for (const pc of pcs.slice(1)) {
      expect(await status(pc.deviceId)).toBe("guest");
    }
    const res = await api("/v1/devices", { headers: { Authorization: `Bearer ${token}` } });
    expect([res.status, await errorCode(res)]).toEqual([403, "device_removed"]);
  });

  it("never replaces a listed computer, or a guest computer that holds a share; full of those it says device_rows", async () => {
    const s = await sessions();
    const base = Date.now() - 100_000;
    const listed = await computer(s, base - 50_000);
    await env.DB.prepare("UPDATE devices SET status = 'listed' WHERE device_id = ?").bind(listed.deviceId).run();
    const sharers: TestDevice[] = [];
    for (let i = 0; i < MAX_GUEST_COMPUTERS; i++) {
      const pc = await computer(s, base + i);
      await env.DB.prepare(
        "INSERT INTO shares (share_id, owner_account_id, owner_device_id, role, state, created_at, expires_at, extended) VALUES (?, ?, ?, 'terminal', 'active', ?, ?, 0)",
      )
        .bind(testId(), s.accountId, pc.deviceId, Date.now(), Date.now() + 3_600_000)
        .run();
      sharers.push(pc);
    }
    const extra = await newDevice();
    const refused = await register(s.connector, await registerBody(extra, "connector"));
    expect([refused.status, await errorCode(refused)]).toEqual([429, "device_rows"]);
    expect(await status(listed.deviceId)).toBe("listed");
    for (const pc of sharers) {
      expect(await status(pc.deviceId)).toBe("guest");
    }
  });
});
