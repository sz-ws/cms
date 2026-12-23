/** 一句執行過的 SQL 與它讀了幾列(workerd 的 meta.rows_read)。 */
export interface SeenStatement {
  sql: string;
  params: unknown[];
  rowsRead: number;
}

/** 包住 D1 binding:每一句都記進 `list`。`onTrip` 在每一趟來回之前呼叫(batch 算一趟)。 */
export function recordingD1(db: D1Database, list: SeenStatement[], onTrip: () => void = () => {}): D1Database {
  const raw = new WeakMap<object, { stmt: D1PreparedStatement; sql: string; params: unknown[] }>();
  const note = (s: { sql: string; params: unknown[] }, r: D1Result) => {
    list.push({ sql: s.sql, params: s.params, rowsRead: (r.meta as { rows_read?: number }).rows_read ?? 0 });
    return r;
  };
  const wrap = (stmt: D1PreparedStatement, sql: string, params: unknown[]): D1PreparedStatement => {
    const self = { stmt, sql, params };
    const all = async () => {
      onTrip();
      return note(self, await stmt.all());
    };
    const out = {
      bind: (...values: unknown[]) => wrap(stmt.bind(...values), sql, values),
      all,
      run: async () => {
        onTrip();
        return note(self, await stmt.run());
      },
      raw: async () => (await all()).results.map((row) => Object.values(row as object)),
      first: async (column?: string) => {
        const row = ((await all()).results[0] ?? null) as Record<string, unknown> | null;
        return column && row ? row[column] : row;
      },
    };
    raw.set(out, self);
    return out as unknown as D1PreparedStatement;
  };
  return {
    prepare: (sql: string) => wrap(db.prepare(sql), sql, []),
    batch: async (statements: D1PreparedStatement[]) => {
      onTrip();
      const mine = statements.map((s) => raw.get(s)!);
      const results = await db.batch(mine.map((m) => m.stmt));
      results.forEach((r, i) => note(mine[i], r));
      return results;
    },
  } as unknown as D1Database;
}

/** 依檔名順序套用全部的 migration。 */
export async function applyMigrations(db: D1Database): Promise<void> {
  const files = import.meta.glob("../../migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  for (const path of Object.keys(files).sort()) {
    const sql = files[path].split("\n").map((line) => line.replace(/--.*$/, "")).join("\n");
    for (const statement of sql.split(";").map((s) => s.trim()).filter(Boolean)) await db.prepare(statement).run();
  }
}
