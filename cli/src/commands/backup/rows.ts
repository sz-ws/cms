// Rows as SQL literals. The database writes the literals itself (quote()), so
// integers past 2^53, reals, blobs and text arrive exactly; nothing is converted in
// JavaScript. The same reading gives a table's checksum, which is how a restore
// proves that what it wrote is what the backup held.

import { createHash } from "node:crypto";
import type { Row, SiteDatabase } from "./database.js";
import { ident, type Table } from "./schema.js";

/** D1 refuses a statement longer than 100,000 bytes. */
export const MAX_STATEMENT_BYTES = 100_000;
/** Longer text is cut into pieces of this size; quoting is already counted. */
const PIECE_BYTES = 90_000;
/** Rough size of one page of rows. */
const PAGE_BYTES = 1_000_000;
const MAX_PAGE_ROWS = 1_000;

/** Row count of every table, 80 tables per query (D1 returns at most 100 columns). */
export async function rowCounts(db: SiteDatabase, tables: readonly Table[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < tables.length; i += 80) {
    const part = tables.slice(i, i + 80);
    const [row] = await db.query(`SELECT ${part.map((t, n) => `(SELECT count(*) FROM ${ident(t.name)}) AS n${n}`).join(", ")}`);
    part.forEach((t, n) => out.set(t.name, Number(row?.[`n${n}`] ?? 0)));
  }
  return out;
}

/** quote() stops at a NUL character, so text that has one is written as bytes. */
function literal(column: string): string {
  const c = ident(column);
  return `CASE WHEN typeof(${c}) = 'text' AND instr(${c}, char(0)) > 0 THEN 'CAST(X''' || hex(${c}) || ''' AS TEXT)' ELSE quote(${c}) END`;
}

export type Literals = string[];

/**
 * The next page: as many rows as fit in PAGE_BYTES, at least one. Sized by the rows
 * themselves, because one long article must not turn a table into a query per row.
 */
function pageSql(table: Table, after: string | undefined, offset: number): string {
  const t = ident(table.name);
  const values = table.columns.map((c, i) => `${literal(c)} AS c${i}`).join(", ");
  const bytes = table.columns.map((c) => `ifnull(length(CAST(${ident(c)} AS BLOB)), 0)`).join(" + ");
  const id = table.rowid;
  const order = id ?? table.primaryKey.map(ident).join(", ");
  const from = `FROM ${t}${id && after !== undefined ? ` WHERE ${id} > ${after}` : ""} ORDER BY ${order}`;
  const skip = id ? "" : ` OFFSET ${offset}`;
  const fit = `SELECT max(n) FROM (SELECT row_number() OVER () AS n, sum(b) OVER (ROWS UNBOUNDED PRECEDING) AS total FROM (SELECT ${bytes} AS b ${from} LIMIT ${MAX_PAGE_ROWS}${skip})) WHERE n = 1 OR total <= ${PAGE_BYTES}`;
  return `SELECT ${id ? `CAST(${id} AS TEXT) AS r, ` : ""}${values} ${from} LIMIT ifnull((${fit}), 0)${skip}`;
}

/** Every row of a table in a stable order, as literals. `count` ends the reading without an empty last query. */
export async function* readRows(db: SiteDatabase, table: Table, count: number): AsyncGenerator<Literals> {
  let after: string | undefined;
  for (let read = 0; read < count; ) {
    const rows: Row[] = await db.query(pageSql(table, after, read));
    if (rows.length === 0) return;
    for (const row of rows) yield table.columns.map((_, i) => String(row[`c${i}`]));
    read += rows.length;
    after = String(rows[rows.length - 1].r);
  }
}

/** Checksum of a table's rows, in the order readRows gives them. */
export class RowDigest {
  private readonly hash = createHash("sha256");
  rows = 0;

  constructor(table: Table) {
    this.hash.update(`${JSON.stringify(table.columns)}\n`);
  }

  add(row: Literals): void {
    this.rows++;
    this.hash.update(`${JSON.stringify(row)}\n`);
  }

  hex(): string {
    return this.hash.digest("hex");
  }
}

/** Cut a quoted text literal into quoted pieces, never inside '' or a surrogate pair. */
export function splitText(text: string, maxBytes = PIECE_BYTES): string[] {
  const pieces: string[] = [];
  let current = "";
  let bytes = 0;
  const units = text.slice(1, -1).match(/''|[\s\S]/gu) ?? [];
  for (const unit of units) {
    const size = Buffer.byteLength(unit);
    if (bytes + size > maxBytes) {
      pieces.push(`'${current}'`);
      current = "";
      bytes = 0;
    }
    current += unit;
    bytes += size;
  }
  return [...pieces, `'${current}'`];
}

/** wrangler refuses a local file that contains these two words, even inside a value. */
function safe(value: string): string {
  return value.startsWith("'") ? value.replaceAll("BEGIN TRANSACTION", "BEGIN '||'TRANSACTION") : value;
}

/**
 * The statements that write one row: one INSERT, or, when that would be longer than
 * D1 accepts, an INSERT with the longest texts empty and UPDATEs that append them.
 */
export function rowStatements(table: Table, row: Literals): string[] {
  const insert = (values: Literals) =>
    `INSERT INTO ${ident(table.name)} (${table.columns.map(ident).join(", ")}) VALUES (${values.map(safe).join(", ")});`;
  const whole = insert(row);
  if (Buffer.byteLength(whole) <= MAX_STATEMENT_BYTES) return [whole];
  const key = table.primaryKey.map((c) => ({ column: c, value: row[table.columns.indexOf(c)] }));
  // Without a usable key there is no way to address the row again.
  if (key.length === 0 || key.some((k) => k.value === undefined || k.value === "NULL")) return [whole];
  const where = key.map((k) => `${ident(k.column)} = ${safe(k.value)}`).join(" AND ");
  const longest = row
    .map((value, i) => ({ value, i }))
    .filter(({ value, i }) => value.startsWith("'") && !table.primaryKey.includes(table.columns[i]))
    .sort((a, b) => b.value.length - a.value.length);
  const short = [...row];
  const updates: string[] = [];
  for (const { value, i } of longest) {
    if (Buffer.byteLength(insert(short)) <= MAX_STATEMENT_BYTES) break;
    const column = ident(table.columns[i]);
    short[i] = "''";
    updates.push(...splitText(value).map((piece) => `UPDATE ${ident(table.name)} SET ${column} = ${column} || ${safe(piece)} WHERE ${where};`));
  }
  return [insert(short), ...updates];
}

/**
 * AUTOINCREMENT counters that are ahead of their table's rows (the newest rows were
 * deleted). Without them a restored table would hand out an id that was used before.
 */
export async function sequenceStatements(db: SiteDatabase, tables: readonly Table[]): Promise<string[]> {
  if ((await db.query("SELECT 1 AS n FROM sqlite_master WHERE name = 'sqlite_sequence'")).length === 0) return [];
  const out: string[] = [];
  for (const { name, seq } of await db.query("SELECT name, CAST(seq AS TEXT) AS seq FROM sqlite_sequence ORDER BY name")) {
    const table = tables.find((t) => t.name === name);
    if (!table) continue;
    const [{ ahead } = { ahead: 0 }] = await db.query(`SELECT ${String(seq)} > ifnull(max(rowid), 0) AS ahead FROM ${ident(table.name)}`);
    if (Number(ahead) !== 1) continue;
    const text = `'${table.name.replaceAll("'", "''")}'`;
    out.push(`DELETE FROM sqlite_sequence WHERE name = ${text};`, `INSERT INTO sqlite_sequence (name, seq) VALUES (${text}, ${String(seq)});`);
  }
  return out;
}
