// 三個「每分鐘 / 每次存檔 / 每次搜尋」的查詢不掃整張表,用真的 migrations 與真的程式碼產生的 SQL 證明:
// 包住 D1 binding,記下每一句 SQL 與它讀了幾列(workerd 的 meta.rows_read),再拿同一句去 EXPLAIN QUERY PLAN。
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";

interface Seen { sql: string; params: unknown[]; rowsRead: number }
const seen = vi.hoisted(() => ({ list: [] as { sql: string; params: unknown[]; rowsRead: number }[], db: null as unknown }));

vi.mock("@/lib/cf", () => ({
  getEnv: () => ({ ...(env as object), DB: seen.db }),
  getDB: () => seen.db,
  getStorage: () => undefined,
}));
vi.mock("@/ext/dx/runtime", async () => {
  const { CoreContentProvider } = await import("../src/ext/dx/content-provider");
  const { HookBus } = await import("../src/ext/hooks");
  const provider = new CoreContentProvider(new HookBus());
  return { getContentProvider: async () => provider };
});
vi.mock("@/ext/loader", () => ({ getExtRuntime: async () => ({ enabled: [], hooks: { doAction: async () => {} } }) }));

import { HookBus } from "../src/ext/hooks";
import { CoreContentProvider } from "../src/ext/dx/content-provider";
import { keepPublishedRelations } from "../src/ext/dx/relation-resolve";
import { runDueJobs } from "../src/lib/jobs";
import { searchContent } from "../src/lib/search";
import { TICK_DUE_SQL } from "../src/lib/wake";

const real = () => (env as unknown as { MIGRATIONS_DB: D1Database }).MIGRATIONS_DB;

function recording(db: D1Database): D1Database {
  const raw = new WeakMap<object, { stmt: D1PreparedStatement; sql: string; params: unknown[] }>();
  const note = (s: { sql: string; params: unknown[] }, r: D1Result) => {
    seen.list.push({ sql: s.sql, params: s.params, rowsRead: (r.meta as { rows_read?: number }).rows_read ?? 0 });
    return r;
  };
  const wrap = (stmt: D1PreparedStatement, sql: string, params: unknown[]): D1PreparedStatement => {
    const self = { stmt, sql, params };
    const out = {
      bind: (...values: unknown[]) => wrap(stmt.bind(...values), sql, values),
      all: async () => note(self, await stmt.all()),
      run: async () => note(self, await stmt.run()),
      raw: async () => {
        const r = note(self, await stmt.all());
        return r.results.map((row) => Object.values(row as object));
      },
      first: async () => note(self, await stmt.all()).results[0] ?? null,
    };
    raw.set(out, self);
    return out as unknown as D1PreparedStatement;
  };
  return {
    prepare: (sql: string) => wrap(db.prepare(sql), sql, []),
    batch: async (list: D1PreparedStatement[]) => {
      const mine = list.map((s) => raw.get(s)!);
      const results = await db.batch(mine.map((m) => m.stmt));
      results.forEach((r, i) => note(mine[i], r));
      return results;
    },
  } as unknown as D1Database;
}

const plan = async (s: Pick<Seen, "sql" | "params">) =>
  (await real().prepare(`EXPLAIN QUERY PLAN ${s.sql}`).bind(...s.params).all<{ detail: string }>()).results.map((r) => r.detail);
const rowsRead = () => seen.list.reduce((n, s) => n + s.rowsRead, 0);

const files = Object.entries(
  import.meta.glob("../migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)
  .map(([path, sql]) => ({ name: path.replace(/^.*\//, ""), sql }))
  .sort((a, b) => (a.name < b.name ? -1 : 1));
const statements = (sql: string) =>
  sql.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n").split(";").map((s) => s.trim()).filter(Boolean);
const apply = async (list: typeof files) => {
  for (const f of list) for (const stmt of statements(f.sql)) await real().prepare(stmt).run();
};

const N = 2000;
const TYPE = "blog.post";
const provider = new CoreContentProvider(new HookBus());
const marker = () => real().prepare("SELECT count(*) AS n FROM content_fts WHERE rowid = 0").first<number>("n");
const indexed = (id: string) => real().prepare("SELECT count(*) AS n FROM content_fts WHERE content_id = ?").bind(id).first<number>("n");

describe("0032 on a site that already has content", () => {
  beforeAll(async () => {
    seen.db = recording(real());
    await provider.ensureType({ type: TYPE, slugField: "title", fields: [{ key: "title", type: "text" }] });
    const at = files.findIndex((f) => f.name.startsWith("0032_"));
    await apply(files.slice(0, at));
    // 既有的站:2,000 筆內容都有索引,其中一筆有舊版留下的重複列。
    const seq = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${N})`;
    await real().batch([
      real().prepare(`${seq} INSERT INTO contents (id, type, locale, translation_group, slug, status, data, created_at, updated_at) SELECT 'c' || i, '${TYPE}', 'en', 'c' || i, 'entry-' || i, 'published', '{"title":"Entry ' || i || '"}', i, i FROM n`),
      real().prepare("INSERT INTO content_fts (content_id, type_key, locale, title, body) SELECT id, type, locale, 'Old copy', 'Old copy' FROM contents WHERE id = 'c7'"),
      real().prepare("INSERT INTO content_fts (content_id, type_key, locale, title, body) SELECT id, type, locale, json_extract(data, '$.title'), json_extract(data, '$.title') FROM contents"),
    ]);
    await apply(files.slice(at));
  });
  beforeEach(() => {
    seen.list = [];
  });

  it("registers every indexed entry and drops the duplicate row", async () => {
    const n = await real()
      .prepare("SELECT count(*) AS n FROM search_index_rows r JOIN content_fts f ON f.rowid = r.fts_rowid AND f.content_id = r.content_id")
      .first<number>("n");
    expect(n).toBe(N);
    expect(await indexed("c7")).toBe(1);
    expect((await real().prepare("SELECT title FROM content_fts WHERE content_id = 'c7'").first<{ title: string }>())?.title).toBe("Entry 7");
  });

  it("the per-minute publish check and publish-due use contents_scheduled", async () => {
    await real().prepare("UPDATE contents SET status = 'draft', publish_at = 5 WHERE id = 'c5'").run();
    await real().prepare("UPDATE contents SET publish_at = 1 WHERE id IN ('c8', 'c9')").run(); // 已發佈、留著舊排程
    const due = await (seen.db as D1Database).prepare(`SELECT ${TICK_DUE_SQL}`).first<{ next_publish: number }>();
    expect(due?.next_publish).toBe(5);
    expect(rowsRead()).toBeLessThan(10);
    expect((await plan(seen.list[0])).filter((d) => /contents/.test(d))).toEqual([expect.stringContaining("contents_scheduled")]);

    seen.list = [];
    await runDueJobs(10);
    const select = seen.list.find((s) => /^select/i.test(s.sql) && /content_submissions/.test(s.sql))!;
    expect((await plan(select)).join("\n")).toContain("contents_scheduled");
    expect(select.rowsRead).toBeLessThan(10);
    expect(await real().prepare("SELECT status FROM contents WHERE id = 'c5'").first<string>("status")).toBe("published");
  });

  it("a slug lookup without a language uses contents_type_slug", async () => {
    expect((await provider.getBySlug(TYPE, "entry-1234"))?.id).toBe("c1234");
    expect((await plan(seen.list[0])).join("\n")).toContain("contents_type_slug");
    expect(rowsRead()).toBeLessThan(5);
  });

  it("the first search checks the whole index once; the next ones read almost nothing extra", async () => {
    expect((await searchContent("Entry 1234", 5)).map((r) => r.id)).toContain("c1234");
    expect(rowsRead()).toBeGreaterThan(N);
    expect(await marker()).toBe(1);
    seen.list = [];
    expect((await searchContent("Entry 1234", 5)).map((r) => r.id)).toEqual(["c1234"]);
    expect(rowsRead()).toBeLessThan(100);
  });

  it("saving, creating and deleting never scan the index", async () => {
    await provider.update(TYPE, "c10", { title: "Renamed ten" });
    const fts = () => seen.list.filter((s) => /content_fts/.test(s.sql)).reduce((n, s) => n + s.rowsRead, 0);
    expect(fts()).toBeLessThan(20);
    expect(await indexed("c10")).toBe(1);
    seen.list = [];
    const made = await provider.create(TYPE, { title: "Brand new" });
    expect(fts()).toBeLessThan(20);
    expect((await searchContent("Brand", 5)).map((r) => r.id)).toEqual([made.id]);
    seen.list = [];
    await provider.delete(TYPE, made.id);
    expect(fts()).toBeLessThan(20);
    expect(await indexed(made.id)).toBe(0);
  });

  it("two saves at once leave one row", async () => {
    await Promise.all([provider.update(TYPE, "c11", { title: "Eleven a" }), provider.update(TYPE, "c11", { title: "Eleven b" })]);
    expect(await indexed("c11")).toBe(1);
  });

  it("a row written by the previous version (not registered) is replaced, not duplicated", async () => {
    await real().prepare("DELETE FROM content_fts WHERE content_id = 'c12'").run();
    await real().prepare("INSERT INTO content_fts (content_id, type_key, locale, title, body) VALUES ('c12', ?, 'en', 'Old twelve', 'Old twelve')").bind(TYPE).run();
    await provider.update(TYPE, "c12", { title: "Twelve" });
    expect(await indexed("c12")).toBe(1);
  });

  it("the tenth entry with the same title asks for free slugs in two queries", async () => {
    const slugs: (string | null)[] = [];
    for (let i = 0; i < 10; i++) {
      seen.list = [];
      slugs.push((await provider.create(TYPE, { title: "Same" })).slug);
    }
    expect(slugs).toEqual(["same", ...Array.from({ length: 9 }, (_, i) => `same-${i + 2}`)]);
    expect(seen.list.filter((s) => /^select/i.test(s.sql) && /"slug" in/.test(s.sql))).toHaveLength(2);
  });

  it("a new entry whose index write failed is found by the next search", async () => {
    await searchContent("Entry", 1);
    await real()
      .prepare("INSERT INTO contents (id, type, locale, translation_group, slug, status, data, created_at, updated_at) VALUES ('lost', ?, 'en', 'lost', 'lost', 'draft', '{\"title\":\"Lost sheep\"}', 1, 1)")
      .bind(TYPE)
      .run();
    expect((await searchContent("sheep", 5)).map((r) => r.id)).toEqual(["lost"]);
  });

  it("an older entry missing from the index is filled in by the daily check", async () => {
    await searchContent("Entry", 1);
    await provider.update(TYPE, "c20", { title: "Zebra" });
    await real().prepare("DELETE FROM content_fts WHERE content_id = 'c20'").run();
    expect(await searchContent("Zebra", 5)).toEqual([]);
    vi.useFakeTimers({ now: Date.now() + 25 * 60 * 60_000, toFake: ["Date"] });
    try {
      expect((await searchContent("Zebra", 5)).map((r) => r.id)).toEqual(["c20"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("after `cms restore` (index empty, search_index_rows copied back full) everything is searchable again", async () => {
    await searchContent("Entry", 1);
    const ddl = await real().prepare("SELECT sql FROM sqlite_master WHERE name = 'content_fts'").first<string>("sql");
    await real().prepare("DROP TABLE content_fts").run();
    await real().prepare(ddl!).run();
    // 有人在第一次搜尋之前先存了幾篇:索引不是空的,而且新的 rowid 撞上別筆舊的登記。
    await provider.update(TYPE, "c30", { title: "Saved first" });
    await provider.update(TYPE, "c2", { title: "Saved second" });
    for (let i = 0; i < 4; i++) await searchContent("Entry 1999", 5); // 一次最多補 800 筆
    expect((await searchContent("Entry 1999", 5)).map((r) => r.id)).toEqual(["c1999"]);
    expect(await marker()).toBe(1);
    const gaps = await real()
      .prepare("SELECT count(*) AS n FROM contents c LEFT JOIN search_index_rows r ON r.content_id = c.id LEFT JOIN content_fts f ON f.rowid = r.fts_rowid AND f.content_id = c.id WHERE f.rowid IS NULL")
      .first<number>("n");
    expect(gaps).toBe(0);
    expect(await real().prepare("SELECT count(*) - count(DISTINCT content_id) AS n FROM content_fts").first<number>("n")).toBe(0);
    seen.list = [];
    await searchContent("Entry 1999", 5);
    expect(rowsRead()).toBeLessThan(100);
  });

  it("related items of a whole API page are looked up in batches of at most 100 bound values", async () => {
    await real().prepare("UPDATE contents SET status = 'draft' WHERE id = 'c100'").run();
    const rel = (i: number) => Array.from({ length: 5 }, (_, k) => `c${i * 5 + k + 1}`);
    const entries = Array.from({ length: 100 }, (_, i) => ({ data: { title: `e${i}`, main: `c${i + 1}`, tags: rel(i) } }));
    const shown = await keepPublishedRelations(
      [{ key: "main", type: "relation", to: TYPE }, { key: "tags", type: "relations", to: TYPE }],
      [...entries, { data: { title: "missing", main: "nope", tags: ["c100", "nope", "c1"] } }],
    );
    expect(shown[0].data).toEqual({ title: "e0", main: "c1", tags: ["c1", "c2", "c3", "c4", "c5"] });
    expect(shown[99].data).toEqual({ title: "e99", tags: rel(99) });
    expect(shown[100].data).toEqual({ title: "missing", tags: ["c1"] });
    expect(seen.list.length).toBe(6); // 501 個不同的 id,每批 90
    expect(Math.max(...seen.list.map((s) => s.params.length))).toBeLessThanOrEqual(100);
  });
});
