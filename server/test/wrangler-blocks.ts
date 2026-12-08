/** Splits wrangler.toml into its top level and one block per environment, by the `[env.<name>...]` headers. */
export function blocks(toml: string): Map<string, string> {
  const out = new Map<string, string>([["top", ""]]);
  let current = "top";
  for (const line of toml.split("\n")) {
    if (line.trimStart().startsWith("#")) {
      continue;
    }
    const header = /^\[\[?env\.([a-z]+)[\].]/.exec(line);
    if (header?.[1] !== undefined) {
      current = header[1];
    }
    out.set(current, `${out.get(current) ?? ""}${line}\n`);
  }
  return out;
}
