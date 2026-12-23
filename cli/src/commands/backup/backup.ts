// `cms backup`: the site's database as an SQL file that restores into an empty one,
// plus a manifest. Every ordinary table is included, plugin tables too; the search
// index is only recreated, because the site fills it again. Reads only: the live
// database keeps serving. Tables are read one after another, not as one snapshot, so
// a site that changes meanwhile is reported (CHANGED_DURING_BACKUP).

import path from "node:path";
import { ensureCmsIgnored } from "../../bootstrap-state.js";
import type { Ctx, Outcome } from "../../frame/context.js";
import { readSite, type Site } from "../../site/site.js";
import { VERSION } from "../../version.js";
import { connect } from "../connect.js";
import { plural } from "../format.js";
import { liveDatabase, localDatabase, type SiteDatabase } from "./database.js";
import { appendParts, createBackupDir, removeBackupDir, SQL_FILE, SqlWriter, writeManifest, type Manifest, type ManifestTable } from "./files.js";
import { MAX_STATEMENT_BYTES, readRows, rowCounts, RowDigest, rowStatements, sequenceStatements } from "./rows.js";
import { readSchema, type Schema, type Table } from "./schema.js";

/** Sign-ins: worth nothing in a restored site, and a stolen dump must not hold them. */
const SESSION_TABLES: readonly string[] = ["sessions"];

export const SECRETS_NOTE =
  "Not in the backup: the files in R2, and the Worker's secrets. Saved API keys are encrypted with SECRETS_KEY and passwords use AUTH_PEPPER: both only work on a site that has the original values.";

export function backupDir(ctx: Ctx, site: Site): string {
  if (typeof ctx.values.out === "string") return path.resolve(ctx.cwd, ctx.values.out);
  const stamp = ctx.io.now().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  return path.join(ctx.cwd, ".cms", "backups", `${site.workerName}-${stamp}`);
}

export async function openDatabase(ctx: Ctx, site: Site, live: boolean): Promise<SiteDatabase> {
  if (!live) return localDatabase(ctx, site);
  const { port, account } = await connect(ctx, site.accountId);
  return liveDatabase(ctx, site, port.account(account.id), account.id);
}

interface Dumped {
  tables: ManifestTable[];
  /** Tables whose row count moved while they were read. */
  changed: string[];
  /** Tables with a row D1 will refuse to import. */
  tooLong: string[];
}

async function dumpTable(db: SiteDatabase, table: Table, count: number, part: string): Promise<{ entry: ManifestTable; tooLong: boolean }> {
  const digest = new RowDigest(table);
  const writer = new SqlWriter(part);
  let tooLong = false;
  for await (const row of readRows(db, table, count)) {
    digest.add(row);
    for (const statement of rowStatements(table, row)) {
      tooLong ||= Buffer.byteLength(statement) > MAX_STATEMENT_BYTES;
      await writer.write(statement);
    }
  }
  await writer.flush();
  return { entry: { name: table.name, rows: digest.rows, sha256: digest.hex() }, tooLong };
}

async function dump(db: SiteDatabase, schema: Schema, dir: string, skipRows: readonly string[]): Promise<Dumped> {
  const target = path.join(dir, SQL_FILE);
  const head = new SqlWriter(target);
  await head.write("PRAGMA defer_foreign_keys = TRUE;");
  for (const table of schema.tables) await head.write(`${table.sql};`);
  await head.flush();
  const withRows = schema.tables.filter((t) => !skipRows.includes(t.name));
  const before = await rowCounts(db, withRows);
  // Read children before their parents: a row added meanwhile then never refers to one
  // the backup does not have. Written the other way round, parents first.
  const parts = withRows.map((_, i) => `${target}.${i}`);
  const entries: ManifestTable[] = [];
  const tooLong: string[] = [];
  for (let i = withRows.length - 1; i >= 0; i--) {
    const result = await dumpTable(db, withRows[i], before.get(withRows[i].name)!, parts[i]);
    entries.unshift(result.entry);
    if (result.tooLong) tooLong.push(withRows[i].name);
  }
  await appendParts(target, parts);
  const tail = new SqlWriter(target);
  for (const statement of [...(await sequenceStatements(db, withRows)), ...schema.after.map((sql) => `${sql};`)]) await tail.write(statement);
  await tail.flush();
  const after = await rowCounts(db, withRows);
  const changed = entries.filter((t) => t.rows !== after.get(t.name) || t.rows !== before.get(t.name)).map((t) => t.name);
  return { tables: entries, changed, tooLong };
}

function warnings(ctx: Ctx, dumped: Dumped, manifest: Manifest): void {
  if (dumped.changed.length > 0) {
    ctx.warn("CHANGED_DURING_BACKUP", `Rows were added or removed while the backup ran (${dumped.changed.join(", ")}), so tables may not match each other. Run it again when the site is quiet.`);
  }
  if (dumped.tooLong.length > 0) {
    ctx.warn("ROW_TOO_LONG", `${dumped.tooLong.join(", ")} has a row that needs an SQL statement over ${MAX_STATEMENT_BYTES} bytes. It is in the backup, but D1 may refuse to import it.`);
  }
  const plugin = manifest.virtual.filter((n) => n !== "content_fts");
  if (plugin.length > 0) ctx.warn("INDEX_NOT_INCLUDED", `${plugin.join(", ")}: search tables are restored empty. The site only refills its own (content_fts).`);
}

export async function runBackup(ctx: Ctx): Promise<Outcome> {
  const site = await readSite(ctx.cwd, String(ctx.values.config));
  const live = ctx.values.local !== true;
  const db = await openDatabase(ctx, site, live);
  const skipRows = ctx.values["include-sessions"] === true ? [] : SESSION_TABLES;
  const dir = backupDir(ctx, site);
  if (typeof ctx.values.out !== "string") await ensureCmsIgnored(ctx.cwd);
  const schema = await ctx.progress(`Reading ${db.name}`, () => readSchema(db));
  await createBackupDir(dir);
  let manifest: Manifest;
  try {
    const dumped = await ctx.progress(`Backing up ${plural(schema.tables.length, "table")}`, () => dump(db, schema, dir, skipRows));
    manifest = await writeManifest(dir, {
      createdAt: ctx.io.now().toISOString(),
      cli: VERSION,
      core: site.coreVersion,
      source: { where: db.where, worker: site.workerName, database: db.name },
      tables: dumped.tables,
      withoutRows: schema.tables.map((t) => t.name).filter((n) => skipRows.includes(n)),
      virtual: schema.virtual,
    });
    warnings(ctx, dumped, manifest);
  } catch (e) {
    await removeBackupDir(dir);
    throw e;
  }
  const rows = manifest.tables.reduce((n, t) => n + t.rows, 0);
  const shown = path.relative(ctx.cwd, dir) || ".";
  return {
    data: { dir, manifest },
    text: [
      `Backed up the ${db.where} database ${db.name}: ${plural(manifest.tables.length, "table")}, ${plural(rows, "row")}, ${Math.max(1, Math.round(manifest.file.bytes / 1024))} KB.`,
      `   ${shown.startsWith("..") ? dir : shown}`,
      "",
      `   Keep it private: it holds password hashes, customer data and orders.${manifest.withoutRows.length > 0 ? " Sessions were left out; everyone signs in again after a restore." : " It also holds live sessions."}`,
      `   ${SECRETS_NOTE}`,
    ].join("\n"),
  };
}
