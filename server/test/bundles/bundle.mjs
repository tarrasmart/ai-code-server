// Builds one environment's bundle with `wrangler deploy --dry-run` (no account, no upload) and returns its text.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";

export function bundle(environment) {
  const dir = mkdtempSync(join(tmpdir(), `bundle-${environment}-`));
  try {
    execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--env", environment, "--outdir", dir], {
      cwd: new URL("../..", import.meta.url).pathname,
      stdio: "pipe",
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    });
    const files = readdirSync(dir).filter((f) => f.endsWith(".js") || f.endsWith(".js.map"));
    expect(files.length).toBeGreaterThanOrEqual(2);
    return files.map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
