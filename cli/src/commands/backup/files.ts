// A backup on disk: one folder with database.sql (runs into an empty database) and
// manifest.json (what it holds, with checksums). The dump has password hashes and
// customer data, so the folder is 0700, its files 0600, and a .gitignore inside keeps
// it out of version control wherever it is put.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, chmod, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { CliError } from "../../frame/errors.js";

export const SQL_FILE = "database.sql";
export const MANIFEST_FILE = "manifest.json";
const FORMAT = "cms-backup";
const FORMAT_VERSION = 1;

export interface ManifestTable {
  name: string;
  rows: number;
  /** Of the rows; the same rows in another database give the same value. */
  sha256: string;
}

export interface Manifest {
  format: typeof FORMAT;
  version: number;
  createdAt: string;
  cli: string;
  core: string | null;
  source: { where: "live" | "local"; worker: string; database: string };
  file: { name: typeof SQL_FILE; bytes: number; sha256: string };
  tables: ManifestTable[];
  /** Tables created empty on purpose. */
  withoutRows: string[];
  /** Virtual tables, created empty: their content is an index of other tables. */
  virtual: string[];
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** A new, private folder. Refuses one that already has something in it. */
export async function createBackupDir(dir: string): Promise<void> {
  const found = await lstat(dir).catch(() => undefined);
  if (found && (!found.isDirectory() || (await readdir(dir)).length > 0)) {
    throw new CliError({ code: "DEST_EXISTS", message: `${dir} already exists and is not an empty folder.`, hint: "Choose another folder with --out." });
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await writeFile(path.join(dir, ".gitignore"), "*\n", { mode: 0o600, flag: "wx" });
}

/** Remove what an unfinished backup wrote: half a dump must not look like a backup. */
export async function removeBackupDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/** Appends to a 0600 file, a megabyte at a time. */
export class SqlWriter {
  private pending: string[] = [];
  private size = 0;

  constructor(readonly file: string) {}

  async write(statement: string): Promise<void> {
    this.pending.push(statement);
    this.size += statement.length;
    if (this.size > 1_000_000) await this.flush();
  }

  async flush(): Promise<void> {
    const text = this.pending.map((s) => `${s}\n`).join("");
    this.pending = [];
    this.size = 0;
    await appendFile(this.file, text, { mode: 0o600 });
  }
}

export async function appendParts(target: string, parts: readonly string[]): Promise<void> {
  for (const part of parts) {
    for await (const chunk of createReadStream(part)) await appendFile(target, chunk as Buffer, { mode: 0o600 });
    await rm(part, { force: true });
  }
}

export async function writeManifest(dir: string, manifest: Omit<Manifest, "format" | "version" | "file">): Promise<Manifest> {
  const sql = path.join(dir, SQL_FILE);
  const whole: Manifest = {
    format: FORMAT,
    version: FORMAT_VERSION,
    ...manifest,
    file: { name: SQL_FILE, bytes: (await stat(sql)).size, sha256: await sha256Of(sql) },
  };
  await writeFile(path.join(dir, MANIFEST_FILE), `${JSON.stringify(whole, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return whole;
}

function invalid(message: string, hint?: string): CliError {
  return new CliError({ code: "BACKUP_INVALID", message, ...(hint ? { hint } : {}) });
}

function isManifest(v: unknown): v is Manifest {
  const m = v as Partial<Manifest> | null;
  return (
    m !== null && typeof m === "object" && m.format === FORMAT && Array.isArray(m.tables) && Array.isArray(m.withoutRows) &&
    typeof m.file?.sha256 === "string" && typeof m.createdAt === "string" && typeof m.source?.database === "string" &&
    m.tables.every((t) => typeof t?.name === "string" && typeof t.rows === "number" && typeof t.sha256 === "string")
  );
}

/** Read a backup folder and check the dump against its manifest. */
export async function readBackup(dir: string): Promise<Manifest> {
  const text = await readFile(path.join(dir, MANIFEST_FILE), "utf8").catch(() => undefined);
  if (text === undefined) throw invalid(`${dir} is not a backup: it has no ${MANIFEST_FILE}.`, "Give the folder that cms backup wrote.");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid(`${MANIFEST_FILE} in ${dir} is not valid JSON.`);
  }
  if (!isManifest(value)) throw invalid(`${MANIFEST_FILE} in ${dir} is not a cms backup manifest.`);
  if (value.version !== FORMAT_VERSION) throw invalid(`This backup has format ${String(value.version)}; this CLI reads format ${FORMAT_VERSION}.`, "Use the CLI version that wrote it (see cli in the manifest).");
  const actual = await sha256Of(path.join(dir, SQL_FILE)).catch(() => undefined);
  if (actual === undefined) throw invalid(`${SQL_FILE} is missing from ${dir}.`);
  if (actual !== value.file.sha256) throw invalid(`${SQL_FILE} does not match the checksum in ${MANIFEST_FILE}: the file was changed or is incomplete.`);
  return value;
}
