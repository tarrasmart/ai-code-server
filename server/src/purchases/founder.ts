// `GET /v1/founder`, the Founder counter and whether the offer is open. Public, no
// body, no account: it answers counts only. The count is read from `founder_sales` at most once every
// 60 s per isolate and the answer is cacheable at the edge for 60 s.
import type { Hono } from "hono";
import type { AppEnv } from "../app";
import type { Env } from "../env";
import { ApiError } from "../http/errors";
import { json } from "../http/json";
import { FOUNDER_LIMIT } from "./store";

/** How long one read of `founder_sales` serves. */
export const FOUNDER_CACHE_MS = 60_000;

export interface FounderAnswer {
  open: boolean;
  sold: number;
  limit: number;
  endsAt: number;
}

let cached: { answer: FounderAnswer; readAt: number; endsAt: number } | undefined;

/** The configured end of the window: 23:59 UTC, 30 days after launch. */
function endsAtOf(env: Env): number {
  const endsAt = Number(env.FOUNDER_ENDS_AT);
  if (!Number.isSafeInteger(endsAt) || endsAt <= 0) {
    throw new ApiError("internal");
  }
  return endsAt;
}

/**
 * `sold` counts licences not refunded; `open` is false once a row closed the offer (the 500th, which stays closed even
 * after a later refund) or once `endsAt` has passed.
 */
export async function founderAnswer(env: Env, now: number): Promise<FounderAnswer> {
  const endsAt = endsAtOf(env);
  const held = cached;
  if (held !== undefined && held.endsAt === endsAt && now - held.readAt >= 0 && now - held.readAt < FOUNDER_CACHE_MS) {
    return { ...held.answer, open: held.answer.open && now < endsAt };
  }
  const row = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM founder_sales WHERE voided_at IS NULL) AS sold, " +
      "(SELECT COUNT(*) FROM founder_sales WHERE closes_offer = 1) AS closed",
  ).first<{ sold: number; closed: number }>();
  const sold = row?.sold ?? 0;
  const closed = (row?.closed ?? 0) > 0 || sold >= FOUNDER_LIMIT;
  const answer = { open: !closed && now < endsAt, sold, limit: FOUNDER_LIMIT, endsAt };
  cached = { answer, readAt: now, endsAt };
  return answer;
}

export function founderRoutes<E extends AppEnv>(app: Hono<E>): void {
  app.get("/v1/founder", async (c) => {
    const answer = await founderAnswer(c.env, Date.now());
    return json(answer, 200, { "Cache-Control": `public, max-age=${FOUNDER_CACHE_MS / 1000}` });
  });
}

/** Forgets the held count (tests). */
export function clearFounderCache(): void {
  cached = undefined;
}
