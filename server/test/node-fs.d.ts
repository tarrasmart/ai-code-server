/** The two calls vitest.config.ts makes from Node's fs, which the Worker's types do not carry. */
declare module "node:fs" {
  export function existsSync(path: URL): boolean;
  export function readFileSync(path: URL, encoding: "utf8"): string;
}
