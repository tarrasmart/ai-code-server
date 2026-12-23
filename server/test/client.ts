import { exports } from "cloudflare:workers";

export const BASE = "https://api.test";

/** Calls the Worker of the test project's environment, through its real entry module. */
export function api(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(`${BASE}${path}`, init));
}

export const ID_PATTERN = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;

/** Collects every console line written while `run` executes. */
export async function captureLogs(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const levels = ["log", "info", "warn", "error", "debug"] as const;
  const originals = levels.map((level) => console[level]);
  for (const level of levels) {
    console[level] = (...args: unknown[]): void => {
      lines.push(args.map((a) => (typeof a === "string" ? a : String(JSON.stringify(a)))).join(" "));
    };
  }
  try {
    await run();
  } finally {
    levels.forEach((level, i) => {
      console[level] = originals[i] as (typeof console)[typeof level];
    });
  }
  return lines;
}
