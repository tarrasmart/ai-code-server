// `GET /v1/signal`, `POST /v1/wake`, `POST /v1/turn`, `POST /v1/relay` and `GET /v1/relay/:ticket`: signalling sockets, wake pushes, TURN, relay tickets and relay sockets.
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
import { limitPairing, limitRelayTickets, limitShareTickets } from "../limits/limits";
import { nextUtcMidnight } from "./global-budget";
import {
  RELAY_DAY_BYTES,
  RELAY_DAY_FRAMES,
  RELAY_DAY_SECONDS,
  RELAY_HANDSHAKE_MAX_OPEN_PER_SHARE,
  RELAY_MAX_OPEN_PER_PAYER,
  RELAY_OPEN_HOLD_MS,
  RELAY_TRIAL_BYTES,
  RELAY_TRIAL_FRAMES,
  RELAY_TRIAL_SECONDS,
} from "./limits";
import { placeRoom, RELAY_MEMBER_HEADER, RELAY_PLAN_HEADER, relayPair, type Ticket, ticketExpiry } from "./relay-session";
import { loadPeerKey } from "./peer-key";
import { admit, isRecipient, type Member, parseRoom, shareAccess, shareMember } from "./rooms";
import { CREATE_HEADER, MEMBER_HEADER, PEER_KEY_HEADER, REQUEST_ID_HEADER } from "./signal-room";
import { wakeDevice } from "./wake";

type LinkApp = AppEnv<LinkEnv>;

function isUpgrade(request: Request): boolean {
  return request.headers.get("Upgrade")?.toLowerCase() === "websocket";
}

/** The daily relay allowance of the paying account (half for a trial account). */
async function allowance(env: Env, accountId: string, now: number): Promise<{ seconds: number; bytes: number; frames: number }> {
  return (await isTrial(env, accountId, now))
    ? { seconds: RELAY_TRIAL_SECONDS, bytes: RELAY_TRIAL_BYTES, frames: RELAY_TRIAL_FRAMES }
    : { seconds: RELAY_DAY_SECONDS, bytes: RELAY_DAY_BYTES, frames: RELAY_DAY_FRAMES };
}

export function linkRoutes(app: Hono<LinkApp>): void {
  // `GET /v1/signal`: join a SignalRoom.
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

  // `POST /v1/wake`: a wake push to a device of the same account or share.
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
    if ((await wakeDevice(c.env, to, wakeId, now, room.kind === "share" ? room.key : undefined)) === "no_token") {
      throw new ApiError("not_found");
    }
    return json({}, 202);
  });

  // `POST /v1/turn`: TURN credentials. No TURN service without a card exists yet, so after the
  // device token and the plan check it answers `404 not_found`, which the protocol defines as "TURN not enabled": the app
  // goes from direct to the relay (`LinkCore.turnServers`). Nothing is minted, counted or stored.
  app.post("/v1/turn", requireDeviceToken, (c) => {
    if (deviceOf(c).plan !== "pro") {
      throw new ApiError("plan_required");
    }
    throw new ApiError("not_found");
  });

  // `POST /v1/relay`: a relay ticket.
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
    let owner = false;
    if (room.kind === "share") {
      const access = await shareAccess(c.env.DB, room.key, d.accountId, d.deviceId, now);
      // A requester not yet allowed never spends the sharing account's allowance; the sharing
      // device itself may still open a relay to a requester, which is its own choice.
      if (access.role === "requester" || (access.role !== "owner" && peerId !== access.ownerDeviceId)) {
        throw new ApiError("not_member");
      }
      payer = access.ownerAccountId;
      owner = access.role === "owner";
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
    // The ticket buckets, after the D1 checks above and before any Durable Object
    // call; past one `429 rate_limited` with Retry-After, which both shipped clients read as `no_path` and retry on their
    // schedule. In an account room, or a member asking itself, the asking account's 450 a UTC day. A share-room ticket
    // is also spent by the share and the account it is for (the member or requester, never the sharer), so neither a
    // member nor a requester can spend the sharer's own bucket and a sharer can never spend a member's own one.
    if (!owner) {
      await limitRelayTickets(c.env, d.accountId, now);
    }
    if (room.kind === "share") {
      const member = owner ? peer.accountId : d.accountId;
      await limitShareTickets(c.env, { shareId: room.key, sharerAccountId: payer, peerAccountId: member, handshake }, now);
    }
    const limit = await allowance(c.env, payer, now);
    const accountRoom = c.env.SIGNAL_ROOM.get(c.env.SIGNAL_ROOM.idFromName(`account:${payer}`));
    const ticketId = newId();
    const pair = relayPair(room, d.deviceId, peerId);
    const until = now + RELAY_OPEN_HOLD_MS;
    const place = c.env.SIGNAL_ROOM.get(c.env.SIGNAL_ROOM.idFromName(placeRoom({ room, payer, handshake })));
    // The service's budget first, so a ticket it refuses takes no place and closes no session of the
    // pair. A ticket the payer's day or places then refuse stays counted (`relay_tickets`, a statistic).
    const budget = await c.env.GLOBAL_BUDGET.get(c.env.GLOBAL_BUDGET.idFromName("day")).openRelay(now);
    if (budget.busy) {
      throw new ApiError("relay_busy", budget.retryAfterMs);
    }
    let used: { seconds: number; bytes: number; frames: number };
    if (handshake) {
      // A handshake spends nothing of the payer's day and none of its 12 places; the share room holds at
      // most 4 of them. The payer's seconds and bytes still bound it, as before the branch.
      const day = await accountRoom.relayUsage(utcDay(now));
      used = { ...day, frames: 0 };
      if (day.seconds >= limit.seconds || day.bytes >= limit.bytes) {
        throw new ApiError("relay_cap", nextUtcMidnight(now) - now);
      }
      if ((await place.claimPlace(ticketId, until, RELAY_HANDSHAKE_MAX_OPEN_PER_SHARE, pair)) === "busy") {
        throw new ApiError("relay_busy", RELAY_OPEN_HOLD_MS);
      }
    } else {
      // The payer's frames count beside its seconds and bytes, and it holds at most 12 open sessions;
      // a new ticket of the same device pair takes the old one's place.
      const claim = await accountRoom.claimRelay(utcDay(now), ticketId, until, limit, RELAY_MAX_OPEN_PER_PAYER, pair);
      used = claim.day;
      if (claim.outcome === "cap") {
        throw new ApiError("relay_cap", nextUtcMidnight(now) - now);
      }
      if (claim.outcome === "busy") {
        throw new ApiError("relay_busy", RELAY_OPEN_HOLD_MS);
      }
    }
    const left = { seconds: Math.floor(limit.seconds - used.seconds), bytes: Math.floor(limit.bytes - used.bytes) };
    const ticket: Ticket = {
      id: ticketId,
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
      limitFrames: limit.frames,
      leftFrames: Math.max(0, limit.frames - used.frames),
      pair,
    };
    await c.env.RELAY_SESSION.get(c.env.RELAY_SESSION.idFromName(ticketId)).init(ticket);
    // The ticket is counted by the global budget ([GlobalBudget.openRelay]) and copied to D1 hourly.
    const url = new URL(`/v1/relay/${ticketId}`, c.req.url);
    url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
    return json({ ticket: ticketId, url: url.toString(), expiresAt: ticket.expiresAt, todayLeft: left }, 201);
  });

  // `GET /v1/relay/:ticket`: join a RelaySession; the session checks the ticket, the party and the plan.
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
