// What a D1 database holds: ordinary tables with their columns, and the objects that
// are recreated after the rows (indexes, virtual tables, views, triggers). Tables come
// from the database itself, so plugin tables are always included.

import type { Row, SiteDatabase } from "./database.js";

export interface Table {
  name: string;
  /** CREATE TABLE as the database stores it. */
  sql: string;
  /** Columns that hold data (generated ones are computed again on insert). */
  columns: string[];
  primaryKey: string[];
  /** A name for the rowid that no column hides; undefined for WITHOUT ROWID tables. */
  rowid: string | undefined;
}

export interface Schema {
  /** Parents before the tables that reference them. */
  tables: Table[];
  /** CREATE statements to run after the rows. */
  after: string[];
  /** Virtual tables (search indexes): recreated empty. */
  virtual: string[];
}

export function ident(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Tables of the engine (sqlite_*) and of D1 itself (_cf_*). */
const INTERNAL = /^(sqlite_|_cf_)/i;

/** Parents first; a cycle keeps the order found (the file defers foreign keys anyway). */
export function parentsFirst<T extends { name: string }>(tables: readonly T[], references: ReadonlyMap<string, readonly string[]>): T[] {
  const byName = new Map(tables.map((t) => [t.name.toLowerCase(), t]));
  const seen = new Set<string>();
  const out: T[] = [];
  const visit = (key: string) => {
    const table = byName.get(key);
    if (!table || seen.has(key)) return;
    seen.add(key);
    for (const parent of references.get(key) ?? []) visit(parent);
    out.push(table);
  };
  for (const key of byName.keys()) visit(key);
  return out;
}

function references(rows: readonly Row[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const child = String(r.child).toLowerCase();
    out.set(child, [...(out.get(child) ?? []), String(r.parent).toLowerCase()]);
  }
  return out;
}

const AFTER = ["index", "virtual", "view", "trigger"];

export async function readSchema(db: SiteDatabase): Promise<Schema> {
  const objects = await db.query("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid");
  const columns = await db.query(
    "SELECT l.name AS tbl, l.type AS kind, l.wr AS wr, x.name AS col, x.pk AS pk, x.hidden AS hidden FROM pragma_table_list AS l JOIN pragma_table_xinfo(l.name) AS x WHERE l.schema = 'main' ORDER BY l.name, x.cid",
  );
  const keys = await db.query(
    `SELECT m.name AS child, f."table" AS parent FROM sqlite_master AS m JOIN pragma_foreign_key_list(m.name) AS f WHERE m.type = 'table'`,
  );
  const kinds = new Map(columns.map((c) => [String(c.tbl), String(c.kind)]));
  const kindOf = (o: Row) => (o.type === "table" ? kinds.get(String(o.name)) : String(o.type));
  const mine = objects.filter((o) => !INTERNAL.test(String(o.name)));
  const tables = mine.filter((o) => kindOf(o) === "table").map((o): Table => {
    const own = columns.filter((c) => c.tbl === o.name);
    const names = own.map((c) => String(c.col).toLowerCase());
    return {
      name: String(o.name),
      sql: String(o.sql),
      columns: own.filter((c) => Number(c.hidden) === 0).map((c) => String(c.col)),
      primaryKey: own.filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((c) => String(c.col)),
      rowid: Number(own[0]?.wr) === 1 ? undefined : ["rowid", "_rowid_", "oid"].find((n) => !names.includes(n)),
    };
  });
  return {
    tables: parentsFirst(tables, references(keys)),
    after: AFTER.flatMap((kind) => mine.filter((o) => kindOf(o) === kind).map((o) => String(o.sql))),
    virtual: mine.filter((o) => kindOf(o) === "virtual").map((o) => String(o.name)),
  };
}

/** Tables, views and the like that a restore would collide with. */
export async function existingObjects(db: SiteDatabase): Promise<string[]> {
  const rows = await db.query("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name");
  return rows.map((r) => String(r.name)).filter((n) => !INTERNAL.test(n));
}
