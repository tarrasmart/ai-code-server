import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import config from "../wrangler.toml?raw";
import { api } from "./client";
import { blocks } from "./wrangler-blocks";

/** The local top level and the two deployed environments; each runs the production entry with Link. */
const LINKED = ["top", "staging", "prod"];

describe("environments", () => {
  const parts = blocks(config);

  it("define staging and prod, each with its own D1 database and no account or database ID", () => {
    expect([...parts.keys()].filter((name) => name !== "dev").sort()).toEqual(["prod", "staging", "top"]);
    const databases = new Set<string>();
    for (const name of LINKED) {
      const database = /^database_name = "([a-z0-9-]+)"$/m.exec(parts.get(name) ?? "")?.[1];
      expect(database).toBeDefined();
      databases.add(database ?? "");
      expect(parts.get(name)).toMatch(/^main = "src\/index\.ts"$/m);
    }
    expect(databases.size).toBe(LINKED.length);
    for (const name of ["staging", "prod"]) {
      expect(parts.get(name)).toMatch(/workers_dev = true/);
    }
    expect(config).not.toMatch(/^\s*(account_id|database_id)\s*=/m);
    expect(config).toMatch(/^compatibility_date = "\d{4}-\d{2}-\d{2}"$/m);
  });

  it("pin App Check to one Android app per environment, prod's apart from staging's", () => {
    const apps = new Map<string, string>();
    for (const name of LINKED) {
      const found = [...(parts.get(name) ?? "").matchAll(/^FIREBASE_APP_ID = "([^"]*)"$/gm)].map((m) => m[1] ?? "");
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(/^1:\d+:android:[0-9a-f]+$/);
      apps.set(name, found[0] ?? "");
    }
    expect(apps.get("prod")).not.toBe(apps.get("staging"));
  });

  it("give every environment the rate limiter, its own rate-limit namespace and the minute Cron", () => {
    const namespaces = new Set<string>();
    for (const name of LINKED) {
      const part = parts.get(name) ?? "";
      expect(part).toMatch(/class_name = "RateLimiter"/);
      expect(part).toMatch(/new_sqlite_classes = \["RateLimiter"\]/);
      expect(part).toMatch(/name = "ACCOUNT_LIMIT"/);
      expect(part).toMatch(/simple = \{ limit = 120, period = 60 \}/);
      expect(part).toMatch(/crons = \["\* \* \* \* \*"\]/);
      namespaces.add(/namespace_id = "(\d+)"/.exec(part)?.[1] ?? "");
    }
    expect(namespaces.size).toBe(LINKED.length);
  });

  it("bind Link's rooms, relays and global budget with SQLite storage", () => {
    for (const name of LINKED) {
      const part = parts.get(name) ?? "";
      for (const [binding, cls] of [["SIGNAL_ROOM", "SignalRoom"], ["RELAY_SESSION", "RelaySession"], ["GLOBAL_BUDGET", "GlobalBudget"]]) {
        expect(part).toMatch(new RegExp(`name = "${binding}"\\nclass_name = "${cls}"`));
      }
      expect(part).toMatch(/new_sqlite_classes = \["SignalRoom", "RelaySession", "GlobalBudget"\]/);
    }
  });

  it("refuse a shared bearer on Link's routes: they take device tokens only", async () => {
    const headers = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
    const relay = await api("/v1/relay", { method: "POST", headers, body: JSON.stringify({ room: "account:a1", from: "deva", peer: "devb" }) });
    const signal = await api("/v1/signal?room=account:a1&device=d1", { headers: { ...headers, Upgrade: "websocket" } });
    expect(env.GLOBAL_BUDGET).toBeDefined();
    expect(relay.status).toBe(401);
    expect(signal.status).toBe(401);
  });
});
