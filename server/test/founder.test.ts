import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { clearFounderCache, FOUNDER_CACHE_MS, founderAnswer } from "../src/purchases/founder";
import { FOUNDER_LIMIT } from "../src/purchases/store";
import { api } from "./client";

const ENDS_AT = Number(env.FOUNDER_ENDS_AT);

async function sell(count: number, from = 0, closesOn?: number): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  for (let i = from; i < from + count; i++) {
    statements.push(
      env.DB.prepare("INSERT INTO founder_sales (token_hash, sold_at, closes_offer) VALUES (?, ?, ?)").bind(
        `hash-${i}`,
        1_800_000_000_000 + i,
        i === closesOn ? 1 : 0,
      ),
    );
  }
  for (let i = 0; i < statements.length; i += 100) {
    await env.DB.batch(statements.slice(i, i + 100));
  }
}

beforeEach(async () => {
  clearFounderCache();
  await env.DB.prepare("DELETE FROM founder_sales").run();
});

describe("GET /v1/founder", () => {
  it("answers the open window with the sold count, the limit and the end, cacheable for 60 s", async () => {
    await sell(12);
    const res = await api("/v1/founder");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    const body = await res.json();
    expect(body).toEqual({ open: ENDS_AT > Date.now(), sold: 12, limit: 500, endsAt: ENDS_AT });
    expect(ENDS_AT).toBe(1_799_020_799_000); // Launch by 4 Dec 2026 + 30 days
  });

  it("counts a refunded licence as one more left (acceptance 4)", async () => {
    await sell(3);
    await env.DB.prepare("UPDATE founder_sales SET voided_at = ? WHERE token_hash = 'hash-1'").bind(1).run();
    expect((await founderAnswer(env, ENDS_AT - 1)).sold).toBe(2);
  });

  it("closes at the 500th licence; a refund before the end date returns the slot", async () => {
    await sell(FOUNDER_LIMIT, 0, FOUNDER_LIMIT - 1);
    const closed = await founderAnswer(env, ENDS_AT - 1);
    expect(closed).toMatchObject({ open: false, sold: 500, limit: 500 });
    clearFounderCache();
    // Buying the last licences and refunding them must not close the offer for good.
    await env.DB.prepare("UPDATE founder_sales SET voided_at = ? WHERE token_hash = 'hash-499'").bind(1).run();
    expect(await founderAnswer(env, ENDS_AT - 1)).toMatchObject({ open: true, sold: 499 });
    clearFounderCache();
    // Negative: the end date still closes it, refund or not.
    expect(await founderAnswer(env, ENDS_AT)).toMatchObject({ open: false, sold: 499 });
  });

  it("a voided closing row reopens the offer; the next sale closes it again", async () => {
    await sell(FOUNDER_LIMIT, 0, FOUNDER_LIMIT - 1);
    expect((await founderAnswer(env, ENDS_AT - 1)).open).toBe(false);
    clearFounderCache();
    await env.DB.prepare("UPDATE founder_sales SET voided_at = ? WHERE closes_offer = 1").bind(2).run();
    const reopened = await founderAnswer(env, ENDS_AT - 1);
    expect(reopened).toMatchObject({ open: true, sold: 499 });
    // A new sale takes the slot and closes it again; the closing record stays the first one.
    await sell(1, FOUNDER_LIMIT);
    clearFounderCache();
    expect(await founderAnswer(env, ENDS_AT - 1)).toMatchObject({ open: false, sold: 500 });
  });

  it("honours a purchase completed after the closing: sold may pass 500, the offer stays closed", async () => {
    await sell(FOUNDER_LIMIT + 2, 0, FOUNDER_LIMIT - 1);
    expect(await founderAnswer(env, ENDS_AT - 1)).toMatchObject({ open: false, sold: 502 });
  });

  it("closes at the end date with fewer than 500 sold, also from the held copy (acceptance 2)", async () => {
    await sell(40);
    expect((await founderAnswer(env, ENDS_AT - 10)).open).toBe(true);
    expect((await founderAnswer(env, ENDS_AT)).open).toBe(false);
  });

  it("reads founder_sales at most once every 60 s", async () => {
    await sell(5);
    const t = ENDS_AT - 10 * FOUNDER_CACHE_MS;
    expect((await founderAnswer(env, t)).sold).toBe(5);
    await sell(1, 5);
    expect((await founderAnswer(env, t + FOUNDER_CACHE_MS - 1)).sold).toBe(5);
    expect((await founderAnswer(env, t + FOUNDER_CACHE_MS)).sold).toBe(6);
  });

  it("answers internal on a broken end date instead of a wrong window", async () => {
    const res = await createApp().request("/v1/founder", {}, { ...env, FOUNDER_ENDS_AT: "soon" });
    expect(res.status).toBe(500);
  });
});
