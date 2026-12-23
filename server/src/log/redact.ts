// Server log lines carry event names, codes, route patterns and numbers only, never content.
// Workers logs are off in prod; this guard keeps dev and staging logs clean too.

const CODE = /^[a-z][a-z0-9_]{0,39}$/;
const KEY = /^[a-z][a-zA-Z0-9_]{0,39}$/;
const ROUTE = /^\/[a-z0-9/_:*-]{0,79}$/;
const METHOD = /^[A-Z]{3,7}$/;
const CODE_KEYS = new Set(["code", "reason", "kind", "env"]);
export const REDACTED = "[redacted]";

export type LogFields = Record<string, unknown>;
export type SafeValue = number | boolean | string;

function safeString(key: string, value: string): string {
  if (key === "route") {
    return ROUTE.test(value) ? value : REDACTED;
  }
  if (key === "method") {
    return METHOD.test(value) ? value : REDACTED;
  }
  return CODE_KEYS.has(key) && CODE.test(value) ? value : REDACTED;
}

/**
 * Keeps finite numbers and booleans; keeps strings only under the code keys, `route` (a route pattern, never a URL) and
 * `method`, and only in their shape. Every other value, and every key that is not a plain identifier, is dropped or redacted.
 */
export function redact(fields: LogFields): Record<string, SafeValue> {
  const out: Record<string, SafeValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!KEY.test(key) || key === "event") {
      continue;
    }
    if (typeof value === "number") {
      out[key] = Number.isFinite(value) ? value : REDACTED;
    } else if (typeof value === "boolean") {
      out[key] = value;
    } else if (typeof value === "string") {
      out[key] = safeString(key, value);
    } else {
      out[key] = REDACTED;
    }
  }
  return out;
}

/** One JSON log line: `{event, ...fields}` after redaction. */
export function logEvent(event: string, fields: LogFields = {}): void {
  console.log(JSON.stringify({ event: CODE.test(event) ? event : REDACTED, ...redact(fields) }));
}
