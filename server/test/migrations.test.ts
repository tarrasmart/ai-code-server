import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const TABLES = [
  "accounts",
  "deletion_markers",
  "deletions",
  "device_lists",
  "devices",
  "founder_sales",
  "milestones_daily",
  "purchases",
  "push_tokens",
  "share_members",
  "shares",
  "usage_daily",
];

const INDEXES = [
  "devices_account_id",
  "purchases_account_id",
  "purchases_next_check_at",
  "push_tokens_account_id",
  "share_members_account_id",
  "shares_expires_at",
  "shares_owner_account_id",
];

async function names(db: D1Database, type: "table" | "index"): Promise<string[]> {
  const rows = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations' ORDER BY name")
    .bind(type)
    .all<{ name: string }>();
  return rows.results.map((r) => r.name).filter((n) => !n.startsWith("sqlite_autoindex"));
}

const key32 = new Uint8Array(32).fill(1);
const sig64 = new Uint8Array(64).fill(2);

describe("D1 migrations", () => {
  it("apply cleanly from an empty database, and a second run applies nothing", async () => {
    expect(await names(env.EMPTY_DB, "table")).toEqual([]);
    await applyD1Migrations(env.EMPTY_DB, env.TEST_MIGRATIONS);
    expect(await names(env.EMPTY_DB, "table")).toEqual(TABLES);
    expect(await names(env.EMPTY_DB, "index")).toEqual(INDEXES);
    await applyD1Migrations(env.EMPTY_DB, env.TEST_MIGRATIONS);
    const applied = await env.EMPTY_DB.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>();
    expect(applied.results.map((r) => r.name)).toEqual(env.TEST_MIGRATIONS.map((m) => m.name));
  });

  it("are numbered NNNN_<slug>.sql from 0001 without gaps", () => {
    env.TEST_MIGRATIONS.forEach((m, i) => {
      expect(m.name).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
      expect(Number(m.name.slice(0, 4))).toBe(i + 1);
    });
  });

  it("delete an account's devices, push tokens and list with it, and keep its purchases unlinked", async () => {
    const db = env.DB;
    await db.batch([
      db.prepare("INSERT INTO accounts (account_id, fuid_hash, fuid_sealed, created_day, last_seen_day) VALUES (?, ?, ?, ?, ?)")
        .bind("a1", "h1", key32, "2026-11-19", "2026-11-19"),
      db.prepare(
        "INSERT INTO devices (device_id, account_id, kind, client, status, identity_key, noise_key, noise_key_sig, noise_not_after, proto_major, proto_minor, added_at) VALUES (?, ?, 'phone', 'app', 'listed', ?, ?, ?, 1, 1, 0, 1)",
      ).bind("d1", "a1", key32, key32, sig64),
      db.prepare("INSERT INTO push_tokens (device_id, account_id, fcm_token, updated_at) VALUES ('d1', 'a1', 'f', 1)"),
      db.prepare("INSERT INTO device_lists (account_id, chain, version, op, signer, entry, entry_hash, created_at) VALUES ('a1', 0, 1, 'genesis', 'd1', ?, ?, 1)")
        .bind(key32, key32),
      db.prepare(
        "INSERT INTO purchases (token_hash, token_sealed, product_id, plan, source, play_state, checked_at, next_check_at, account_id, state_since, created_at) VALUES ('t1', ?, 'code_pro', 'pro', 'subscription', 'active', 1, 2, 'a1', 1, 1)",
      ).bind(key32),
    ]);
    await db.prepare("DELETE FROM accounts WHERE account_id = 'a1'").run();
    for (const table of ["devices", "push_tokens", "device_lists"]) {
      const row = await db.prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>();
      expect(row?.n).toBe(0);
    }
    const purchase = await db.prepare("SELECT account_id FROM purchases WHERE token_hash = 't1'").first<{ account_id: string | null }>();
    expect(purchase).toEqual({ account_id: null });
  });

  it("refuse values outside the reviewed enums and key sizes", async () => {
    const db = env.DB;
    await db.prepare("INSERT INTO accounts (account_id, fuid_hash, fuid_sealed, created_day, last_seen_day) VALUES ('a2', 'h2', x'00', 'd', 'd')").run();
    const bad = db.prepare(
      "INSERT INTO devices (device_id, account_id, kind, client, status, identity_key, noise_key, noise_key_sig, noise_not_after, proto_major, proto_minor, added_at) VALUES ('d2', 'a2', ?, 'app', 'listed', ?, ?, ?, 1, 1, 0, 1)",
    );
    await expect(bad.bind("fridge", key32, key32, sig64).run()).rejects.toThrow();
    await expect(bad.bind("phone", new Uint8Array(31), key32, sig64).run()).rejects.toThrow();
    await expect(db.prepare("INSERT INTO usage_daily (day, metric, value) VALUES ('d', 'm', 'many')").run()).rejects.toThrow();
  });
});
