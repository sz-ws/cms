import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createDeleteTables } from "./content-tables";

// 編輯每天用的三件事:複製成草稿、「已排程」是自己的一種狀態(列表篩得到、時間照站台時區)、
// 發佈前的檢查。都經真的 CRUD 路由與真的 provider 跑在 D1 上。
const media = new Map<string, { alt?: string }>();
vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => ({
    head: async (key: string) => {
      const file = media.get(key);
      return file ? { size: 1, httpMetadata: { contentType: "image/png" }, customMetadata: file.alt ? { alt: file.alt } : {} } : null;
    },
  }),
}));
const runtime = vi.hoisted(() => ({ enabled: [] as unknown[], all: [] as unknown[] }));
vi.mock("@/ext/loader", async () => {
  const { HookBus } = await import("../src/ext/hooks");
  return { getExtRuntime: async () => ({ ...runtime, hooks: new HookBus(), byId: () => undefined, unavailableById: new Map() }) };
});

import { DateTimeProvider } from "../src/components/DateTimeProvider";
import { CoreContentProvider, getPublishTimes } from "../src/ext/dx/content-provider";
import { buildCrudRoutes } from "../src/ext/dx/crud";
import { parseManifest, type DeclarativeContentType } from "../src/ext/dx/manifest";
import { compilePattern, matchSegments } from "../src/ext/dx/route-matcher";
import { applyBulkAction } from "../src/ext/dx/views/collection/optimistic";
import { parseState, toFilter } from "../src/ext/dx/views/collection/params";
import { StatusBadge } from "../src/ext/dx/views/StatusBadge";
import { HookBus } from "../src/ext/hooks";
import type { ApiCtx } from "../src/ext/types";
import { getMessages } from "../src/lib/i18n/index";
import { I18nProvider } from "../src/lib/i18n/I18nProvider";
import { invalidateSettingsCache } from "../src/lib/settings";

const d1 = () => (env as { DB: D1Database }).DB;
const TYPE = "blog.post";
const MANIFEST = {
  kind: "declarative",
  id: "blog",
  name: "Blog",
  version: "1.0.0",
  coreApi: ">=1.9.0",
  contentTypes: [
    {
      name: "post",
      slugField: "title",
      fields: [
        { key: "title", type: "text", required: true },
        { key: "slug", type: "slug" },
        { key: "excerpt", type: "text" },
        { key: "summary", type: "text" },
        { key: "cover", type: "media" },
        { key: "body", type: "richtext" },
      ],
    },
  ],
  publicRoutes: [{ pattern: "/blog/:slug", view: "detail", contentType: "post" }],
};
let ct: DeclarativeContentType;
const provider = new CoreContentProvider(new HookBus());

beforeAll(async () => {
  for (const sql of [
    "CREATE TABLE IF NOT EXISTS contents (id TEXT PRIMARY KEY, type TEXT NOT NULL, locale TEXT NOT NULL DEFAULT 'en', translation_group TEXT NOT NULL DEFAULT '', slug TEXT, status TEXT NOT NULL DEFAULT 'draft', publish_at INTEGER, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    "CREATE UNIQUE INDEX IF NOT EXISTS contents_group_locale ON contents (translation_group, locale)",
    "CREATE UNIQUE INDEX IF NOT EXISTS contents_slug ON contents (type, locale, slug) WHERE slug IS NOT NULL",
    "CREATE VIRTUAL TABLE IF NOT EXISTS content_fts USING fts5(content_id UNINDEXED, type_key UNINDEXED, locale UNINDEXED, title, body)",
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS declarative_extensions (id TEXT PRIMARY KEY, version TEXT NOT NULL, manifest TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, scripts_approval TEXT)",
  ]) await d1().prepare(sql).run();
});
beforeAll(createDeleteTables);

beforeEach(async () => {
  for (const table of ["contents", "content_revisions", "content_fts", "settings", "declarative_extensions"]) await d1().prepare(`DELETE FROM ${table}`).run();
  await d1().prepare("INSERT INTO settings (key, value, updated_at) VALUES ('core.siteUrl', '\"https://site.test\"', 0)").run();
  await d1().prepare("INSERT INTO declarative_extensions (id, version, manifest) VALUES ('blog', '1.0.0', ?)").bind(JSON.stringify(MANIFEST)).run();
  invalidateSettingsCache();
  media.clear();
  const pattern = compilePattern("/blog/:slug");
  runtime.enabled = [{ id: "blog", publicRoutes: [{ match: (segments: string[]) => matchSegments(pattern, segments) }] }];
  const parsed = parseManifest(MANIFEST);
  if (!parsed.ok) throw new Error(parsed.error);
  ct = parsed.manifest.contentTypes![0];
  await provider.ensureType({ type: TYPE, slugField: "title", fields: ct.fields } as never);
});

async function call(method: string, path: string, opts: { id?: string; query?: string; body?: unknown; submission?: boolean } = {}) {
  const route = buildCrudRoutes("blog", ct, opts.submission).find((r) => r.method === method && r.path === path);
  if (!route) return null;
  const ctx = { user: { id: "u1" }, services: { providers: { get: () => provider } } } as unknown as ApiCtx;
  const init = opts.body === undefined ? { method } : { method, body: JSON.stringify(opts.body) };
  return route.handler(new Request(`https://cms.test/x${opts.query ?? ""}`, init), opts.id ? { id: opts.id } : {}, ctx);
}

describe("duplicating an entry", () => {
  const duplicate = async (id: string) => {
    const res = (await call("POST", "post/:id/duplicate", { id }))!;
    return { status: res.status, entry: ((await res.json()) as { entry: Awaited<ReturnType<typeof provider.create>> }).entry };
  };

  it("makes a new draft with its own address, no schedule and no tie to the translation", async () => {
    const source = await provider.create(TYPE, { title: "Hello", slug: "my-hello", excerpt: "x", extra: { a: 1 }, status: "published" });
    const { status, entry } = await duplicate(source.id);
    expect(status).toBe(201);
    expect(entry).toMatchObject({ status: "draft", slug: "hello-copy", locale: source.locale, translationGroup: entry.id });
    expect(entry.data).toEqual({ title: "Hello (copy)", excerpt: "x", extra: { a: 1 } });
    expect(await provider.get(TYPE, source.id)).toEqual(source);
    // 再複製一次也不撞網址。
    expect((await duplicate(source.id)).entry.slug).toBe("hello-copy-2");
  });

  it("drops the schedule", async () => {
    const source = await provider.create(TYPE, { title: "Later", publishAt: Date.now() + 1e6 });
    expect(await getPublishTimes([source.id, (await duplicate(source.id)).entry.id])).toEqual(new Map([[source.id, expect.any(Number)]]));
  });

  it("404 for an entry that is gone; messages people sent in cannot be duplicated", async () => {
    expect((await call("POST", "post/:id/duplicate", { id: "nope" }))?.status).toBe(404);
    expect(await call("POST", "post/:id/duplicate", { id: "x", submission: true })).toBeNull();
  });
});

describe("scheduled is a state of its own", () => {
  const list = async (status: string) => {
    const res = (await call("GET", "post", { query: `?status=${status}&sort=title&dir=asc` }))!;
    return ((await res.json()) as { items: { data: { title: string } }[] }).items.map((i) => i.data.title);
  };
  const onPage = async (status: string) => {
    const state = parseState({ status }, { selectFields: [], sortableKeys: new Set() });
    const { items } = await provider.query(TYPE, { filter: toFilter(state), sort: { field: "title", dir: "asc" } });
    return items.map((i) => i.data.title);
  };

  it("the list page can filter by any mix of the three", async () => {
    await provider.create(TYPE, { title: "a-draft" });
    await provider.create(TYPE, { title: "b-later", publishAt: Date.now() + 1e6 });
    await provider.create(TYPE, { title: "c-live", status: "published" });
    expect(await onPage("scheduled")).toEqual(["b-later"]);
    expect(await onPage("draft")).toEqual(["a-draft"]);
    expect(await onPage("published,scheduled")).toEqual(["b-later", "c-live"]);
    expect(await onPage("draft,scheduled,published")).toHaveLength(3);
    // API 的 draft 一直包含已排程的,照舊。
    expect(await list("draft")).toEqual(["a-draft", "b-later"]);
    expect(await list("scheduled")).toEqual(["b-later"]);
    expect(await list("unscheduled")).toEqual(["a-draft"]);
    expect(await list("published,scheduled")).toEqual(["b-later", "c-live"]);
  });

  it("the badge shows the time in the site's time zone", () => {
    const badge = (publishAt: number | null, status = "draft") =>
      renderToStaticMarkup(
        createElement(I18nProvider, {
          locale: "en",
          messages: getMessages("en"),
          children: createElement(DateTimeProvider, { timeZone: "Asia/Taipei", children: createElement(StatusBadge, { status, publishAt }) }),
        } as never),
      ).replace(/<[^>]+>/g, "");
    const at = Date.UTC(2026, 11, 24, 1, 5); // 台北 09:05
    expect(badge(at)).toMatch(/^scheduled · .*0?9:05/);
    expect(badge(null)).toBe("draft");
    expect(badge(at, "published")).toBe("published");
  });

  it("publishing from the list clears the time at once", () => {
    const rows = [{ id: "a", status: "draft", publishAt: 5 }];
    expect(applyBulkAction(rows, { kind: "status", ids: ["a"], status: "published" })).toEqual([{ id: "a", status: "published", publishAt: null, pending: true }]);
  });
});

describe("the check before publishing", () => {
  const link = (href: string) => ({ type: "text", text: "here", marks: [{ type: "link", attrs: { href } }] });
  const body = (...content: unknown[]) => ({ type: "doc", content: [{ type: "paragraph", content }] });
  const check = async (data: unknown) => {
    const res = (await call("POST", "post/check", { body: data }))!;
    expect(res.status).toBe(200);
    return ((await res.json()) as { findings: unknown[] }).findings;
  };

  it("lists what is missing, for content that is not saved yet, and writes nothing", async () => {
    await provider.create(TYPE, { title: "Draft target" });
    media.set("core/2026/10/a.png", {});
    media.set("core/2026/10/b.png", { alt: "described" });
    const findings = await check({
      title: " ",
      cover: "core/2026/10/a.png",
      body: body(link("https://site.test/blog/nowhere"), link("https://site.test/blog/draft-target"), link("/blog/x"), link("https://elsewhere.test/")),
      status: "published",
    });
    expect(findings).toEqual([
      { kind: "missing_title", field: "title" },
      { kind: "missing_description", field: "excerpt" },
      { kind: "broken_link", field: "body", subject: "https://site.test/blog/nowhere" },
      { kind: "unpublished_link", field: "body", subject: "https://site.test/blog/draft-target" },
      { kind: "hidden_link", field: "body", subject: "/blog/x" },
      { kind: "missing_alt", field: "cover", subject: "core/2026/10/a.png" },
    ]);
    expect((await d1().prepare("SELECT COUNT(*) AS n FROM contents").first<{ n: number }>())?.n).toBe(1);
  });

  it("says nothing when nothing is missing; one of several descriptions is enough", async () => {
    media.set("core/2026/10/b.png", { alt: "described" });
    expect(await check({ title: "T", summary: "S", cover: "core/2026/10/b.png", body: body({ type: "text", text: "hi" }) })).toEqual([]);
  });

  it("never blocks: the same content still publishes", async () => {
    const res = await call("POST", "post", { body: { title: "Bare", body: body(link("https://site.test/blog/nowhere")), status: "published" } });
    expect(res?.status).toBe(201);
  });
});
