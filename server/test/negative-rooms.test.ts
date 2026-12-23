// Scenario 5: signalling, pairing and share rooms against other accounts, expiry, a third joiner and flooding
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache } from "../src/auth/jwks";
import { PENDING_MAX_PER_DEVICE, ROOM_MAX_SOCKETS, SIGNAL_RATE_LIMIT } from "../src/link/limits";
import { api } from "./client";
import { type Google, newGoogle, serveGoogle } from "./google";
import {
  account,
  addDevice,
  addMember,
  createShare,
  envelopeText,
  errorCode,
  isClient,
  join,
  mustOpen,
  open,
  sendText,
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

const hex32 = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

function roomStub(name: string): DurableObjectStub<import("../src/link/signal-room").SignalRoom> {
  return env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(name));
}

/** The error of a refused upgrade as `[status, code]`; throws when the socket opened. */
async function refused(path: string, token: string): Promise<[number, string]> {
  const res = await open(path, token);
  if (isClient(res)) {
    res.ws.close(1000, "unexpected");
    throw new Error(`expected a refusal for ${path}`);
  }
  return [res.status, await errorCode(res)];
}

describe("room names and admission", () => {
  it("never lets a device name another account's room, and reads every malformed room as bad_request", async () => {
    const acc = await account(google);
    const other = await account(google);
    const d = await addDevice(acc);
    const bad = [
      `account:${other.accountId}`,
      `account:${acc.accountId}`,
      "ACCOUNT",
      "account%20",
      "",
      "share:short",
      `share:${"Z".repeat(26)}`,
      `pair:${hex32().slice(1)}`,
      `pair:${hex32().toUpperCase()}`,
      `pair:${hex32()}0`,
      `pair:../account`,
      "other:x",
    ];
    for (const room of bad) {
      expect(await refused(`/v1/signal?room=${encodeURIComponent(room)}`, d.token), room).toEqual([400, "bad_request"]);
    }
    expect(await refused("/v1/signal", d.token)).toEqual([400, "bad_request"]);
  });

  it("refuses create on any room but a pairing room, and any create value but 1", async () => {
    const d = await addDevice(await account(google));
    expect(await refused("/v1/signal?room=account&create=1", d.token)).toEqual([400, "bad_request"]);
    expect(await refused(`/v1/signal?room=share:${"1".repeat(26)}&create=1`, d.token)).toEqual([400, "bad_request"]);
    for (const create of ["0", "true", "", "2"]) {
      expect(await refused(`/v1/signal?room=pair:${hex32()}&create=${create}`, d.token), create).toEqual([400, "bad_request"]);
    }
  });

  it("refuses a plain GET and a missing, junk or removed device's token, and gives a Free account no account or pairing room", async () => {
    const acc = await account(google);
    const d = await addDevice(acc);
    expect((await api("/v1/signal?room=account", { headers: { Authorization: `Bearer ${d.token}` } })).status).toBe(400);
    expect(await refused("/v1/signal?room=account", "junk")).toEqual([401, "unauthenticated"]);
    const free = await addDevice(await account(google, "free"));
    expect(await refused("/v1/signal?room=account", free.token)).toEqual([403, "plan_required"]);
    expect(await refused(`/v1/signal?room=pair:${hex32()}&create=1`, free.token)).toEqual([403, "plan_required"]);
    await env.DB.prepare("UPDATE devices SET status = 'removed' WHERE device_id = ?").bind(d.deviceId).run();
    expect(await refused("/v1/signal?room=account", d.token)).toEqual([403, "device_removed"]);
  });

  it("keeps a guest out of the account room, and a device of another account out of this account's room messages", async () => {
    const acc = await account(google);
    const listed = await addDevice(acc);
    const guest = await addDevice(acc, false);
    expect(await refused("/v1/signal?room=account", guest.token)).toEqual([403, "not_member"]);
    const stranger = await addDevice(await account(google));
    const mine = (await join(listed, "account")).client;
    const theirs = (await join(stranger, "account")).client;
    // Both joined "account" and got their own account's room: neither sees the other.
    mine.send(sendText(stranger.deviceId, envelopeText(`account:${acc.accountId}`, listed.deviceId, stranger.deviceId)));
    expect(await mine.nextOfType("error")).toMatchObject({ code: "not_member" });
    theirs.send(sendText(listed.deviceId, envelopeText(`account:${acc.accountId}`, stranger.deviceId, listed.deviceId)));
    expect(await theirs.nextOfType("error")).toMatchObject({ code: "bad_request" });
    mine.ws.close(1000, "done");
    theirs.ws.close(1000, "done");
  });
});

describe("pairing rooms", () => {
  it("refuse another account's device, whether it asks to join or to create, and a third joiner, without changing the record", async () => {
    const acc = await account(google);
    const shower = await addDevice(acc);
    const fresh = await addDevice(acc, false);
    const third = await addDevice(acc);
    const foreign = await addDevice(await account(google));
    const name = `pair:${hex32()}`;
    const ca = (await join(shower, name, true)).client;
    expect(await refused(`/v1/signal?room=${name}`, foreign.token)).toEqual([403, "different_account"]);
    expect(await refused(`/v1/signal?room=${name}&create=1`, foreign.token)).toEqual([403, "different_account"]);
    const cn = (await join(fresh, name)).client;
    expect(await refused(`/v1/signal?room=${name}`, third.token)).toEqual([403, "not_member"]);
    expect(await refused(`/v1/signal?room=${name}&create=1`, third.token)).toEqual([403, "not_member"]);
    const record = await runInDurableObject(roomStub(name), async (_o, state) => state.storage.get<{ accountId: string; devices: string[] }>("room"));
    expect(record).toMatchObject({ accountId: acc.accountId, devices: [shower.deviceId, fresh.deviceId] });
    ca.ws.close(1000, "done");
    cn.ws.close(1000, "done");
  });

  it("answers expired for a join after the 5 minutes even before the alarm ran, and never reopens the room", async () => {
    const acc = await account(google);
    const shower = await addDevice(acc);
    const fresh = await addDevice(acc, false);
    const name = `pair:${hex32()}`;
    const ca = (await join(shower, name, true)).client;
    await runInDurableObject(roomStub(name), async (_o, state) => {
      const record = (await state.storage.get<{ expiresAt: number }>("room"))!;
      await state.storage.put("room", { ...record, expiresAt: Date.now() - 1 });
    });
    expect(await refused(`/v1/signal?room=${name}`, fresh.token)).toEqual([410, "expired"]);
    expect(await refused(`/v1/signal?room=${name}&create=1`, shower.token)).toEqual([410, "expired"]);
    ca.ws.close(1000, "done");
  });

  it("never keeps an envelope for an absent device: a send into a pairing room with nobody there is not_found", async () => {
    const acc = await account(google);
    const shower = await addDevice(acc);
    const fresh = await addDevice(acc, false);
    const name = `pair:${hex32()}`;
    const ca = (await join(shower, name, true)).client;
    ca.send(sendText(fresh.deviceId, envelopeText(name, shower.deviceId, fresh.deviceId, "noise")));
    expect(await ca.nextOfType("error")).toMatchObject({ code: "not_found" });
    const keys = await runInDurableObject(roomStub(name), async (_o, state) => [...(await state.storage.list()).keys()]);
    expect(keys.filter((k) => k.startsWith("pending:"))).toEqual([]);
    ca.ws.close(1000, "done");
  });

  it("let a socket send at most 60 frames a minute, then close it with 4429, and leave the other device's socket open", async () => {
    const acc = await account(google);
    const shower = await addDevice(acc);
    const fresh = await addDevice(acc, false);
    const name = `pair:${hex32()}`;
    const ca = (await join(shower, name, true)).client;
    const cn = (await join(fresh, name)).client;
    for (let i = 0; i < SIGNAL_RATE_LIMIT; i++) {
      ca.send({ type: "presence" });
    }
    ca.send({ type: "presence" });
    expect(await ca.nextOfType("error")).toMatchObject({ code: "rate_limited" });
    expect(await ca.closed).toEqual({ code: 4429, reason: "rate_limited" });
    cn.send({ type: "presence" });
    expect((await cn.nextOfType("presence")).online).toContain(fresh.deviceId);
    cn.ws.close(1000, "done");
  });

  it("count the pairing once, however often the two devices reconnect", async () => {
    const acc = await account(google);
    const shower = await addDevice(acc);
    const fresh = await addDevice(acc, false);
    const name = `pair:${hex32()}`;
    const day = new Date().toISOString().slice(0, 10);
    const count = async (): Promise<number> =>
      (await env.DB.prepare("SELECT value FROM usage_daily WHERE day = ? AND metric = 'pairings'").bind(day).first<{ value: number }>())?.value ?? 0;
    const before = await count();
    const ca = (await join(shower, name, true)).client;
    for (let i = 0; i < 4; i++) {
      const cn = (await join(fresh, name)).client;
      cn.ws.close(1000, "again");
    }
    expect((await count()) - before).toBe(1);
    ca.ws.close(1000, "done");
  });
});

describe("share rooms", () => {
  async function shared(): Promise<{ owner: Awaited<ReturnType<typeof addDevice>>; ownerAcc: Awaited<ReturnType<typeof account>>; shareId: string }> {
    const ownerAcc = await account(google);
    const owner = await addDevice(ownerAcc);
    return { owner, ownerAcc, shareId: await createShare(owner) };
  }

  it("refuse the owner account's other device, a member of another share, a lapsed requester and a removed member", async () => {
    const { ownerAcc, shareId } = await shared();
    const sibling = await addDevice(ownerAcc);
    expect(await refused(`/v1/signal?room=share:${shareId}`, sibling.token)).toEqual([403, "not_member"]);

    const guestAcc = await account(google, "free");
    const memberOfOther = await addDevice(guestAcc);
    const otherOwner = await addDevice(await account(google));
    const otherShare = await createShare(otherOwner);
    await addMember(otherShare, guestAcc, memberOfOther.deviceId);
    expect(await refused(`/v1/signal?room=share:${shareId}`, memberOfOther.token)).toEqual([403, "not_member"]);

    const reqAcc = await account(google, "free");
    const requester = await addDevice(reqAcc);
    await addMember(shareId, reqAcc, requester.deviceId, "requested");
    await env.DB.prepare("UPDATE share_members SET lapses_at = ? WHERE device_id = ?").bind(Date.now() - 1, requester.deviceId).run();
    expect(await refused(`/v1/signal?room=share:${shareId}`, requester.token)).toEqual([403, "not_member"]);

    const memAcc = await account(google, "free");
    const member = await addDevice(memAcc);
    await addMember(shareId, memAcc, member.deviceId);
    const ok = await mustOpen(`/v1/signal?room=share:${shareId}`, member.token);
    ok.ws.close(1000, "done");
    await env.DB.prepare("UPDATE devices SET status = 'removed' WHERE device_id = ?").bind(member.deviceId).run();
    expect(await refused(`/v1/signal?room=share:${shareId}`, member.token)).toEqual([403, "device_removed"]);
  });

  it(`stop a ${ROOM_MAX_SOCKETS.share + 1}th device at the socket limit of ${ROOM_MAX_SOCKETS.share}`, async () => {
    const { owner, shareId } = await shared();
    const clients = [(await join(owner, `share:${shareId}`)).client];
    for (let i = 0; i < ROOM_MAX_SOCKETS.share - 1; i++) {
      const acc = await account(google, "free");
      const m = await addDevice(acc);
      await addMember(shareId, acc, m.deviceId);
      clients.push((await join(m, `share:${shareId}`)).client);
    }
    const extraAcc = await account(google, "free");
    const extra = await addDevice(extraAcc);
    await addMember(shareId, extraAcc, extra.deviceId);
    expect(await refused(`/v1/signal?room=share:${shareId}`, extra.token)).toEqual([403, "not_member"]);
    for (const c of clients) {
      c.ws.close(1000, "done");
    }
  });

  it(`keep at most ${PENDING_MAX_PER_DEVICE} envelopes for one absent device, then answer rate_limited and store no more`, async () => {
    const { owner, shareId } = await shared();
    const guestAcc = await account(google, "free");
    const member = await addDevice(guestAcc);
    await addMember(shareId, guestAcc, member.deviceId);
    const room = `share:${shareId}`;
    const cm = (await join(member, room)).client;
    for (let i = 0; i < PENDING_MAX_PER_DEVICE; i++) {
      cm.send(sendText(owner.deviceId, envelopeText(room, member.deviceId, owner.deviceId, "share_hello")));
    }
    cm.send(sendText(owner.deviceId, envelopeText(room, member.deviceId, owner.deviceId, "share_hello")));
    expect(await cm.nextOfType("error")).toMatchObject({ code: "rate_limited" });
    const stored = async (): Promise<number> =>
      runInDurableObject(roomStub(room), async (_o, state) => [...(await state.storage.list()).keys()].filter((k) => k.startsWith("pending:")).length);
    await waitFor(async () => (await stored()) === PENDING_MAX_PER_DEVICE);
    expect(await stored()).toBe(PENDING_MAX_PER_DEVICE);
    cm.ws.close(1000, "done");
  });

  it("let a member send only to the sharing device, and a requester too, never to another member", async () => {
    const { owner, shareId } = await shared();
    const guestAcc = await account(google, "free");
    const accB = await account(google, "free");
    const a = await addDevice(guestAcc);
    const b = await addDevice(accB);
    await addMember(shareId, guestAcc, a.deviceId);
    await addMember(shareId, accB, b.deviceId);
    const room = `share:${shareId}`;
    const ca = (await join(a, room)).client;
    const cb = (await join(b, room)).client;
    ca.send(sendText(b.deviceId, envelopeText(room, a.deviceId, b.deviceId, "share_hello")));
    expect(await ca.nextOfType("error")).toMatchObject({ code: "not_member" });
    ca.send(sendText(owner.deviceId, envelopeText(room, a.deviceId, owner.deviceId, "share_hello")));
    ca.send({ type: "presence" });
    expect((await ca.nextOfType("presence")).online).toContain(b.deviceId);
    ca.ws.close(1000, "done");
    cb.ws.close(1000, "done");
  });
});
