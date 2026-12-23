import { env } from "cloudflare:test";

// 量 D1 用量的 binding:每一句 SQL、讀寫幾列(workerd 的 meta)、幾趟來回(一個 batch 算一趟)。

export interface MeteredStatement {
  sql: string;
  params: unknown[];
  rowsRead: number;
  rowsWritten: number;
}

export interface D1Meter {
  db: D1Database;
  statements: MeteredStatement[];
  trips: number;
  reset(): void;
  rowsRead(match?: RegExp): number;
  rowsWritten(): number;
  /** 沒有包過的那一個:鋪資料與核對用,不計入。 */
  real: D1Database;
}

export function meterD1(real: D1Database = (env as unknown as { MIGRATIONS_DB: D1Database }).MIGRATIONS_DB): D1Meter {
  interface Inner { stmt: D1PreparedStatement; sql: string; params: unknown[] }
  const inner = new WeakMap<object, Inner>();
  const note = <T>(s: Inner, r: D1Result<T>): D1Result<T> => {
    const meta = r.meta as { rows_read?: number; rows_written?: number };
    meter.statements.push({ sql: s.sql, params: s.params, rowsRead: meta.rows_read ?? 0, rowsWritten: meta.rows_written ?? 0 });
    return r;
  };
  const all = async (s: Inner) => {
    meter.trips++;
    return note(s, await s.stmt.all<Record<string, unknown>>());
  };
  const wrap = (s: Inner): D1PreparedStatement => {
    const out = {
      bind: (...values: unknown[]) => wrap({ stmt: s.stmt.bind(...values), sql: s.sql, params: values }),
      all: () => all(s),
      run: () => all(s),
      // 物件會把同名的欄位(join 的兩個 id)併成一個,所以查詢的值從 raw() 拿,用量另外問一次。
      raw: async () => {
        const measured = await all(s);
        return /^\s*select/i.test(s.sql) ? s.stmt.raw() : measured.results.map((row) => Object.values(row));
      },
      first: async (column?: string) => {
        const row = (await all(s)).results[0] ?? null;
        return row && column !== undefined ? row[column] : row;
      },
    };
    inner.set(out, s);
    return out as unknown as D1PreparedStatement;
  };
  const meter: D1Meter = {
    real,
    statements: [],
    trips: 0,
    reset() {
      meter.statements = [];
      meter.trips = 0;
    },
    rowsRead: (match) => meter.statements.filter((s) => !match || match.test(s.sql)).reduce((n, s) => n + s.rowsRead, 0),
    rowsWritten: () => meter.statements.reduce((n, s) => n + s.rowsWritten, 0),
    db: {
      prepare: (sql: string) => wrap({ stmt: real.prepare(sql), sql, params: [] }),
      batch: async (list: D1PreparedStatement[]) => {
        meter.trips++;
        const mine = list.map((s) => inner.get(s)!);
        const results = await real.batch(mine.map((m) => m.stmt));
        results.forEach((r, i) => note(mine[i], r));
        return results;
      },
      exec: (sql: string) => real.exec(sql),
    } as unknown as D1Database,
  };
  return meter;
}

const FILES = Object.entries(
  import.meta.glob("../../migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)
  .map(([path, sql]) => ({ name: path.replace(/^.*\//, ""), sql }))
  .sort((a, b) => (a.name < b.name ? -1 : 1));

export const splitSql = (sql: string) =>
  sql.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n").split(";").map((s) => s.trim()).filter(Boolean);

/** 全部的 migration,照檔名順序。 */
export async function applyMigrations(db: D1Database): Promise<void> {
  for (const file of FILES) for (const stmt of splitSql(file.sql)) await db.prepare(stmt).run();
}
