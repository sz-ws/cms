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
  ]) await d1().exec(ddl);
});

let tools: Map<string, AgentTool>;

beforeEach(async () => {
  for (const table of ["contents", "content_fts", "settings", "declarative_extensions", "content_revisions"]) await d1().exec(`DELETE FROM ${table};`);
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
        { change: "kept", text: "A", heading: true },
        { change: "removed", text: "summary: old" },
        { change: "added", text: "summary: new" },
        { change: "kept", text: "body", heading: true },
        { change: "kept", text: "one" },
        { change: "removed", text: "two" },
        { change: "added", text: "2" },
        { change: "removed", text: "status: draft" },
        { change: "added", text: "status: published" },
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
