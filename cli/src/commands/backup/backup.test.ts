// `cms backup` and `cms restore` against a real D1 engine (workerd through
// wrangler's getPlatformProxy), behind the fake Cloudflare port. What stays faked:
// Cloudflare's API and wrangler's file import, which here runs the file's statements
// in one batch, as `wrangler d1 execute --local --file` does.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getPlatformProxy } from "wrangler";
import { createFakePort, fakeCloudflare, type FakePort } from "../../cloudflare/fake.js";
import { CloudflareError } from "../../cloudflare/port.js";
import type { ExecResult, Executor } from "../../exec.js";
import type { Deps, Io } from "../../frame/context.js";
import type { Prompt } from "../../frame/prompt.js";
import { runNew } from "../router.js";
import { rowStatements, splitText } from "./rows.js";
import { parentsFirst, type Table } from "./schema.js";

interface Db {
  prepare(sql: string): { all(): Promise<{ results: Record<string, unknown>[] }> };
  batch(statements: unknown[]): Promise<unknown>;
}

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const MIGRATIONS = path.resolve(__dirname, "../../../../migrations");
const TARGETS = ["t1", "t2", "t3", "t4"];

/** Statements of an SQL file: quotes, comments and trigger bodies respected. */
function statementsOf(sql: string): string[] {
  const out: string[] = [];
  let current = "";
  for (const token of sql.match(/'(?:[^']|'')*'|"[^"]*"|`[^`]*`|--[^\n]*\n?|\/\*[\s\S]*?\*\/|;|[^'"`;\-/]+|[\s\S]/g) ?? []) {
    if (token !== ";") current += token;
    else if (/^\s*CREATE TRIGGER/i.test(current) && !/\bEND\s*$/i.test(current)) current += token;
    else {
      if (current.replace(/--[^\n]*/g, "").trim() !== "") out.push(current);
      current = "";
    }
  }
  return out;
}

const runSql = async (db: Db, sql: string) => void (await db.batch(statementsOf(sql).map((s) => db.prepare(s))));
const all = async (db: Db, sql: string) => (await db.prepare(sql).all()).results;

let proxy: { env: Record<string, unknown>; dispose(): Promise<void> };
let root: string;
const database = (id: string) => proxy.env[id] as Db;

const LONG = `第一行\n第二行 with the two characters \\n, 'quotes' and BEGIN TRANSACTION; ${"長文😀'".repeat(30_000)}`;
const quoted = (s: string) => `'${s.replaceAll("'", "''")}'`;

async function seed(db: Db): Promise<void> {
  for (const file of (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort()) {
    await runSql(db, await readFile(path.join(MIGRATIONS, file), "utf8"));
  }
  const content = (id: string, data: string) =>
    `INSERT INTO contents (id, translation_group, type, slug, locale, status, data, created_at, updated_at) VALUES ('${id}', '${id}', 'recipe.recipe', '${id}', 'zh-Hant', 'published', ${data}, 1, 2)`;
  await db.batch(
    [
      "INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('u1', 'a@example.com', 'hash-1', '王小明', 'admin', 1), ('u2', 'b@example.com', 'hash-2', 'B', 'editor', 1)",
      "INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('live-session-token', 'u1', 9999999999999, 1)",
      ...Array.from({ length: 1_200 }, (_, i) => content(`c${i}`, quoted(JSON.stringify({ title: `食譜 ${i}`, body: "one\ntwo" })))),
      content("long", "''"),
      ...splitText(quoted(LONG)).map((p) => `UPDATE contents SET data = data || ${p} WHERE id = 'long'`),
      "INSERT INTO content_fts (content_id, type_key, locale, title, body) VALUES ('c1', 'recipe.recipe', 'zh-Hant', 'x', 'y')",
      // What a plugin might create: a parent found after its child, a self reference,
      // a generated column, no rowid, an AUTOINCREMENT counter ahead of its rows.
      "CREATE TABLE ext_a_items (id INTEGER PRIMARY KEY, order_id TEXT REFERENCES ext_z_orders(id), up INTEGER REFERENCES ext_a_items(id), price REAL, raw BLOB, label TEXT, shout TEXT GENERATED ALWAYS AS (label || '!') VIRTUAL)",
      "CREATE TABLE ext_z_orders (id TEXT PRIMARY KEY) WITHOUT ROWID",
      "INSERT INTO ext_z_orders VALUES ('o1'), ('o2')",
      "INSERT INTO ext_a_items (id, order_id, up, price, raw, label) VALUES (9223372036854775807, 'o1', NULL, 0.1, X'00FF27', 'x'), (2, 'o2', 9223372036854775807, 3.0, NULL, CAST(X'610062' AS TEXT))",
      "CREATE TABLE ext_seq (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT -- a comment; with 'quotes\n)",
      "INSERT INTO ext_seq (v) VALUES ('a'), ('b'), ('c')",
      "DELETE FROM ext_seq WHERE id = 3",
      "CREATE INDEX ext_seq_v ON ext_seq (v)",
      "CREATE TRIGGER ext_seq_t AFTER INSERT ON ext_seq BEGIN INSERT INTO ext_z_orders VALUES (new.v || new.id); END",
    ].map((s) => db.prepare(s)),
  );
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "cms-backup-d1-"));
  const config = path.join(root, "wrangler.jsonc");
  await writeFile(config, JSON.stringify({ name: "t", compatibility_date: "2026-01-01", d1_databases: ["source", ...TARGETS].map((id) => ({ binding: id, database_name: id, database_id: id })) }));
  proxy = await getPlatformProxy({ configPath: config, persist: false });
  await seed(database("source"));
}, 60_000);
afterAll(async () => {
  await proxy.dispose();
  await rm(root, { recursive: true, force: true });
});

let site: string;
beforeEach(async () => {
  site = await mkdtemp(path.join(tmpdir(), "cms-backup-"));
  await pointAt("source");
});
afterEach(async () => {
  await rm(site, { recursive: true, force: true });
});

async function pointAt(id: string): Promise<void> {
  await writeFile(
    path.join(site, "wrangler.jsonc"),
    JSON.stringify({ name: "cms-acme", account_id: ACCOUNT, d1_databases: [{ binding: "DB", database_name: "cms-acme-db", database_id: id, migrations_dir: "migrations" }], r2_buckets: [] }),
  );
}

interface Harness {
  deps: Deps;
  port: FakePort;
  execs: string[][];
  out(): string;
  err(): string;
}

const OK: ExecResult = { code: 0, stdout: "", stderr: "" };

function harness(o: { tty?: boolean; answers?: string[]; signedIn?: boolean; importFile?: (file: string, id: string) => Promise<ExecResult>; query?: (id: string, sql: string) => Promise<Record<string, unknown>[]> } = {}): Harness {
  let stdout = "";
  let stderr = "";
  const execs: string[][] = [];
  const answers = [...(o.answers ?? [])];
  const prompt: Prompt = { confirm: async () => answers.shift() === "yes", select: async (_q, c) => c[0].value, text: async () => String(answers.shift()), secret: async () => "" };
  const io: Io = {
    out: (t) => void (stdout += t), err: (t) => void (stderr += t),
    stdinTty: o.tty ?? false, stdoutTty: o.tty ?? false, stderrTty: false,
    env: { NO_COLOR: "1" }, nodeVersion: "v22.12.0", now: () => new Date("2026-11-14T12:00:00Z"),
  };
  const importFile = o.importFile ?? (async (file, id) => (await runSql(database(id), await readFile(file, "utf8")), OK));
  const exec: Executor = async (_cmd, given) => {
    const args = given[0] === "wrangler" ? given.slice(1) : given; // `npx wrangler …`: the site has no node_modules
    execs.push([...args]);
    if (args.includes("whoami")) return { ...OK, stdout: JSON.stringify({ loggedIn: o.signedIn ?? true }) };
    const file = args[args.indexOf("--file") + 1];
    const config = JSON.parse(await readFile(args[args.indexOf("--config") + 1], "utf8")) as { d1_databases: { database_id: string }[] };
    return importFile(file, config.d1_databases[0].database_id);
  };
  const port = createFakePort(
    fakeCloudflare({ identity: { authenticated: true, source: { kind: "oauth", label: "cf" }, accounts: [{ id: ACCOUNT, name: "Acme" }] }, query: o.query ?? ((id, sql) => all(database(id), sql)) }),
  );
  return { deps: { io, exec, cloudflare: () => port, prompt }, port, execs, out: () => stdout, err: () => stderr };
}

const run = (h: Harness, argv: string[]) => runNew(argv, site, "0.13.0", h.deps);
const json = (h: Harness) => JSON.parse(h.out());

/** The backup of `source`, taken once and copied into the test's site as bk. */
async function backUp(): Promise<string> {
  const kept = path.join(root, "bk");
  if (!existsSync(kept)) {
    const h = harness();
    expect(await run(h, ["backup", "--out", kept, "--json"])).toBe(0);
  }
  await cp(kept, path.join(site, "bk"), { recursive: true });
  return path.join(site, "bk");
}

describe("cms backup and cms restore", () => {
  it("round trip: every row, plugin tables, foreign keys, the search table recreated empty", async () => {
    const h = harness();
    expect(await run(h, ["backup", "--out", "bk", "--json"])).toBe(0);
    const { data, warnings } = json(h);
    expect(warnings).toEqual([]);
    const names = data.manifest.tables.map((t: { name: string }) => t.name);
    expect(names).toContain("ext_a_items");
    expect(names.filter((n: string) => n.startsWith("content_fts"))).toEqual([]);
    expect(names.indexOf("ext_z_orders")).toBeLessThan(names.indexOf("ext_a_items"));
    expect(data.manifest.tables.find((t: { name: string }) => t.name === "contents").rows).toBe(1_201);
    // Read only: nothing but queries, and no wrangler.
    expect(h.port.calls.filter((c) => !/^(whoami|query)/.test(c))).toEqual([]);
    expect(h.execs).toEqual([]);

    await pointAt("t1");
    const r = harness();
    expect(await run(r, ["restore", "bk", "--remote", "--yes", "--confirm", "cms-acme-db", "--json"])).toBe(0);
    expect(json(r).data).toMatchObject({ verified: true, where: "live" });
    const [from, to] = [database("source"), database("t1")];
    for (const table of names) {
      const select = `SELECT * FROM "${table}" ORDER BY 1`;
      expect(await all(to, select), table).toEqual(await all(from, select));
    }
    expect((await all(to, "SELECT data FROM contents WHERE id = 'long'"))[0].data).toBe(LONG);
    expect(await all(to, "SELECT CAST(id AS TEXT) AS id, hex(raw) AS raw, hex(label) AS label FROM ext_a_items ORDER BY ext_a_items.id")).toEqual([
      { id: "2", raw: "", label: "610062" },
      { id: "9223372036854775807", raw: "00FF27", label: "78" },
    ]);
    expect(await all(to, "SELECT seq FROM sqlite_sequence WHERE name = 'ext_seq'")).toEqual([{ seq: 3 }]);
    expect(await all(to, "SELECT count(*) AS n FROM content_fts")).toEqual([{ n: 0 }]);
    expect(await all(to, "SELECT name FROM sqlite_master WHERE name IN ('ext_seq_v', 'ext_seq_t') ORDER BY name")).toEqual([{ name: "ext_seq_t" }, { name: "ext_seq_v" }]);
    // Foreign keys still hold in the restored database.
    await expect(all(to, "INSERT INTO ext_a_items (id, order_id) VALUES (7, 'nobody')")).rejects.toThrow(/FOREIGN KEY/);
  }, 60_000);

  it("leaves sessions out, but creates their table; --include-sessions keeps them", async () => {
    const dir = await backUp();
    const sql = await readFile(path.join(dir, "database.sql"), "utf8");
    expect(sql).not.toContain("live-session-token");
    expect(sql).toContain("CREATE TABLE `sessions`");
    expect(JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8")).withoutRows).toEqual(["sessions"]);
    await rm(dir, { recursive: true });
    expect(await run(harness(), ["backup", "--out", "bk", "--include-sessions"])).toBe(0);
    expect(await readFile(path.join(dir, "database.sql"), "utf8")).toContain("live-session-token");
  }, 60_000);

  it("writes private files that git ignores, by default under .cms/backups", async () => {
    const h = harness();
    expect(await run(h, ["backup"])).toBe(0);
    const dir = path.join(site, ".cms", "backups", "cms-acme-2026-11-14-12-00-00");
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await readdir(dir)).sort()).toEqual([".gitignore", "database.sql", "manifest.json"]);
    for (const f of await readdir(dir)) expect((await stat(path.join(dir, f))).mode & 0o777, f).toBe(0o600);
    expect(await readFile(path.join(dir, ".gitignore"), "utf8")).toBe("*\n");
    expect(await readFile(path.join(site, ".gitignore"), "utf8")).toContain("/.cms/");
    expect(h.out()).toContain("SECRETS_KEY");
    expect(h.out()).toContain("password hashes");
  }, 60_000);

  it("refuses a folder with something in it, and leaves no half backup behind", async () => {
    await mkdir(path.join(site, "bk"));
    await writeFile(path.join(site, "bk", "notes.txt"), "mine");
    const h = harness();
    expect(await run(h, ["backup", "--out", "bk", "--json"])).toBe(1);
    expect(json(h).error.code).toBe("DEST_EXISTS");
    expect(await readdir(path.join(site, "bk"))).toEqual(["notes.txt"]);

    const failing = harness({
      query: async (id, sql) => {
        if (sql.includes('FROM "users" ORDER')) throw new CloudflareError("TRANSIENT", "reset");
        return all(database(id), sql);
      },
    });
    expect(await run(failing, ["backup", "--out", "other", "--json"])).toBe(5);
    expect(existsSync(path.join(site, "other"))).toBe(false);
  }, 60_000);

  it("says so when rows were added while it read", async () => {
    let counts = 0;
    const h = harness({
      query: async (id, sql) => {
        const rows = await all(database(id), sql);
        if (sql.startsWith("SELECT (SELECT count(*)") && ++counts === 2) return rows.map((r) => ({ ...r, n0: Number(r.n0) + 1 }));
        return rows;
      },
    });
    expect(await run(h, ["backup", "--json"])).toBe(0);
    expect(json(h).warnings[0].code).toBe("CHANGED_DURING_BACKUP");
  }, 60_000);

  it("restore refuses a database that has a table, and a dump that was changed", async () => {
    const dir = await backUp();
    const h = harness();
    expect(await run(h, ["restore", "bk", "--remote", "--yes", "--confirm", "cms-acme-db", "--json"])).toBe(4);
    expect(json(h).error.code).toBe("DATABASE_NOT_EMPTY");
    expect(h.execs.some((a) => a.includes("--file"))).toBe(false);

    await pointAt("t2");
    await writeFile(path.join(dir, "database.sql"), `${await readFile(path.join(dir, "database.sql"), "utf8")}-- changed\n`);
    const changed = harness();
    expect(await run(changed, ["restore", "bk", "--remote", "--yes", "--confirm", "cms-acme-db", "--json"])).toBe(1);
    expect(json(changed).error.code).toBe("BACKUP_INVALID");
    const none = harness();
    expect(await run(none, ["restore", ".", "--json"])).toBe(1);
    expect(json(none).error.code).toBe("BACKUP_INVALID");
  }, 60_000);

  it("restoring into the live database needs its name; --dry-run and a wrong name change nothing", async () => {
    await backUp();
    await pointAt("t2");
    const cases: [string[], Parameters<typeof harness>[0], number][] = [
      [["--dry-run"], {}, 0],
      [["--yes"], {}, 3],
      [["--yes", "--confirm", "other"], {}, 2],
      [[], { tty: true, answers: ["cms-acme"] }, 130],
      [["--yes", "--confirm", "cms-acme-db"], { signedIn: false }, 3],
    ];
    for (const [flags, options, exit] of cases) {
      const h = harness(options);
      expect(await run(h, ["restore", "bk", "--remote", ...flags]), flags.join(" ")).toBe(exit);
      expect(h.execs.some((a) => a.includes("--file"))).toBe(false);
    }
    expect(await all(database("t2"), "SELECT name FROM sqlite_master WHERE name = 'users'")).toEqual([]);
    const typed = harness({ tty: true, answers: ["cms-acme-db"] });
    expect(await run(typed, ["restore", "bk", "--remote"])).toBe(0);
    expect(typed.execs.at(-1)).toEqual(["d1", "execute", "cms-acme-db", "--remote", "--yes", "--config", path.join(site, "wrangler.jsonc"), "--file", path.join(site, "bk", "database.sql")]);
  }, 60_000);

  it("reports an import that failed, and one that lost something", async () => {
    await backUp();
    await pointAt("t3");
    const failed = harness({ importFile: async () => ({ code: 1, stdout: "", stderr: "✘ [ERROR] Statement too long" }) });
    expect(await run(failed, ["restore", "bk", "--remote", "--yes", "--confirm", "cms-acme-db", "--json"])).toBe(1);
    expect(json(failed).error).toMatchObject({ code: "RESTORE_FAILED", message: expect.stringContaining("Statement too long") });

    const lossy = harness({
      importFile: async (file, id) => {
        await runSql(database(id), `${await readFile(file, "utf8")}DELETE FROM contents WHERE id = 'c5';`);
        return OK;
      },
    });
    expect(await run(lossy, ["restore", "bk", "--remote", "--yes", "--confirm", "cms-acme-db", "--json"])).toBe(1);
    expect(json(lossy)).toMatchObject({ error: { code: "RESTORE_MISMATCH" }, data: { tables: ["contents"] } });
  }, 60_000);

  it("uses the local database with --local, and restore does by default", async () => {
    const h = harness({ importFile: async () => ({ code: 1, stdout: '{ "error": { "text": "no such database" } }', stderr: "" }) });
    expect(await run(h, ["backup", "--local", "--json"])).toBe(1);
    expect(json(h).error).toMatchObject({ code: "WRANGLER_FAILED", message: expect.stringContaining("no such database") });
    expect(h.execs[0].slice(0, 5)).toEqual(["d1", "execute", "cms-acme-db", "--local", "--json"]);
    expect(h.port.calls).toEqual([]);
    await backUp();
    const r = harness();
    await run(r, ["restore", "bk", "--yes", "--json"]);
    expect(r.execs[0]).toContain("--local");
    expect(r.port.calls).toEqual([]);
  }, 60_000);
});

describe("rowStatements", () => {
  const table: Table = { name: "t", sql: "", columns: ["id", "a", "b"], primaryKey: ["id"], rowid: "rowid" };

  it("cuts a long text into statements D1 accepts, never inside an escaped quote or a character", () => {
    const text = `'${"字''😀".repeat(40_000)}'`;
    const statements = rowStatements(table, ["'k'", text, "1"]);
    expect(statements.length).toBeGreaterThan(2);
    for (const s of statements) expect(Buffer.byteLength(s)).toBeLessThanOrEqual(100_000);
    expect(splitText(text).map((p) => p.slice(1, -1)).join("")).toBe(text.slice(1, -1));
  });

  it("keeps a row whole when nothing can address it again", () => {
    const text = `'${"x".repeat(120_000)}'`;
    expect(rowStatements({ ...table, primaryKey: [] }, ["'k'", text, "1"])).toHaveLength(1);
    expect(rowStatements(table, ["NULL", text, "1"])).toHaveLength(1);
  });
});

describe("parentsFirst", () => {
  it("orders parents before children and survives a cycle", () => {
    const names = (r: [string, string[]][]) => parentsFirst(["a", "b", "c"].map((name) => ({ name })), new Map(r)).map((t) => t.name);
    expect(names([["a", ["b"]], ["b", ["c"]]])).toEqual(["c", "b", "a"]);
    expect(names([["a", ["b"]], ["b", ["a"]]])).toHaveLength(3);
  });
});
