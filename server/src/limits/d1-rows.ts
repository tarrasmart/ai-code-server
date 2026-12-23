// A D1 handle that adds up the rows its statements read, from the `meta.rows_read` D1 answers with (the
// figure the free allowance counts), so a route can spend the account's read bucket by what it really read. It
// offers `prepare`, `bind`, `all`, `first` and `run` only: the routes it serves use nothing else.

export interface CountedDb {
  db: D1Database;
  /** Rows read so far through [db]. */
  rowsRead(): number;
}

interface Meta {
  rows_read?: number;
}

export function countRows(db: D1Database): CountedDb {
  let read = 0;
  const add = (meta: Meta | undefined, rows: number): void => {
    read += meta?.rows_read ?? rows;
  };
  const wrap = (s: D1PreparedStatement): D1PreparedStatement =>
    ({
      bind: (...values: unknown[]) => wrap(s.bind(...values)),
      all: async <T>() => {
        const r = await s.all<T>();
        add(r.meta, r.results.length);
        return r;
      },
      first: async <T>(column?: string) => {
        const r = await s.all<Record<string, unknown>>();
        add(r.meta, r.results.length);
        const row = r.results[0];
        if (row === undefined) {
          return null;
        }
        return (column === undefined ? row : (row[column] ?? null)) as T;
      },
      run: async <T>() => {
        const r = await s.run<T>();
        add(r.meta, 0);
        return r;
      },
    }) as unknown as D1PreparedStatement;
  const counted = {
    prepare: (sql: string) => wrap(db.prepare(sql)),
  } as unknown as D1Database;
  return { db: counted, rowsRead: () => read };
}
