// Body parsing: every route validates its body against its schema. Failures are `400 bad_request` and
// never echo the input.
import type { Context } from "hono";
import { ApiError } from "./errors";

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The JSON object body; `allowEmpty` turns an empty body into `{}`. */
export async function readObject(c: Context, options: { allowEmpty?: boolean } = {}): Promise<JsonObject> {
  const text = await c.req.text();
  if (text.trim().length === 0 && options.allowEmpty === true) {
    return {};
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ApiError("bad_request");
  }
  if (!isObject(value)) {
    throw new ApiError("bad_request");
  }
  return value;
}

/** The value, or `400 bad_request` when a check failed. Unknown fields are ignored, never stored. */
export function must<T>(value: T | null | undefined | false): T {
  if (value === null || value === undefined || value === false) {
    throw new ApiError("bad_request");
  }
  return value;
}
