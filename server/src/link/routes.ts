// Signalling sockets, wake pushes, TURN, relay tickets and relay sockets.
import type { Hono } from "hono";
import type { AppEnv } from "../app";
import { deviceOf, requireDeviceToken } from "../auth/middleware";
import { utcDay } from "../day";
import { isTrial, planFor } from "../devices/plan";
import type { Env, LinkEnv } from "../env";
import { must, readObject } from "../http/body";
import { ApiError } from "../http/errors";
import { isId, newId } from "../http/ids";
import { json } from "../http/json";
import { limitPairing } from "../limits/limits";
import { nextUtcMidnight } from "./global-budget";
import { RELAY_DAY_BYTES, RELAY_DAY_SECONDS, RELAY_TRIAL_BYTES, RELAY_TRIAL_SECONDS } from "./limits";
import { RELAY_MEMBER_HEADER, RELAY_PLAN_HEADER, type Ticket, ticketExpiry } from "./relay-session";
import { loadPeerKey } from "./peer-key";
import { admit, isRecipient, type Member, parseRoom, shareAccess, shareMember } from "./rooms";
import { CREATE_HEADER, MEMBER_HEADER, PEER_KEY_HEADER, REQUEST_ID_HEADER } from "./signal-room";
import { addUsage } from "./usage";
import { wakeDevice } from "./wake";

type LinkApp = AppEnv<LinkEnv>;

function isUpgrade(request: Request): boolean {
  return request.headers.get("Upgrade")?.toLowerCase() === "websocket";
}

/** The daily relay allowance of the paying account (half for a trial account). */
async function allowance(env: Env, accountId: string, now: number): Promise<{ seconds: number; bytes: number }> {
  return (await isTrial(env, accountId, now))
    ? { seconds: RELAY_TRIAL_SECONDS, bytes: RELAY_TRIAL_BYTES }
    : { seconds: RELAY_DAY_SECONDS, bytes: RELAY_DAY_BYTES };
}

export function linkRoutes(app: Hono<LinkApp>): void {
  // Route 13: join a SignalRoom.
  app.get("/v1/signal", requireDeviceToken, async (c) => {
    if (!isUpgrade(c.req.raw)) {
      throw new ApiError("bad_request");
    }
    const d = deviceOf(c);
    const now = Date.now();
    const room = parseRoom(c.req.query("room"), d.accountId, true);
    const create = c.req.query("create");
    if (create !== undefined && (create !== "1" || room.kind !== "pair")) {
      throw new ApiError("bad_request");
    }
    const access = await admit(c.env.DB, d, room, now);
    if (create === "1") {
      await limitPairing(c.env, d.accountId);
    }
    const member: Member = {
      room: room.name,
      kind: room.kind,
      accountId: d.accountId,
      deviceId: d.deviceId,
      listed: d.status === "listed",
      exp: d.expiresAt,
    };
    const headers: Record<string, string> = {
      Upgrade: "websocket",
      [CREATE_HEADER]: create === "1" ? "1" : "0",
      [REQUEST_ID_HEADER]: c.get("requestId"),
    };
    if (access !== undefined) {
      // A share room: the role and expiry travel in the member record; a member or requester also gets the sharing
      // device's keys (read here, so the room never reads D1 for them) to encrypt to it (`peer_key`).
      member.share = shareMember(access);
      if (access.role !== "owner") {
        const key = await loadPeerKey(c.env.DB, access.ownerDeviceId, access.ownerAccountId);
        if (key !== null) {
          headers[PEER_KEY_HEADER] = JSON.stringify(key);
        }
      }
    }
    headers[MEMBER_HEADER] = JSON.stringify(member);
    const stub = c.env.SIGNAL_ROOM.get(c.env.SIGNAL_ROOM.idFromName(room.name));
    return stub.fetch("https://room.internal/connect", { headers });
  });

  // Route 14: a wake push to a device of the same account or share.
  app.post("/v1/wake", requireDeviceToken, async (c) => {
    const d = deviceOf(c);
    const now = Date.now();
    const body = await readObject(c);
    const to = must(isId(body.to) && body.to);
    const wakeId = must(isId(body.wakeId) && body.wakeId);
    const room = parseRoom(body.room, d.accountId, false);
    must(to !== d.deviceId);
    if (room.kind === "share") {
      // Members and requesters may wake the sharing device only (like their sends in the room).
      const access = await shareAccess(c.env.DB, room.key, d.accountId, d.deviceId, now);
      if (access.role !== "owner" && to !== access.ownerDeviceId) {
        throw new ApiError("not_member");
      }
    } else if (d.status !== "listed") {
      throw new ApiError("not_member");
    }
    if ((await isRecipient(c.env.DB, room, to, now)) === null) {
      throw new ApiError("not_member");
    }
    if ((await wakeDevice(c.env, to, wakeId, now)) === "no_token") {
      throw new ApiError("not_found");
    }
    return json({}, 202);
  });

  // Route 15: TURN credentials. No TURN service without a card exists yet, so after the
  // device token and the plan check it answers `404 not_found`, which the protocol defines as "TURN not enabled": the app
  // goes from direct to the relay (`LinkCore.turnServers`). Nothing is minted, counted or stored.
  app.post("/v1/turn", requireDeviceToken, (c) => {
    if (deviceOf(c).plan !== "pro") {
      throw new ApiError("plan_required");
    }
    throw new ApiError("not_found");
  });

  // Route 16: a relay ticket.
  app.post("/v1/relay", requireDeviceToken, async (c) => {
    const d = deviceOf(c);
    const now = Date.now();
    const body = await readObject(c);
    const peerId = must(isId(body.peer) && body.peer);
    const room = parseRoom(body.room, d.accountId, false);
    must(peerId !== d.deviceId);
    // The payer: the creator's account, but in a share room always the sharing account, whose plan, trial
    // state and daily allowance count; the creator may be a Free member or requester talking to the sharing device.
    let payer = d.accountId;
    if (room.kind === "share") {
      const access = await shareAccess(c.env.DB, room.key, d.accountId, d.deviceId, now);
      // A requester not yet allowed never spends the sharing account's allowance; the sharing
      // device itself may still open a relay to a requester, which is its own choice.
      if (access.role === "requester" || (access.role !== "owner" && peerId !== access.ownerDeviceId)) {
        throw new ApiError("not_member");
      }
      payer = access.ownerAccountId;
      if ((await planFor(c.env, payer, now)) !== "pro") {
        throw new ApiError("plan_required");
      }
    } else {
      if (d.plan !== "pro") {
        throw new ApiError("plan_required");
      }
      if (d.status !== "listed") {
        throw new ApiError("not_member");
      }
    }
    const peer = await isRecipient(c.env.DB, room, peerId, now);
    if (peer === null) {
      throw new ApiError("not_member");
    }
    // A relay to a requester not yet approved carries the join handshake only, unbilled.
    const handshake = room.kind === "share" && (await shareAccess(c.env.DB, room.key, peer.accountId, peerId, now)).role === "requester";
    const limit = await allowance(c.env, payer, now);
    const accountRoom = c.env.SIGNAL_ROOM.get(c.env.SIGNAL_ROOM.idFromName(`account:${payer}`));
    const used = await accountRoom.relayUsage(utcDay(now));
    const left = { seconds: Math.floor(limit.seconds - used.seconds), bytes: Math.floor(limit.bytes - used.bytes) };
    if (left.seconds <= 0 || left.bytes <= 0) {
      throw new ApiError("relay_cap", nextUtcMidnight(now) - now);
    }
    const budget = await c.env.GLOBAL_BUDGET.get(c.env.GLOBAL_BUDGET.idFromName("day")).openRelay(now);
    if (budget.busy) {
      throw new ApiError("relay_busy", budget.retryAfterMs);
    }
    const ticketId = newId();
    const ticket: Ticket = {
      room,
      payer,
      creator: { accountId: d.accountId, deviceId: d.deviceId },
      peer: { accountId: peer.accountId, deviceId: peerId },
      expiresAt: ticketExpiry(now),
      limitSeconds: limit.seconds,
      limitBytes: limit.bytes,
      ...(handshake ? { handshake: true } : {}),
      leftSeconds: left.seconds,
      leftBytes: left.bytes,
    };
    await c.env.RELAY_SESSION.get(c.env.RELAY_SESSION.idFromName(ticketId)).init(ticket);
    await addUsage(c.env.DB, { relay_tickets: 1 }, now);
    const url = new URL(`/v1/relay/${ticketId}`, c.req.url);
    url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
    return json({ ticket: ticketId, url: url.toString(), expiresAt: ticket.expiresAt, todayLeft: left }, 201);
  });

  // Route 17: join a RelaySession; the session checks the ticket, the party and the plan.
  app.get("/v1/relay/:ticket", requireDeviceToken, async (c) => {
    if (!isUpgrade(c.req.raw)) {
      throw new ApiError("bad_request");
    }
    const d = deviceOf(c);
    const ticket = c.req.param("ticket");
    if (!isId(ticket)) {
      throw new ApiError("not_found");
    }
    const stub = c.env.RELAY_SESSION.get(c.env.RELAY_SESSION.idFromName(ticket));
    return stub.fetch("https://relay.internal/connect", {
      headers: {
        Upgrade: "websocket",
        [RELAY_MEMBER_HEADER]: JSON.stringify({ accountId: d.accountId, deviceId: d.deviceId }),
        [RELAY_PLAN_HEADER]: d.plan,
        [REQUEST_ID_HEADER]: c.get("requestId"),
      },
    });
  });
}
