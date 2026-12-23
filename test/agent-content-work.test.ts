import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";

// AI 工具做內容工作:找得到(篩選、游標)、讀得省(Markdown、一段一段、挑欄位)、一次改多筆、寫完知道
// 哪裡要修。全部跑在真的 D1 上;R2 是一個記憶體裡的替身,只回測試放進去的東西。
const media = new Map<string, { alt?: string }>();
let headCalls = 0;
vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => ({
    head: async (key: string) => {
      headCalls++;
      const file = media.get(key);
      return file ? { size: 1, httpMetadata: { contentType: "image/png" }, customMetadata: file.alt ? { alt: file.alt } : {} } : null;
    },
  }),
}));

const runtime = vi.hoisted(() => ({
  enabled: [] as { id: string; layer?: string; publicRoutes?: { match: (s: string[]) => Record<string, string> | null }[] }[],
  all: [] as { id: string }[],
}));
vi.mock("@/ext/loader", async () => {
  const { HookBus } = await import("../src/ext/hooks");
  return {
    getExtRuntime: async () => ({ ...runtime, hooks: new HookBus(), byId: () => undefined, unavailableById: new Map() }),
  };
});

import { invokeAgentTool, type AgentTool, type AgentToolCtx } from "../src/ext/agent-tools";
import { coreAgentTools } from "../src/ext/agent-tools-core";
import { listDeclarativeAgentTools } from "../src/ext/dx/agent-tools";
import { CoreContentProvider } from "../src/ext/dx/content-provider";
import { compilePattern, matchSegments } from "../src/ext/dx/route-matcher";
import { HookBus } from "../src/ext/hooks";
import { parseManifest } from "../src/ext/dx/manifest";
import { agentPreviewSchema } from "../src/ext/agent-preview";
import { invalidateSettingsCache } from "../src/lib/settings";

const d1 = () => (env as { DB: D1Database }).DB;

const MANIFEST = {
  kind: "declarative",
  id: "blog",
  name: "Blog",
  version: "1.0.0",
  coreApi: ">=1.28.0",
  contentTypes: [
    {
      name: "post",
      label: "Post",
      slugField: "title",
      fields: [
        { key: "title", type: "text", required: true },
        { key: "summary", type: "text" },
        { key: "body", type: "richtext" },
        { key: "cover", type: "media" },
        { key: "tags", type: "relations", to: "blog.tag" },
        { key: "eventAt", type: "date" },
        { key: "views", type: "number" },
        { key: "featured", type: "boolean" },
        { key: "rows", type: "repeater", fields: [{ key: "note", type: "richtext" }] },
      ],
    },
    { name: "tag", label: "Tag", slugField: "title", fields: [{ key: "title", type: "text", required: true }] },
    { name: "message", kind: "submission", fields: [{ key: "title", type: "text" }] },
  ],
  adminPages: [
    { slug: "", title: "Posts", view: "collection", contentType: "post" },
    { slug: "tags", title: "Tags", view: "collection", contentType: "tag" },
  ],
  publicRoutes: [
    { pattern: "/blog", view: "list", contentType: "post" },
    { pattern: "/blog/:slug", view: "detail", contentType: "post" },
  ],
};

beforeAll(async () => {
  for (const ddl of [
    "CREATE TABLE IF NOT EXISTS contents (id TEXT PRIMARY KEY, type TEXT NOT NULL, locale TEXT NOT NULL DEFAULT 'en', translation_group TEXT NOT NULL DEFAULT '', slug TEXT, status TEXT NOT NULL DEFAULT 'draft', publish_at INTEGER, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);",
    "CREATE VIRTUAL TABLE IF NOT EXISTS content_fts USING fts5(content_id UNINDEXED, type_key UNINDEXED, locale UNINDEXED, title, body, tokenize = 'unicode61 remove_diacritics 2');",
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
    "CREATE TABLE IF NOT EXISTS declarative_extensions (id TEXT PRIMARY KEY, version TEXT NOT NULL, manifest TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, scripts_approval TEXT);",
    "CREATE TABLE IF NOT EXISTS content_revisions (id TEXT PRIMARY KEY, content_id TEXT NOT NULL, type TEXT NOT NULL, slug TEXT, status TEXT NOT NULL, publish_at INTEGER, data TEXT NOT NULL, actor_id TEXT, reason TEXT NOT NULL, created_at INTEGER NOT NULL);",
    "CREATE UNIQUE INDEX IF NOT EXISTS contents_group_locale ON contents (translation_group, locale);",
    "CREATE TABLE IF NOT EXISTS content_translations (content_id TEXT PRIMARY KEY NOT NULL REFERENCES contents(id) ON DELETE CASCADE, source_id TEXT NOT NULL, source_updated_at INTEGER NOT NULL, source_hashes TEXT NOT NULL, pending INTEGER DEFAULT 0 NOT NULL, updated_at INTEGER NOT NULL);",
  ]) await d1().exec(ddl);
});

let tools: Map<string, AgentTool>;

beforeEach(async () => {
  for (const table of ["content_translations", "contents", "content_fts", "settings", "declarative_extensions", "content_revisions"]) await d1().exec(`DELETE FROM ${table};`);
  media.clear();
  headCalls = 0;
  await d1()
    .prepare("INSERT INTO settings (key, value, updated_at) VALUES ('core.siteUrl', '\"https://site.test\"', 0), ('core.timeZone', '\"Asia/Taipei\"', 0)")
    .run();
  await d1().prepare("INSERT INTO declarative_extensions (id, version, manifest) VALUES ('blog','1.0.0',?)").bind(JSON.stringify(MANIFEST)).run();
  invalidateSettingsCache();
  const pattern = (p: string) => ({ match: (segments: string[]) => matchSegments(compilePattern(p), segments) });
  runtime.enabled = [{ id: "blog", publicRoutes: [pattern("/blog"), pattern("/blog/:slug")] }];
  runtime.all = [];
  const parsed = parseManifest(MANIFEST);
  if (!parsed.ok) throw new Error(`bad fixture: ${parsed.error}`);
  tools = new Map([...(await listDeclarativeAgentTools()), ...coreAgentTools()].map((t) => [t.name, t]));
});

const provider = new CoreContentProvider(new HookBus());
const ctx = {
  user: { id: "u1", email: "a@test.com", name: "A", role: "admin", avatarKey: null },
  services: { providers: { get: () => provider } },
} as unknown as AgentToolCtx;

async function ok<T = Record<string, unknown>>(name: string, args: unknown): Promise<T> {
  const res = await invokeAgentTool(tools.get(name)!, ctx, args);
  if (!res.ok) throw new Error(`${res.error} ${res.issues?.join("; ") ?? ""}`);
  return res.result as T;
}

interface Seed { type?: string; status?: string; locale?: string; slug?: string | null; at?: number; publishAt?: number | null; group?: string }
async function seed(id: string, data: unknown, opts: Seed = {}): Promise<void> {
  await d1()
    .prepare("INSERT INTO contents (id, type, locale, translation_group, slug, status, publish_at, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .bind(id, opts.type ?? "blog.post", opts.locale ?? "en", opts.group ?? id, opts.slug === undefined ? id : opts.slug, opts.status ?? "draft", opts.publishAt ?? null, typeof data === "string" ? data : JSON.stringify(data), opts.at ?? 1000, opts.at ?? 1000)
    .run();
}
const text = (t: string) => ({ type: "text", text: t });
const doc = (...content: unknown[]) => ({ type: "doc", content });

interface Listed { items: { id: string; title: string; values?: Record<string, unknown> }[]; total: number; nextCursor: string | null }
const ids = (r: Listed) => r.items.map((i) => i.id);
const find = (args: Record<string, unknown>) => ok<Listed>("content.blog_post.list", args);

describe("list finds the entries that need work", () => {
  it("an empty field, however it was left empty", async () => {
    await seed("missing", { title: "a" }, { at: 5 });
    await seed("blank", { title: "b", summary: " \n　" }, { at: 4 });
    await seed("null", { title: "c", summary: null }, { at: 3 });
    await seed("written", { title: "d", summary: "yes" }, { at: 2 });
    await seed("broken", "{not json", { at: 1 });
    const res = await find({ filters: [{ field: "summary", is: "empty" }] });
    expect(ids(res)).toEqual(["missing", "blank", "null", "broken"]);
    expect(res.total).toBe(4);
    expect(ids(await find({ filters: [{ field: "summary", is: "not_empty" }] }))).toEqual(["written"]);
  });

  it("empty rich text, lists, dates and pictures", async () => {
    await seed("none", { title: "a" }, { at: 9 });
    await seed("emptydoc", { body: doc(), tags: [] }, { at: 8 });
    await seed("emptypara", { body: doc({ type: "paragraph" }, { type: "paragraph", content: [text("  ")] }) }, { at: 7 });
    await seed("legacy", { body: "old text", tags: ["t1"] }, { at: 6 });
    await seed("words", { body: doc({ type: "paragraph", content: [text("hi")] }), eventAt: 5 }, { at: 5 });
    await seed("picture", { body: doc({ type: "image", attrs: { src: "x" } }) }, { at: 4 });
    expect(ids(await find({ filters: [{ field: "body", is: "empty" }] }))).toEqual(["none", "emptydoc", "emptypara"]);
    expect(ids(await find({ filters: [{ field: "tags", is: "not_empty" }] }))).toEqual(["legacy"]);
    expect(ids(await find({ filters: [{ field: "eventAt", is: "not_empty" }] }))).toEqual(["words"]);
  });

  it("dates by day in the site's time zone, numbers, checkboxes, relations and words", async () => {
    const taipei = (day: string) => Date.parse(`${day}T00:00:00+08:00`);
    await seed("oct1", { title: "x", eventAt: taipei("2026-10-01"), views: 5, featured: true, tags: ["t1", "t2"] }, { at: 3 });
    await seed("oct2", { title: "50% off", eventAt: taipei("2026-10-02") + 86_399_000, views: 10, body: doc({ type: "paragraph", content: [text("Hello World")] }) }, { at: 2 });
    await seed("oct3", { title: "500 off", eventAt: taipei("2026-10-03") }, { at: 1 });
    expect(ids(await find({ filters: [{ field: "eventAt", is: "from", value: "2026-10-02" }, { field: "eventAt", is: "to", value: "2026-10-02" }] }))).toEqual(["oct2"]);
    expect(ids(await find({ filters: [{ field: "eventAt", is: "equals", value: "2026-10-01" }] }))).toEqual(["oct1"]);
    expect(ids(await find({ filters: [{ field: "views", is: "from", value: 6 }] }))).toEqual(["oct2"]);
    expect(ids(await find({ filters: [{ field: "featured", is: "equals", value: true }] }))).toEqual(["oct1"]);
    expect(ids(await find({ filters: [{ field: "featured", is: "equals", value: false }] }))).toEqual(["oct2", "oct3"]);
    expect(ids(await find({ filters: [{ field: "tags", is: "contains", value: "t2" }] }))).toEqual(["oct1"]);
    expect(ids(await find({ filters: [{ field: "title", is: "contains", value: "50% o" }] }))).toEqual(["oct2"]);
    expect(ids(await find({ filters: [{ field: "body", is: "contains", value: "hello" }] }))).toEqual(["oct2"]);
    expect(ids(await find({ filters: [{ field: "body", is: "contains", value: "paragraph" }] }))).toEqual([]);
  });

  it("the cursor walks every entry once, whatever the sort, even with equal and missing values", async () => {
    for (let i = 0; i < 23; i++) await seed(`e${String(i).padStart(2, "0")}`, { title: `t${i % 4}`, ...(i % 3 === 0 ? {} : { views: i % 5 }) }, { at: 100 + (i % 6) });
    for (const sort of ["updatedAt", "views", "title"]) {
      for (const dir of ["asc", "desc"]) {
        const seen: string[] = [];
        let cursor: string | null = null;
        let calls = 0;
        do {
          const page: Listed = await find({ perPage: 5, sort, dir, ...(cursor ? { cursor } : {}) });
          expect(page.total).toBe(23);
          seen.push(...ids(page));
          cursor = page.nextCursor;
        } while (cursor && ++calls < 10);
        expect(new Set(seen).size, `${sort} ${dir}`).toBe(23);
        expect(seen).toHaveLength(23);
      }
    }
    const first = await find({ perPage: 5 });
    const res = await invokeAgentTool(tools.get("content.blog_post.list")!, ctx, { perPage: 5, sort: "title", cursor: first.nextCursor });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining("same sort") });
    expect(await invokeAgentTool(tools.get("content.blog_post.list")!, ctx, { cursor: "???" })).toMatchObject({ ok: false, error: expect.stringContaining("invalid_cursor") });
  });

  it("returns chosen field values, long ones cut short, and only this type's entries", async () => {
    await seed("a", { title: "A", summary: "s".repeat(500), views: 3, body: doc({ type: "paragraph", content: [text("words")] }) }, { status: "published" });
    await seed("other", { title: "tag" }, { type: "blog.tag" });
    await seed("zh", { title: "中" }, { locale: "zh-Hant" });
    const res = await find({ status: "published", fields: ["summary", "views", "body"] });
    expect(res.items).toHaveLength(1);
    expect(res.items[0]!.values).toEqual({ summary: `${"s".repeat(200)}…`, views: 3, body: "words" });
    expect(ids(await find({ locale: "zh-Hant" }))).toEqual(["zh"]);
  });

  it("says what is wrong with a filter", async () => {
    const list = tools.get("content.blog_post.list")!;
    expect(await invokeAgentTool(list, ctx, { filters: [{ field: "eventAt", is: "from", value: "soon" }] })).toMatchObject({ error: expect.stringContaining("2026-10-01") });
    expect(await invokeAgentTool(list, ctx, { filters: [{ field: "title", is: "from", value: "a" }] })).toMatchObject({ error: expect.stringContaining("dates and numbers") });
    expect(await invokeAgentTool(list, ctx, { filters: [{ field: "nope", is: "empty" }] })).toMatchObject({ error: "invalid_args" });
  });
});

describe("get reads what is needed", () => {
  const long = doc(...Array.from({ length: 60 }, (_, i) => ({ type: "paragraph", content: [text(`Paragraph ${i} ${"x".repeat(150)}`)] })));

  it("Markdown by default (nested rich text too), the stored document with format json", async () => {
    const body = doc({ type: "heading", attrs: { level: 2 }, content: [text("Hi")] }, { type: "paragraph", content: [{ type: "text", marks: [{ type: "bold" }], text: "bold" }] });
    await seed("a", { title: "A", body, rows: [{ note: body }] });
    expect(await ok("content.blog_post.get", { id: "a" })).toMatchObject({
      id: "a",
      textBlocks: { body: 2 },
      data: { title: "A", body: "## Hi\n\n**bold**", rows: [{ note: "## Hi\n\n**bold**" }] },
    });
    const json = await ok("content.blog_post.get", { id: "a", format: "json" });
    expect(json).toEqual(await provider.get("blog.post", "a"));
    expect(await ok("core.content.get", { type: "blog.post", id: "a" })).toMatchObject({ data: { body: "## Hi\n\n**bold**" } });
  });

  it("only the fields asked for", async () => {
    await seed("a", { title: "A", summary: "S", body: long });
    expect((await ok<{ data: unknown }>("content.blog_post.get", { id: "a", fields: ["title", "summary"] })).data).toEqual({ title: "A", summary: "S" });
  });

  it("a long text part by part, with the positions edit_text uses", async () => {
    await seed("a", { title: "A", body: long });
    const seen: number[] = [];
    let from: number | null = 0;
    while (from !== null) {
      const part: { totalBlocks: number; blocks: { index: number; markdown: string }[]; next: number | null } = await ok("content.blog_post.get", { id: "a", blocks: { from } });
      expect(part.totalBlocks).toBe(60);
      expect(JSON.stringify(part).length).toBeLessThan(4_000);
      seen.push(...part.blocks.map((b) => b.index));
      from = part.next;
    }
    expect(seen).toEqual(Array.from({ length: 60 }, (_, i) => i));
    const edited = await ok<{ blocks: unknown }>("content.blog_post.edit_text", { id: "a", field: "body", edits: [{ op: "replace", index: 41, match: "Paragraph 41", blocks: ["### New\n\n- one\n- two"] }] });
    expect((edited.blocks as { type: string }[]).slice(41, 43).map((b) => b.type)).toEqual(["heading", "bulletList"]);
  });
});

describe("writing", () => {
  it("stores Markdown as rich text, completes a site path, and names a link it removed", async () => {
    const res = await ok<{ id: string; warnings: { kind: string; message: string }[]; adminUrl: string }>("content.blog_post.create", {
      data: { title: "New", body: "## Title\n\nSee [us](/other) and [bad](javascript:x).", rows: [{ note: "**n**" }] },
    });
    expect(res.adminUrl).toBe(`https://site.test/admin/ext/blog/edit?id=${res.id}`);
    expect(res.warnings).toEqual([expect.objectContaining({ kind: "link_removed", field: "body", message: expect.stringContaining("javascript:x") })]);
    const entry = await provider.get("blog.post", res.id);
    expect(entry!.data.body).toMatchObject({ content: [{ type: "heading" }, { content: [{}, { marks: [{ attrs: { href: "https://site.test/other" } }] }, {}] }] });
    expect(entry!.data.rows).toMatchObject([{ note: { content: [{ content: [{ marks: [{ type: "bold" }] }] }] } }]);
  });

  it("refuses a table and a picture from another site, saying what to do instead", async () => {
    const create = tools.get("content.blog_post.create")!;
    const table = await invokeAgentTool(create, ctx, { data: { title: "T", body: "| a | b |\n|---|---|\n| 1 | 2 |" } });
    expect(JSON.stringify(table)).toContain("Tables are not supported");
    const image = await invokeAgentTool(create, ctx, { data: { title: "T", body: "![x](https://cdn.example.com/a.jpg)" } });
    expect(JSON.stringify(image)).toContain("/api/files/<media key>");
  });

  it("warns about dead links, drafts, deleted relations and pictures without alt text", async () => {
    await seed("live", { title: "Live" }, { status: "published" });
    await seed("wip", { title: "Wip" });
    await seed("t1", { title: "Tag" }, { type: "blog.tag" });
    media.set("core/2026/10/plain.png", {});
    media.set("core/2026/10/named.png", { alt: "A cat" });
    const res = await ok<{ warnings: { kind: string; field: string; block?: number; message: string }[] }>("content.blog_post.create", {
      data: {
        title: "Checks",
        cover: "core/2026/10/plain.png",
        tags: ["t1", "gone"],
        body: [
          "[ok](https://site.test/blog/live)",
          "[dead](/blog/nowhere)",
          "[draft](/blog/wip)",
          "[unknown page](/some/page) [the list](/blog) [mail](mailto:x@site.test) [away](https://example.com/blog/nowhere)",
          "![](/api/files/core/2026/10/named.png)",
          "![](/api/files/core/2026/10/plain.png)",
          "![described](/api/files/core/2026/10/plain.png)",
          "![](/api/files/core/2026/10/deleted-file.png)",
        ].join("\n\n"),
      },
    });
    expect(res.warnings.map((w) => [w.kind, w.field, w.block])).toEqual([
      ["broken_link", "body", 1],
      ["unpublished_link", "body", 2],
      ["missing_alt", "body", 5],
      ["missing_alt", "cover", undefined],
      ["deleted_relation", "tags", undefined],
    ]);
  });

  it("never calls a link broken when something else may serve it", async () => {
    const args = { data: { title: "X", body: "[a](/blog/nowhere)" } };
    // 站台自己的頁面先接。
    runtime.enabled = [{ id: "site", layer: "site", publicRoutes: [{ match: () => ({}) }] }, ...runtime.enabled];
    runtime.all = [{ id: "site" }];
    expect(await ok("content.blog_post.create", args)).toMatchObject({ warnings: [] });
    // 沒有人接(可能是 Next 自己的頁面)。
    runtime.enabled = [];
    expect(await ok("content.blog_post.create", args)).toMatchObject({ warnings: [] });
  });
});

describe("core.content.update_many", () => {
  const many = () => tools.get("core.content.update_many")!;

  it("saves each entry on its own and reports the ones that failed by index", async () => {
    await seed("a", { title: "A", views: 1 });
    await seed("b", { title: "B" });
    const res = await ok<{ updated: number; failed: number; results: { index: number; ok: boolean; id: string; error?: string }[] }>("core.content.update_many", {
      type: "blog.post",
      items: [
        { id: "a", data: { summary: "sa", body: "**x**" } },
        { id: "ghost", data: { summary: "x" } },
        { id: "b", data: { sumary: "typo" } },
        { id: "a", data: { summary: "again" } },
        { id: "b", data: { title: "" } },
      ],
    });
    expect(res).toMatchObject({ updated: 1, failed: 4 });
    expect(res.results.map((r) => [r.index, r.id, r.ok])).toEqual([[0, "a", true], [1, "ghost", false], [2, "b", false], [3, "a", false], [4, "b", false]]);
    expect(res.results[1]!.error).toBe("not_found");
    expect(res.results[2]!.error).toContain("sumary");
    expect(await provider.get("blog.post", "a")).toMatchObject({ data: { title: "A", views: 1, summary: "sa", body: { type: "doc" } } });
    expect((await provider.get("blog.post", "b"))!.data).toEqual({ title: "B" });
  });

  it("checks before anyone is asked: names each problem, passes a good list, changes nothing", async () => {
    await seed("a", { title: "A" });
    expect(await many().check!(ctx, { type: "blog.post", items: [{ id: "a", data: { title: "" } }, { id: "ghost", status: "published" }] })).toMatch(/items\[0\] \(a\): .*required.*items\[1\] \(ghost\): not_found/);
    expect(await many().check!(ctx, { type: "blog.nope", items: [{ id: "a", status: "draft" }] })).toContain("unknown content type");
    expect(await many().check!(ctx, { type: "blog.post", items: [{ id: "a", data: { summary: "ok" } }] })).toBeNull();
    expect((await provider.get("blog.post", "a"))!.data).toEqual({ title: "A" });
  });

  it("never touches messages people sent in", async () => {
    await seed("m", { title: "hello" }, { type: "blog.message" });
    expect(await invokeAgentTool(many(), ctx, { type: "blog.message", items: [{ id: "m", data: { title: "x" } }] })).toMatchObject({ ok: false, error: expect.stringContaining("sent in") });
    expect((await provider.get("blog.message", "m"))!.data).toEqual({ title: "hello" });
  });

  it("takes 25 and no more; the preview shows every one of them", async () => {
    const items = Array.from({ length: 25 }, (_, i) => ({ id: `p${i}`, data: { summary: `new ${i}`, views: i + 1 } }));
    for (const { id } of items) await seed(id, { title: `Title ${id}`, summary: "old" });
    const preview = await many().preview!(ctx, { type: "blog.post", items });
    expect(agentPreviewSchema.safeParse(preview).success).toBe(true);
    const shown = JSON.stringify(preview);
    for (const { id, data } of items) {
      expect(shown).toContain(`"Title ${id}"`);
      expect(shown).toContain(data.summary);
    }
    expect(many().schema.safeParse({ type: "blog.post", items: [...items, { id: "one-more", status: "draft" }] }).success).toBe(false);
    expect(await ok("core.content.update_many", { type: "blog.post", items })).toMatchObject({ updated: 25, failed: 0 });
  });

  it("the preview of a few entries shows old and new", async () => {
    await seed("a", { title: "A", summary: "old", body: doc({ type: "paragraph", content: [text("one")] }, { type: "paragraph", content: [text("two")] }) });
    expect(await many().preview!(ctx, { type: "blog.post", items: [{ id: "a", data: { summary: "new", body: "one\n\n2" }, status: "published" }] })).toEqual({
      kind: "changes",
      lines: [
        { change: "removed", text: "Draft", label: "Status" },
        { change: "added", text: "Published", label: "Status" },
        { change: "removed", text: "old", label: "summary" },
        { change: "added", text: "new", label: "summary" },
        { change: "kept", text: "one", label: "body" },
        { change: "removed", text: "two", label: "body" },
        { change: "added", text: "2", label: "body" },
      ],
    });
  });
});

describe("risk comes from the entry as it is now", () => {
  const riskOf = (name: string, args: unknown) => {
    const { risk } = tools.get(name)!;
    return typeof risk === "function" ? risk(ctx, args) : Promise.resolve(risk);
  };

  it("draft, live and sensitive", async () => {
    await seed("draft", { title: "D" });
    await seed("live", { title: "L" }, { status: "published" });
    await seed("scheduled", { title: "S" }, { publishAt: Date.now() + 1e6 });
    const data = { summary: "x" };
    expect(await riskOf("content.blog_post.create", { data: { title: "x" } })).toBe("draft");
    expect(await riskOf("content.blog_post.create", { data: { title: "x" }, status: "published" })).toBe("live");
    expect(await riskOf("content.blog_post.update", { id: "draft", data })).toBe("draft");
    expect(await riskOf("content.blog_post.update", { id: "draft", data, status: "published" })).toBe("live");
    expect(await riskOf("content.blog_post.update", { id: "live", data })).toBe("live");
    // 時間到會自己上線,不會再問人。
    expect(await riskOf("content.blog_post.update", { id: "scheduled", data })).toBe("live");
    const edits = [{ op: "insert", blocks: ["x"] }];
    expect(await riskOf("content.blog_post.edit_text", { id: "draft", field: "body", edits })).toBe("draft");
    expect(await riskOf("content.blog_post.edit_text", { id: "live", field: "body", edits })).toBe("live");
    expect(await riskOf("content.blog_post.delete", { id: "draft" })).toBe("sensitive");
    expect(await riskOf("core.content.update_many", { type: "blog.post", items: [{ id: "draft", data }] })).toBe("draft");
    expect(await riskOf("core.content.update_many", { type: "blog.post", items: [{ id: "draft", data }, { id: "live", data }] })).toBe("live");
    expect(await riskOf("content.blog_post.update", { nonsense: true })).toBe("sensitive");
  });

  it("every write tool here declares one", () => {
    for (const tool of tools.values()) if (tool.kind === "write") expect(tool.risk, tool.name).toBeDefined();
  });
});

describe("core.site.worklist", () => {
  interface Work { items: { type: string; id: string; kind: string; field?: string; detail: string }[]; checked: number; nextCursor: string | null }
  const work = (args: Record<string, unknown> = {}) => ok<Work>("core.site.worklist", args);
  const recent = Date.now() - 1000;

  it("lists what the saved content is missing, and never the messages people sent in", async () => {
    await seed("bad", { title: "Bad", summary: "s", cover: "core/2026/10/plain.png", tags: ["gone"], body: doc({ type: "paragraph", content: [{ ...text("x"), marks: [{ type: "link", attrs: { href: "https://site.test/blog/nowhere" } }] }] }) }, { at: recent, status: "published" });
    await seed("bare", { title: "Bare" }, { at: recent + 1 });
    await seed("old", { title: "Old", summary: "s", cover: "core/2026/10/named.png" }, { at: 1000 });
    await seed("m", { title: "private words", body: "[x](https://site.test/blog/nowhere)" }, { type: "blog.message", at: 1000 });
    media.set("core/2026/10/plain.png", {});
    media.set("core/2026/10/named.png", { alt: "ok" });
    const res = await work();
    expect(res.items.map((i) => [i.id, i.kind, i.field])).toEqual([
      ["old", "stale_draft", undefined],
      ["bad", "broken_link", "body"],
      ["bad", "missing_alt", "cover"],
      ["bad", "deleted_relation", "tags"],
      ["bare", "empty_field", "summary"],
      ["bare", "empty_field", "cover"],
    ]);
    expect(res.nextCursor).toBeNull();
    expect(JSON.stringify(res)).not.toContain("private words");
    expect((await work({ kinds: ["broken_link"], status: "draft" })).items).toEqual([]);
    expect(await invokeAgentTool(tools.get("core.site.worklist")!, ctx, { type: "blog.message" })).toMatchObject({ ok: false, error: expect.stringContaining("messages") });
  });

  it("walks a big site a bounded piece at a time and reaches everything once", async () => {
    for (let i = 0; i < 95; i++) await seed(`p${i}`, { title: `P${i}`, summary: i % 10 ? "s" : "", cover: `core/2026/10/c${i}.png` }, { at: recent - (i % 7) });
    for (let i = 0; i < 95; i++) media.set(`core/2026/10/c${i}.png`, i % 9 ? { alt: "ok" } : {});
    await seed("t", { title: "tag" }, { type: "blog.tag", at: recent });
    const seen: string[] = [];
    let cursor: string | null = null;
    let calls = 0;
    do {
      headCalls = 0;
      const res: Work = await work({ limit: 4, ...(cursor ? { cursor } : {}) });
      expect(headCalls).toBeLessThanOrEqual(25);
      seen.push(...res.items.map((i) => `${i.id} ${i.kind}`));
      cursor = res.nextCursor;
    } while (cursor && ++calls < 60);
    expect(cursor).toBeNull();
    const expected = Array.from({ length: 95 }, (_, i) => [...(i % 10 ? [] : [`p${i} empty_field`]), ...(i % 9 ? [] : [`p${i} missing_alt`])]).flat();
    expect([...seen].sort()).toEqual(expected.sort());
  });
});

describe("core.translation", () => {
  it("what a card rests on includes the original: pictures and dates are copied from it", async () => {
    await seed("src", { title: "原文" }, { locale: "zh-Hant" });
    const { subject } = tools.get("core.translation.save")!;
    const versions = async () => (await subject!(ctx, { type: "blog.post", id: "src", to: "en", data: { title: "Original" } })).versions;
    const before = await versions();
    await d1().prepare("UPDATE contents SET updated_at = updated_at + 5 WHERE id = 'src'").run();
    expect(await versions()).not.toEqual(before);
  });

  type Saved = { id: string; slug: string; status: string; created: boolean; upToDate: boolean; remaining?: { fields: string[]; blocks: Record<string, number[]> }; alsoUpdated?: string[] };
  type Started = { translation: { id: string } | null; upToDate: boolean; more: boolean; fields: { field: string; source: unknown; current?: unknown }[]; blocks: Record<string, { index: number; source: string; current?: string }[]>; replaceWhole?: string[] };
  type Pairs = { items: { id: string; changed?: string[] }[]; nextCursor: string | null };
  const to = "zh-Hant";
  const para = (t: string) => ({ type: "paragraph", content: [text(t)] });
  const ref = { type: "blog.post", id: "a", to };
  const start = () => ok<Started>("core.translation.start", ref);
  const save = (args: Record<string, unknown>) => ok<Saved>("core.translation.save", { ...ref, ...args });
  const outdated = async () => (await ok<Pairs>("core.translation.list", { to, state: "outdated" })).items;
  const bodyOf = async (id: string) => ((await provider.get("blog.post", id))!.data.body as { content: unknown[] }).content;
  const edit = (data: Record<string, unknown>) => new Promise((r) => setTimeout(r, 2)).then(() => provider.update("blog.post", "a", data));

  beforeEach(async () => {
    await seed("t-en", { title: "Tag" }, { type: "blog.tag", group: "tg" });
    await seed("t-zh", { title: "標籤" }, { type: "blog.tag", group: "tg", locale: to });
    await seed("a", { title: "Hello", summary: "Short", views: 3, tags: ["t-en"], body: doc(para("One"), { type: "horizontalRule" }, para("Two")) }, { status: "published" });
    await ok("content.blog_post.get", { id: "a" });
    await provider.ensureType({ type: "blog.post", ...(await postType()) });
  });
  const postType = async () => {
    const { toTypeDef } = await import("../src/ext/dx/runtime");
    const { findAgentType } = await import("../src/ext/dx/agent-types");
    return toTypeDef("blog", (await findAgentType("blog.post"))!.ct);
  };

  it("creates a linked draft, copies what isn't text, and says what is left", async () => {
    expect((await ok<Pairs>("core.translation.list", { to, state: "missing" })).items.map((i) => i.id)).toEqual(["a"]);
    const first = await start();
    expect(first).toMatchObject({ translation: null, upToDate: false, more: false, blocks: { body: [{ index: 0, source: "One" }, { index: 2, source: "Two" }] } });
    expect(first.fields.map((f) => f.field)).toEqual(["title", "summary"]);

    const saved = await save({ data: { title: "你好" }, blocks: { body: [{ index: 0, markdown: "一" }] } });
    expect(saved).toMatchObject({ created: true, status: "draft", slug: "你好", upToDate: false, remaining: { fields: ["summary"], blocks: { body: [2] } } });
    const entry = (await provider.get("blog.post", saved.id))!;
    expect(entry).toMatchObject({ locale: to, translationGroup: "a", status: "draft", data: { title: "你好", summary: "Short", views: 3, tags: ["t-zh"] } });
    expect(await bodyOf(saved.id)).toEqual([para("一"), { type: "horizontalRule" }, para("Two")]);
    expect((await ok<Pairs>("core.translation.list", { to, state: "missing" })).items).toEqual([]);
    expect(await outdated()).toMatchObject([{ id: "a", changed: ["summary", "body"] }]);

    expect(await start()).toMatchObject({ fields: [{ field: "summary", source: "Short" }], blocks: { body: [{ index: 2, source: "Two" }] } });
    expect(await save({ data: { summary: "短" }, blocks: { body: [{ index: 2, markdown: "二" }] } })).toMatchObject({ created: false, upToDate: true, id: saved.id });
    expect(await bodyOf(saved.id)).toEqual([para("一"), { type: "horizontalRule" }, para("二")]);
    expect(await outdated()).toEqual([]);
    expect(await start()).toMatchObject({ upToDate: true, fields: [], blocks: {} });
    // 原文沒有被碰過。
    expect((await provider.get("blog.post", "a"))).toMatchObject({ status: "published", data: { title: "Hello", tags: ["t-en"] } });
  });

  it("asks only for the paragraphs whose original changed, and keeps the rest", async () => {
    const { id } = await save({ data: { title: "你好", summary: "短" }, blocks: { body: [{ index: 0, markdown: "一" }, { index: 2, markdown: "二" }] } });
    // 沒改字的儲存不算過期。
    await edit({ title: "Hello" });
    expect(await outdated()).toEqual([]);
    await edit({ views: 9, body: doc(para("Zero"), para("One"), { type: "horizontalRule" }, para("Two!")) });
    expect(await outdated()).toMatchObject([{ id: "a", changed: ["body"] }]);
    expect((await start()).blocks).toEqual({ body: [{ index: 0, source: "Zero" }, { index: 3, source: "Two!", current: "二" }] });
    const saved = await save({ blocks: { body: [{ index: 0, markdown: "零" }, { index: 3, markdown: "二!" }] } });
    expect(saved).toMatchObject({ upToDate: true, alsoUpdated: ["views"] });
    expect(await bodyOf(id)).toEqual([para("零"), para("一"), { type: "horizontalRule" }, para("二!")]);
    expect((await provider.get("blog.post", id))!.data.views).toBe(9);
  });

  it("never overwrites paragraphs a person rearranged", async () => {
    const { id } = await save({ data: { title: "你好", summary: "短", body: "一\n\n---\n\n二" } });
    await provider.update("blog.post", id, { body: doc(para("一與二")) });
    expect(await outdated()).toEqual([]);
    await edit({ body: doc(para("One"), { type: "horizontalRule" }, para("Two!")) });
    expect(await start()).toMatchObject({ replaceWhole: ["body"], blocks: { body: [{ index: 2, source: "Two!" }] } });
    const res = await invokeAgentTool(tools.get("core.translation.save")!, ctx, { ...ref, blocks: { body: [{ index: 2, markdown: "二!" }] } });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining("all 3 blocks") });
    // 只存別的欄位時內文不動,而且仍然列為過期。
    await save({ data: { summary: "更短" } });
    expect(await bodyOf(id)).toEqual([para("一與二")]);
    expect(await outdated()).toMatchObject([{ changed: ["body"] }]);
    await save({ data: { body: "一\n\n---\n\n二!" } });
    expect(await outdated()).toEqual([]);
  });

  it("does not touch a published translation; markOnly records that it was brought up to date", async () => {
    const { id } = await save({ data: { title: "你好", summary: "短", body: "一\n\n---\n\n二" } });
    await provider.update("blog.post", id, { status: "published" });
    await edit({ summary: "Shorter" });
    const tool = tools.get("core.translation.save")!;
    expect(await tool.check!(ctx, { ...ref, data: { summary: "更短" } })).toContain("markOnly");
    expect(await invokeAgentTool(tool, ctx, { ...ref, data: { summary: "更短" } })).toMatchObject({ ok: false });
    expect((await provider.get("blog.post", id))!.data.summary).toBe("短");
    await save({ markOnly: true });
    expect(await outdated()).toEqual([]);
    expect((await provider.get("blog.post", id))!.data.summary).toBe("短");
  });

  it("keeps the slug apart from the original's, and knows a scheduled draft goes live", async () => {
    const saved = await save({ data: { title: "A" } });
    expect(saved.slug).toBe("a-zh");
    const { risk, check } = tools.get("core.translation.save")!;
    const args = { ...ref, data: { title: "嗨" } };
    const riskOf = risk as (c: AgentToolCtx, a: unknown) => Promise<string>;
    expect(await riskOf(ctx, args)).toBe("draft");
    await provider.update("blog.post", saved.id, { publishAt: Date.now() + 1e6 });
    expect(await riskOf(ctx, args)).toBe("live");
    expect(await check!(ctx, { ...ref, id: saved.id, to: "en", data: { title: "x" } })).toContain("itself the translation");
    expect(await check!(ctx, { ...ref, to: "en", data: { title: "x" } })).toContain("already in en");
    expect(await check!(ctx, { ...ref, blocks: { body: [{ index: 0, markdown: "a\n\nb" }] } })).toContain("exactly one block");
    expect(await check!(ctx, { ...ref, type: "blog.message", data: { title: "x" } })).toContain("sent in");
    expect(await check!(ctx, args)).toBeNull();
  });

  it("the worklist shows an outdated translation, and a missing one only when asked", async () => {
    const kinds = async (args = {}) => (await ok<{ items: { id: string; kind: string }[] }>("core.site.worklist", args)).items.filter((i) => i.kind.includes("translation"));
    expect(await kinds()).toEqual([]);
    expect(await kinds({ kinds: ["missing_translation"] })).toMatchObject([{ id: "a", kind: "missing_translation" }]);
    await save({ data: { title: "你好" } });
    expect(await kinds()).toMatchObject([{ id: "a", kind: "outdated_translation" }]);
  });

  it("hands out a long text in pieces that add up", async () => {
    await provider.update("blog.post", "a", { body: doc(...Array.from({ length: 50 }, (_, i) => para(`Paragraph ${i} ${"x".repeat(200)}`))) });
    let calls = 0;
    for (let more = true; more && calls < 20; calls++) {
      const part = await start();
      expect(JSON.stringify(part).length).toBeLessThan(4_000);
      more = part.more;
      await save({
        ...(part.fields.length > 0 ? { data: Object.fromEntries(part.fields.map((f) => [f.field, `譯 ${f.field}`])) } : {}),
        ...(part.blocks.body ? { blocks: { body: part.blocks.body.map((b) => ({ index: b.index, markdown: `譯 ${b.index}` })) } } : {}),
      });
    }
    expect(calls).toBeGreaterThan(2);
    const { translation, upToDate } = await start();
    expect(upToDate).toBe(true);
    expect(await bodyOf(translation!.id)).toEqual(Array.from({ length: 50 }, (_, i) => para(`譯 ${i}`)));
  });
});
