// RFC 8785 (JCS) for the signed documents: strings, integers, booleans, arrays and objects only.
// The entitlement statement also carries `null` (`periodEnd` of Founder), so callers may allow it.

export interface JcsOptions {
  /** Allow JSON `null` (statements); device documents never allow it. */
  nulls?: boolean;
}

/** Canonical JSON text, or null when the value holds anything a signed document may not (floats, null, undefined). */
export function canonicalJson(value: unknown, options: JcsOptions = {}): string | null {
  if (value === null && options.nulls === true) {
    return "null";
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? String(value) : null;
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) {
      const text = canonicalJson(item, options);
      if (text === null) {
        return null;
      }
      items.push(text);
    }
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const keys = Object.keys(value).sort();
    const members: string[] = [];
    for (const key of keys) {
      const text = canonicalJson((value as Record<string, unknown>)[key], options);
      if (text === null) {
        return null;
      }
      members.push(`${JSON.stringify(key)}:${text}`);
    }
    return `{${members.join(",")}}`;
  }
  return null;
}
