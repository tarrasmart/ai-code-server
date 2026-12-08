// Raw member text of a JSON object, so a room forwards an envelope byte for byte as the sender wrote it (the room
// never re-encodes, and never reads `ct`).

function skipWhitespace(text: string, i: number): number {
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) {
    i += 1;
  }
  return i;
}

/** Index just past the string that opens at `i` (a `"`). */
function skipString(text: string, i: number): number {
  i += 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
    } else if (ch === '"') {
      return i + 1;
    } else {
      i += 1;
    }
  }
  return i;
}

/** Index just past the value that starts at `i`. */
function skipValue(text: string, i: number): number {
  const ch = text[i];
  if (ch === '"') {
    return skipString(text, i);
  }
  if (ch === "{" || ch === "[") {
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === '"') {
        i = skipString(text, i);
        continue;
      }
      if (c === "{" || c === "[") {
        depth += 1;
      } else if (c === "}" || c === "]") {
        depth -= 1;
        if (depth === 0) {
          return i + 1;
        }
      }
      i += 1;
    }
    return i;
  }
  while (i < text.length && text[i] !== "," && text[i] !== "}" && text[i] !== "]") {
    i += 1;
  }
  return i;
}

/**
 * The exact text of member `key` of the top-level object in `text`, which must already have parsed as a JSON object.
 * With duplicate keys the last one wins, as in `JSON.parse`.
 */
export function rawMember(text: string, key: string): string | undefined {
  let found: string | undefined;
  let i = skipWhitespace(text, 0);
  if (text[i] !== "{") {
    return undefined;
  }
  i = skipWhitespace(text, i + 1);
  while (i < text.length && text[i] !== "}") {
    const keyEnd = skipString(text, i);
    const name = JSON.parse(text.slice(i, keyEnd)) as string;
    i = skipWhitespace(text, keyEnd);
    i = skipWhitespace(text, i + 1);
    const valueEnd = skipValue(text, i);
    if (name === key) {
      found = text.slice(i, valueEnd).trimEnd();
    }
    i = skipWhitespace(text, valueEnd);
    if (text[i] === ",") {
      i = skipWhitespace(text, i + 1);
    }
  }
  return found;
}
