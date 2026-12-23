import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { b64url, testId } from "./accounts";
import { api, captureLogs } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import {
  flushedUsage,
  CANARY,
  type Client,
  account,
  addDevice,
  envelopeText,
  errorCode,
  everyRow,
  isClient,
  join,
  open,
  rawEnvOf,
  sendText,
  usage,
  waitFor,
} from "./link";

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

function roomStub(name: string): DurableObjectStub<import("../src/link/signal-room").SignalRoom> {
  return env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(name));
}

async function storageKeys(name: string): Promise<Map<string, unknown>> {
  return runInDurableObject(roomStub(name), async (_o, state) => state.storage.list());
}

const hex32 = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

describe("SignalRoom", () => {
  it("admits Pro, listed devices with a device token and refuses everything else", async () => {
    const acc = await account(google);
    const a = await addDevice(acc);
    const guest = await addDevice(acc, false);
    const free = await addDevice(await account(google, "free"));
    const noToken = await api("/v1/signal?room=account", { headers: { Upgrade: "websocket" } });
    expect(noToken.status).toBe(401);
    const notUpgrade = await api("/v1/signal?room=account", { headers: { Authorization: `Bearer ${a.token}` } });
    expect(notUpgrade.status).toBe(400);
    for (const room of ["account:other", "share:x", "pair:abc", "", "account&create=1"]) {
      const res = await open(`/v1/signal?room=${room}`, a.token);
      expect(isClient(res) ? 101 : res.status).toBe(400);
    }
    const freeRes = await open("/v1/signal?room=account", free.token);
    expect(isClient(freeRes) ? "" : await errorCode(freeRes)).toBe("plan_required");
    const guestRes = await open("/v1/signal?room=account", guest.token);
    expect(isClient(guestRes) ? "" : await errorCode(guestRes)).toBe("not_member");
    const { client, welcome } = await join(a, "account");
    expect(welcome).toEqual({ type: "welcome", room: `account:${acc.accountId}`, you: a.deviceId, members: [], pending: 0 });
    client.ws.close(1000, "done");
  });

  it("forwards an envelope byte for byte to the named device only, and stores and logs none of it", async () => {
    const acc = await account(google);
    const [a, b, c] = [await addDevice(acc), await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const cb = (await join(b, "account")).client;
    const cc = (await join(c, "account")).client;
    expect((await cc.nextOfType("presence")).online).toEqual(expect.arrayContaining([a.deviceId, b.deviceId, c.deviceId]));
    const envText = envelopeText(room, a.deviceId, b.deviceId);
    let deliver = "";
    const lines = await captureLogs(async () => {
      ca.send(sendText(b.deviceId, envText));
      deliver = await cb.nextTextOfType("deliver");
    });
    expect(rawEnvOf(deliver)).toBe(envText);
    expect(JSON.parse(deliver)).toMatchObject({ type: "deliver", from: a.deviceId });
    cc.send("ping");
    while ((await cc.next()) !== "pong") {
      // Presence updates queued before the answer.
    }
    expect(lines.join("\n")).not.toContain(CANARY);
    expect([...(await storageKeys(room)).keys()]).toEqual([]);
    expect(await everyRow()).not.toContain(CANARY);
    for (const x of [ca, cb, cc]) {
      x.ws.close(1000, "done");
    }
  });

  it("refuses spoofed headers, unknown kinds, binary and oversize frames, and limits each socket to 60 a minute", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const cb = (await join(b, "account")).client;
    const stranger = (await addDevice(await account(google))).deviceId;
    const bad = [
      sendText(b.deviceId, envelopeText(room, b.deviceId, b.deviceId)),
      sendText(b.deviceId, envelopeText(`account:${"0".repeat(26)}`, a.deviceId, b.deviceId)),
      sendText(b.deviceId, envelopeText(room, a.deviceId, a.deviceId)),
      sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "sdp")),
      sendText(a.deviceId, envelopeText(room, a.deviceId, a.deviceId)),
      JSON.stringify({ type: "send", to: b.deviceId, env: "text" }),
      JSON.stringify({ type: "nope" }),
      "[1,2]",
      "not json",
    ];
    for (const frame of bad) {
      ca.send(frame);
      expect(await ca.nextOfType("error")).toMatchObject({ code: "bad_request" });
    }
    ca.send(sendText(stranger, envelopeText(room, a.deviceId, stranger)));
    expect(await ca.nextOfType("error")).toMatchObject({ code: "not_member" });
    for (let i = bad.length + 1; i < 60; i++) {
      ca.send({ type: "presence" });
    }
    ca.send({ type: "presence" });
    expect(await ca.nextOfType("error")).toMatchObject({ code: "rate_limited" });
    expect(await ca.closed).toEqual({ code: 4429, reason: "rate_limited" });

    cb.send(`{"type":"presence","pad":"${"x".repeat(16 * 1024)}"}`);
    expect(await cb.nextOfType("error")).toMatchObject({ code: "too_large" });
    expect((await cb.closed).code).toBe(1009);
    const cb2 = (await join(b, "account")).client;
    cb2.ws.send(new Uint8Array([1, 2, 3]));
    expect((await cb2.closed).code).toBe(1003);
  });

  it("keeps an envelope for an absent listed device up to 10 minutes, delivers it on fetch and deletes it on ack", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const first = envelopeText(room, a.deviceId, b.deviceId, "offer", `${CANARY}-1`);
    const second = envelopeText(room, a.deviceId, b.deviceId, "offer", `${CANARY}-2`);
    ca.send(sendText(b.deviceId, first));
    ca.send(sendText(b.deviceId, second, false));
    await waitFor(async () => (await storageKeys(room)).size === 2);
    const { client: cb, welcome } = await join(b, "account");
    expect(welcome.pending).toBe(2);
    cb.send({ type: "fetch" });
    const got = [await cb.nextTextOfType("deliver"), await cb.nextTextOfType("deliver")];
    expect(got.map(rawEnvOf).sort()).toEqual([first, second].sort());
    const ids = got.map((t) => (JSON.parse(t) as { id: string }).id);
    cb.send({ type: "ack", ids: [ids[0]] });
    await waitFor(async () => (await storageKeys(room)).size === 1);

    // The 10-minute end comes from the alarm.
    await runInDurableObject(roomStub(room), async (_o, state) => {
      for (const [key, value] of await state.storage.list<{ expiresAt: number }>({ prefix: "pending:" })) {
        await state.storage.put(key, { ...value, expiresAt: Date.now() - 1 });
      }
    });
    expect(await runDurableObjectAlarm(roomStub(room))).toBe(true);
    expect([...(await storageKeys(room)).keys()]).toEqual([]);
    expect(await runInDurableObject(roomStub(room), (_o, state) => state.storage.getAlarm())).toBeNull();
    ca.ws.close(1000, "done");
    cb.ws.close(1000, "done");
  });

  it("keeps sockets, counters and pending envelopes correct across hibernation", async () => {
    const acc = await account(google);
    const [a, b, c] = [await addDevice(acc), await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const cb = (await join(b, "account")).client;
    for (let i = 0; i < 30; i++) {
      ca.send({ type: "presence" });
      await ca.nextOfType("presence");
    }
    const kept = envelopeText(room, a.deviceId, c.deviceId);
    ca.send(sendText(c.deviceId, kept));
    await waitFor(async () => (await storageKeys(room)).size === 1);

    await evictDurableObject(roomStub(room));
    cb.send("ping");
    while ((await cb.next()) !== "pong") {
      // Presence updates queued before the answer.
    }
    const envText = envelopeText(room, b.deviceId, a.deviceId);
    cb.send(sendText(a.deviceId, envText));
    expect(rawEnvOf(await ca.nextTextOfType("deliver"))).toBe(envText);
    const { client: cc, welcome } = await join(c, "account");
    expect(welcome).toMatchObject({ pending: 1, members: expect.arrayContaining([a.deviceId, b.deviceId]) });
    cc.send({ type: "fetch" });
    expect(rawEnvOf(await cc.nextTextOfType("deliver"))).toBe(kept);

    await evictDurableObject(roomStub(room));
    for (let i = 0; i < 29; i++) {
      ca.send({ type: "presence" });
      await ca.nextOfType("presence");
    }
    ca.send({ type: "presence" });
    expect(await ca.nextOfType("error")).toMatchObject({ code: "rate_limited" });
    expect((await ca.closed).code).toBe(4429);
    while (((await cb.nextOfType("presence")).online as string[]).includes(a.deviceId)) {
      // Older presence updates first.
    }

    await runInDurableObject(roomStub(room), (_o, state) => {
      for (const ws of state.getWebSockets(b.deviceId)) {
        ws.serializeAttachment({ ...(ws.deserializeAttachment() as object), exp: Date.now() - 1 });
      }
    });
    cb.send({ type: "presence" });
    expect((await cb.closed).code).toBe(4401);
    cc.ws.close(1000, "done");
  });

  it("counts answers as connection attempts by the header kind alone", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const cb = (await join(b, "account")).client;
    const before = await flushedUsage("connection_attempts");
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "answer")));
    await cb.nextOfType("deliver");
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "offer")));
    await cb.nextOfType("deliver");
    // Counted in the socket, handed to the global budget when the room's last socket closes.
    ca.ws.close(1000, "done");
    cb.ws.close(1000, "done");
    await waitFor(async () => (await flushedUsage("connection_attempts")) >= before + 1);
    expect(await flushedUsage("connection_attempts")).toBe(before + 1);
  });

  it("tells the others when a device is removed and closes its socket with 4403", async () => {
    const acc = await account(google);
    const [a, b] = [await addDevice(acc), await addDevice(acc)];
    const room = `account:${acc.accountId}`;
    const ca = (await join(a, "account")).client;
    const cb = (await join(b, "account")).client;
    await roomStub(room).removeDevice(b.deviceId);
    expect(await ca.nextOfType("device_removed")).toEqual({ type: "device_removed", deviceId: b.deviceId });
    expect((await cb.closed).code).toBe(4403);
    ca.ws.close(1000, "done");
  });
});

describe("pairing rooms", () => {
  it("are created by the showing device, joined once by one device of the same account, and give it peer_key", async () => {
    const acc = await account(google);
    const shower = await addDevice(acc);
    const fresh = await addDevice(acc, false);
    const third = await addDevice(acc);
    const foreign = await addDevice(await account(google));
    const name = `pair:${hex32()}`;
    const missing = await open(`/v1/signal?room=${name}`, fresh.token);
    expect(isClient(missing) ? "" : await errorCode(missing)).toBe("not_found");
    const notPair = await open("/v1/signal?room=account&create=1", shower.token);
    expect(isClient(notPair) ? 0 : notPair.status).toBe(400);

    const before = await usage("pairings");
    const ca = (await join(shower, name, true)).client;
    const other = await open(`/v1/signal?room=${name}`, foreign.token);
    expect(isClient(other) ? "" : await errorCode(other)).toBe("different_account");
    const { client: cn, welcome } = await join(fresh, name);
    expect(welcome.members).toEqual([shower.deviceId]);
    const peerKey = await cn.nextOfType("peer_key");
    expect(peerKey).toMatchObject({ type: "peer_key", deviceId: shower.deviceId, identityKey: b64url(shower.device.identityKey) });
    expect(peerKey.binding).toMatchObject({ v: 1, deviceId: shower.deviceId });
    expect(await usage("pairings")).toBe(before + 1);
    const late = await open(`/v1/signal?room=${name}`, third.token);
    expect(isClient(late) ? "" : await errorCode(late)).toBe("not_member");

    const envText = envelopeText(name, fresh.deviceId, shower.deviceId, "noise");
    cn.send(sendText(shower.deviceId, envText));
    expect(rawEnvOf(await ca.nextTextOfType("deliver"))).toBe(envText);

    ca.ws.close(1000, "done");
    cn.ws.close(1000, "done");
    await waitFor(async () => (await storageKeys(name)).size === 0);
    const again = await open(`/v1/signal?room=${name}`, fresh.token);
    expect(isClient(again) ? "" : await errorCode(again)).toBe("not_found");
  });

  it("expire after 5 minutes and close their sockets with 4410", async () => {
    const acc = await account(google);
    const shower = await addDevice(acc);
    const name = `pair:${hex32()}`;
    const ca = (await join(shower, name, true)).client;
    await runInDurableObject(roomStub(name), async (_o, state) => {
      const record = (await state.storage.get<{ expiresAt: number }>("room")) as { expiresAt: number };
      expect(record.expiresAt).toBeGreaterThan(Date.now() + 290_000);
      await state.storage.put("room", { ...record, expiresAt: Date.now() - 1 });
    });
    expect(await runDurableObjectAlarm(roomStub(name))).toBe(true);
    expect(await ca.nextOfType("error")).toMatchObject({ code: "expired" });
    expect((await ca.closed).code).toBe(4410);
    expect((await storageKeys(name)).size).toBe(0);
  });

  it("limit each account to 10 new pairing rooms an hour", async () => {
    const acc = await account(google);
    const shower = await addDevice(acc);
    const clients: Client[] = [];
    for (let i = 0; i < 10; i++) {
      clients.push((await join(shower, `pair:${hex32()}`, true)).client);
    }
    const res = await open(`/v1/signal?room=pair:${hex32()}&create=1`, shower.token);
    expect(isClient(res) ? "" : await errorCode(res)).toBe("rate_limited");
    for (const c of clients) {
      c.ws.close(1000, "done");
    }
  });
});

describe("share rooms", () => {
  it("admit the sharing device and allowed members, Free or not, and nobody else", async () => {
    const owner = await account(google);
    const ownerDevice = await addDevice(owner);
    const guestAcc = await account(google, "free");
    const member = await addDevice(guestAcc);
    const asker = await addDevice(guestAcc);
    const shareId = testId();
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO shares (share_id, owner_account_id, owner_device_id, role, state, created_at, expires_at, extended) VALUES (?, ?, ?, 'terminal', 'active', ?, ?, 0)",
      ).bind(shareId, owner.accountId, ownerDevice.deviceId, now, now + 3_600_000),
      env.DB.prepare(
        "INSERT INTO share_members (share_id, account_id, device_id, state, requested_at, allowed_at) VALUES (?, ?, ?, 'allowed', ?, ?)",
      ).bind(shareId, guestAcc.accountId, member.deviceId, now, now),
    ]);
    const co = (await join(ownerDevice, `share:${shareId}`)).client;
    const cm = (await join(member, `share:${shareId}`)).client;
    const envText = envelopeText(`share:${shareId}`, member.deviceId, ownerDevice.deviceId, "share_hello");
    cm.send(sendText(ownerDevice.deviceId, envText));
    expect(rawEnvOf(await co.nextTextOfType("deliver"))).toBe(envText);
    const refused = await open(`/v1/signal?room=share:${shareId}`, asker.token);
    expect(isClient(refused) ? "" : await errorCode(refused)).toBe("not_member");
    const unknown = await open(`/v1/signal?room=share:${"1".repeat(26)}`, member.token);
    expect(isClient(unknown) ? "" : await errorCode(unknown)).toBe("not_found");
    await env.DB.prepare("UPDATE shares SET expires_at = ? WHERE share_id = ?").bind(now - 1, shareId).run();
    const expired = await open(`/v1/signal?room=share:${shareId}`, member.token);
    expect(isClient(expired) ? "" : await errorCode(expired)).toBe("expired");
    co.ws.close(1000, "done");
    cm.ws.close(1000, "done");
  });
});
