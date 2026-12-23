// Counts the D1 rows a Worker call reads and writes, from the `meta` D1 answers with (`rows_read`,
// `rows_written`, the figures the free allowances count), by wrapping the statement methods while `run` executes.
import { env } from "cloudflare:workers";

export interface Rows {
  read: number;
  written: number;
}

interface Meta {
  rows_read?: number;
  rows_written?: number;
}

export async function d1Rows(run: () => Promise<unknown>): Promise<Rows> {
  const total: Rows = { read: 0, written: 0 };
  const add = (meta: Meta | undefined): void => {
    total.read += meta?.rows_read ?? 0;
    total.written += meta?.rows_written ?? 0;
  };
  const stmt = Object.getPrototypeOf(env.DB.prepare("SELECT 1")) as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const db = Object.getPrototypeOf(env.DB) as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const saved = { all: stmt.all!, run: stmt.run!, first: stmt.first!, raw: stmt.raw!, batch: db.batch! };
  stmt.all = async function (this: unknown, ...a: unknown[]) {
    const r = (await saved.all.apply(this, a)) as { meta?: Meta };
    add(r.meta);
    return r;
  };
  stmt.run = async function (this: unknown, ...a: unknown[]) {
    const r = (await saved.run.apply(this, a)) as { meta?: Meta };
    add(r.meta);
    return r;
  };
  stmt.raw = async function (this: unknown, ...a: unknown[]) {
    const r = (await saved.all.apply(this, [])) as { meta?: Meta };
    add(r.meta);
    return saved.raw.apply(this, a);
  };
  stmt.first = async function (this: unknown, ...a: unknown[]) {
    const r = (await saved.all.apply(this, [])) as { results: Record<string, unknown>[]; meta?: Meta };
    add(r.meta);
    const row = r.results[0];
    if (row === undefined) {
      return null;
    }
    return typeof a[0] === "string" ? (row[a[0]] ?? null) : row;
  };
  db.batch = async function (this: unknown, ...a: unknown[]) {
    const r = (await saved.batch.apply(this, a)) as { meta?: Meta }[];
    r.forEach((x) => add(x.meta));
    return r;
  };
  try {
    await run();
  } finally {
    Object.assign(stmt, { all: saved.all, run: saved.run, first: saved.first, raw: saved.raw });
    db.batch = saved.batch;
  }
  return total;
}
