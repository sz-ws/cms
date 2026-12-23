import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";

// 垃圾桶(migrations/0031、src/lib/content-trash.ts)。資料庫跑的是全部正式的 migration,唯一索引與
// 外鍵都是真的。第一段是重點:每一條讀得到內容的路,刪除之前都看得到那一筆(對照組),之後都看不到。

vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => undefined,
}));

const runtime = vi.hoisted(() => ({ hooks: null as unknown, ext: null as unknown }));
vi.mock("@/ext/loader", async () => {
  const { HookBus } = await import("../src/ext/hooks");
  const { SlotRegistry } = await import("../src/ext/slots");
  const hooks = new HookBus();
  runtime.hooks = hooks;
  return {
    getExtRuntime: async () => ({
      hooks,
      slots: new SlotRegistry([]),
      enabled: [runtime.ext],
      all: [runtime.ext],
      byId: (id: string) => (id === "blog" ? runtime.ext : undefined),
      unavailableById: new Map(),
    }),
  };
});
// 分享圖只看有沒有找到內容,不真的畫。
vi.mock("workers-og", () => ({
  ImageResponse: class extends Response {
    constructor() {
      super("image");
    }
  },
  loadGoogleFont: async () => new ArrayBuffer(0),
}));
const currentUser = vi.hoisted(() => ({ id: "u1" as string | null }));
vi.mock("@/lib/auth", async (importActual) => ({
  ...(await importActual<object>()),
  getSessionUser: async () => (currentUser.id ? { id: currentUser.id } : null),
}));

import { GET as contentApi } from "../src/app/api/content/[extId]/[type]/[[...rest]]/route";
import { GET as ogImage } from "../src/app/api/og/[extId]/[type]/[slug]/route";
import { GET as feedXml } from "../src/app/feed.xml/route";
import { GET as sitemapChild } from "../src/app/sitemap/[page]/route";
import { queryDashboardContentSnapshot } from "../src/components/admin/dashboard/snapshot";
import { invokeAgentTool, type AgentTool, type AgentToolCtx } from "../src/ext/agent-tools";
import { coreAgentTools } from "../src/ext/agent-tools-core";
import { listDeclarativeAgentTools } from "../src/ext/dx/agent-tools";
import { siteAgentTools } from "../src/ext/dx/agent-tools-site";
import { CoreContentProvider } from "../src/ext/dx/content-provider";
import { buildCrudRoutes } from "../src/ext/dx/crud";
import { resolveDashboardCards } from "../src/ext/dx/dashboard-cards";
import { parseManifest, type DeclarativeContentType } from "../src/ext/dx/manifest";
import { resolveRelations } from "../src/ext/dx/relation-resolve";
import { getContentProvider, toTypeDef } from "../src/ext/dx/runtime";
import { __clearSeoCache } from "../src/ext/dx/seo-cache";
import type { HookBus } from "../src/ext/hooks";
import type { ApiCtx, Extension } from "../src/ext/types";
import { createApiToken } from "../src/lib/api-token";
import { exportRecords } from "../src/lib/content-export";
import { columnsTrashWouldLose, countTrash, listTrash, purgeExtensionTrash, purgeTrash } from "../src/lib/content-trash";
import { currentAddress } from "../src/lib/forwarding-address";
import { runDueJobs } from "../src/lib/jobs";
import { listRevisions } from "../src/lib/revisions";
import { reindexAll, searchContent } from "../src/lib/search";
import { invalidateSettingsCache } from "../src/lib/settings";
import { TRASH_KEEP_DAYS } from "../src/lib/trash-window";

const d1 = () => (env as { DB: D1Database }).DB;
const MIGRATIONS = import.meta.glob("../migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const DAY = 86_400_000;

const MANIFEST = {
  kind: "declarative",
  id: "blog",
  name: "Blog",
  version: "1.0.0",
  coreApi: ">=1.9.0",
  contentTypes: [
    {
      name: "post",
      label: "Post",
      slugField: "title",
      fields: [
        { key: "title", type: "text", required: true },
        { key: "summary", type: "text" },
        { key: "body", type: "richtext" },
        { key: "tags", type: "relations", to: "blog.tag" },
      ],
    },
    { name: "tag", label: "Tag", slugField: "title", fields: [{ key: "title", type: "text", required: true }] },
    { name: "message", label: "Message", fields: [{ key: "title", type: "text" }] },
  ],
  publicRoutes: [
    { pattern: "/blog", view: "list", contentType: "post" },
    { pattern: "/blog/:slug", view: "detail", contentType: "post" },
  ],
  dashboardCards: [{ kind: "recent", title: "Recent", contentType: "post" }],
  og: { image: { template: "blog" } },
};

let types: DeclarativeContentType[];
let provider: CoreContentProvider;
let tools: Map<string, AgentTool>;
let token: string;

beforeAll(async () => {
  for (const file of Object.keys(MIGRATIONS).sort()) {
    const statements = MIGRATIONS[file].replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean);
    for (const sql of statements) await d1().prepare(sql).run();
  }
  await d1().prepare("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u1', 'a@test', 'Mei', '', 'admin', 0)").run();
  token = (await createApiToken("test")).raw;
});

beforeEach(async () => {
  for (const table of ["content_translations", "content_submissions", "content_revisions", "contents", "content_trash_revisions", "content_trash", "content_fts", "settings", "declarative_extensions", "heartbeats"]) {
    await d1().prepare(`DELETE FROM ${table}`).run();
  }
  invalidateSettingsCache();
  __clearSeoCache();
  currentUser.id = "u1";
  await d1()
    .prepare("INSERT INTO declarative_extensions (id, manifest, version, enabled, installed_at, updated_at) VALUES ('blog', ?, '1.0.0', 1, 0, 0)")
    .bind(JSON.stringify(MANIFEST))
    .run();
  const parsed = parseManifest(MANIFEST);
  if (!parsed.ok) throw new Error(`bad fixture: ${parsed.error}`);
  types = parsed.manifest.contentTypes ?? [];
  runtime.ext = { ...parsed.manifest, publicRoutes: [] } as unknown as Extension;
  provider = (await getContentProvider()) as CoreContentProvider;
  for (const type of types) await provider.ensureType(toTypeDef("blog", type));
  tools = new Map([...(await listDeclarativeAgentTools()), ...coreAgentTools(), ...siteAgentTools()].map((t) => [t.name, t]));
});

const POST = "blog.post";
const WORD = "Zebrafish";
const typeDef = (name: string) => types.find((t) => t.name === name)!;
const apiCtx = () => ({ user: { id: "u1" }, services: { providers: { get: () => provider } } }) as unknown as ApiCtx;
const toolCtx = () => ({ ...apiCtx(), user: { id: "u1", email: "a@test", name: "Mei", role: "admin", avatarKey: null } }) as unknown as AgentToolCtx;

async function tool(name: string, args: unknown): Promise<unknown> {
  const res = await invokeAgentTool(tools.get(name)!, toolCtx(), args);
  if (!res.ok) throw new Error(`${name}: ${res.error} ${res.issues?.join("; ") ?? ""}`);
  return res.result;
}

async function crud(method: string, path: string, params: Record<string, string> = {}, opts: { type?: string; url?: string; inbox?: boolean } = {}): Promise<Response> {
  const type = opts.type ?? "post";
  const route = buildCrudRoutes("blog", typeDef(type), opts.inbox).find((r) => r.method === method && r.path === path)!;
  return route.handler(new Request(`https://cms.test/${opts.url ?? ""}`, { method }), params, apiCtx());
}

const text = async (res: Response | Promise<Response>): Promise<string> => {
  const r = await res;
  return r.status === 404 ? "" : r.text();
};

const post = (extra: Record<string, unknown> = {}) =>
  provider.create(POST, {
    title: WORD,
    body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `All about ${WORD}` }, { type: "text", text: "more", marks: [{ type: "link", attrs: { href: "/blog/nowhere" } }] }] }] },
    status: "published",
    ...extra,
  });

/** 讀得到內容的每一條路。回傳的東西裡有沒有 WORD(或那一筆的 slug)就是看不看得到。 */
const READERS: Record<string, (id: string, slug: string) => Promise<unknown>> = {
  "public page (by slug)": (_id, slug) => provider.getBySlug(POST, slug),
  "public list": () => provider.query(POST, { filter: { status: "published" } }),
  "plugin: ContentProvider.get": async (id) => (await getContentProvider()).get(POST, id),
  "plugin: ContentProvider.query": async () => (await getContentProvider()).query(POST, { filter: { title: { contains: WORD } } }),
  "admin list": async () => text(crud("GET", "post")),
  "admin entry": async (id) => text(crud("GET", "post/:id", { id })),
  "admin entry history": async (id) => text(crud("GET", "post/:id/revisions", { id })).then((t) => (t ? WORD : "")),
  "relation picker: search": async () => text(crud("GET", "post/options", {}, { url: `?q=${WORD}` })),
  "relation picker: chosen": async (id) => text(crud("GET", "post/options", {}, { url: `?ids=${id}` })),
  "relations on a public page": (id) => resolveRelations(POST, [id]),
  "relations in a draft preview": (id) => resolveRelations(POST, [id], { includeDrafts: true }),
  search: () => searchContent(WORD, 20),
  "search after a rebuild": async () => (await reindexAll(), searchContent(WORD, 20)),
  sitemap: async () => {
    __clearSeoCache();
    return text(sitemapChild(new Request("https://cms.test"), { params: Promise.resolve({ page: "0.xml" }) }));
  },
  feed: async () => (__clearSeoCache(), text(feedXml())),
  "Content API list": () => text(api()),
  "Content API entry": (_id, slug) => text(api(slug)),
  "share image": async (_id, slug) => {
    const res = await ogImage(new Request("https://cms.test"), { params: Promise.resolve({ extId: "blog", type: "post", slug }) });
    return res.status === 200 ? WORD : "";
  },
  "redirect from an old address": () => currentAddress(POST, WORD.toLowerCase()),
  "dashboard counts and recent": () => queryDashboardContentSnapshot([{ typeKey: POST, titleKey: "title" }]),
  "dashboard cards": () => resolveDashboardCards([runtime.ext as Extension]),
  export: async () => {
    const out: unknown[] = [];
    for await (const record of exportRecords({ d1: d1(), r2: undefined, meta: { kind: "meta" } as never, settings: [], type: null, after: null, mediaCursor: null })) out.push(record);
    return out;
  },
  "tool content.*.list": () => tool("content.blog_post.list", {}),
  "tool content.*.get": (id) => tool("content.blog_post.get", { id }),
  "tool core.content.search": () => tool("core.content.search", { q: WORD }),
  "tool core.content.get": (id) => tool("core.content.get", { type: POST, id }),
  "tool core.site.worklist": () => tool("core.site.worklist", { kinds: ["hidden_link"] }),
  "tool core.translation.list": () => tool("core.translation.list", { to: "zh-Hant", state: "missing" }),
};

function api(slug?: string) {
  return contentApi(new Request("https://cms.test/api", { headers: { Authorization: `Bearer ${token}` } }), {
    params: Promise.resolve({ extId: "blog", type: "post", rest: slug ? [slug] : undefined }),
  });
}

const sees = (output: unknown) => new RegExp(WORD, "i").test(JSON.stringify(output) ?? "");

describe("a deleted entry is gone from every way of reading content", () => {
  it.each(Object.entries(READERS))("%s", async (_name, read) => {
    const entry = await post();
    // 改過一次網址,舊網址才有轉址可查。
    const slug = (await provider.update(POST, entry.id, { slug: `${WORD}-renamed` })).slug!;
    expect(sees(await read(entry.id, slug)), "the reader shows it while it exists").toBe(true);
    await provider.delete(POST, entry.id);
    expect(sees(await read(entry.id, slug))).toBe(false);
    expect(await countTrash(POST)).toBe(1);
  });

  it("the scheduled publisher leaves it alone", async () => {
    const entry = await post({ status: "draft", publishAt: Date.now() - 1000 });
    await provider.delete(POST, entry.id);
    const reports = await runDueJobs(Date.now());
    expect(reports.find((r) => r.id === "publish-due")).toMatchObject({ ok: true, processed: 0 });
    expect(await provider.get(POST, entry.id)).toBeNull();
    // 還原也不會帶著舊的排程回來。
    await provider.restore(POST, entry.id);
    await runDueJobs(Date.now() + DAY);
    expect((await provider.get(POST, entry.id))?.status).toBe("draft");
  });

  it("only content-trash.ts (and the schema) names the trash tables", () => {
    const sources = import.meta.glob("../{src,extensions,worker}/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const naming = Object.keys(sources).filter((f) => /\bcontent_trash|\bcontentTrash/.test(sources[f])).sort();
    expect(naming).toEqual(["../src/lib/content-trash.ts", "../src/lib/schema.ts"]);
  });
});

describe("deleting moves everything, restoring brings it back", () => {
  it("content, history and address come back, as a draft without a schedule", async () => {
    const entry = await post();
    const { slug } = await provider.update(POST, entry.id, { title: `${WORD} two` });
    const history = await listRevisions(entry.id);
    await provider.delete(POST, entry.id);
    expect((await d1().prepare("SELECT COUNT(*) AS n FROM content_revisions").first<{ n: number }>())?.n).toBe(0);

    const restored = await provider.restore(POST, entry.id);
    expect(restored).toMatchObject({ slugChanged: false, entry: { id: entry.id, slug, status: "draft", createdAt: entry.createdAt } });
    expect(restored?.entry.data).toMatchObject({ title: `${WORD} two` });
    const after = await listRevisions(entry.id);
    expect(after.map((r) => r.id)).toEqual(expect.arrayContaining(history.map((r) => r.id)));
    expect(after[0].reason).toBe("restore");
    expect(await searchContent(WORD, 5)).toHaveLength(1);
    expect(await countTrash(POST)).toBe(0);
    expect(await provider.restore(POST, entry.id)).toBeNull();
  });

  it("the address is free at once; restoring after it was taken picks another and says so", async () => {
    const first = await post();
    await provider.delete(POST, first.id);
    const second = await post();
    expect(second.slug).toBe(first.slug);
    const res = await crud("POST", "post/trash/:id/restore", { id: first.id });
    expect(await res.json()).toEqual({ ok: true, id: first.id, slug: `${first.slug}-2`, slugChanged: true });
    expect((await provider.get(POST, second.id))?.slug).toBe(first.slug);
  });

  it("a translation goes back to its pair, or stands alone when its place was taken", async () => {
    const original = await post();
    const pair = { translationGroup: original.translationGroup, locale: original.locale === "en" ? "zh-Hant" : "en", title: "Pair" };
    const translated = await post(pair);
    await d1().prepare("INSERT INTO content_translations (content_id, source_id, source_updated_at, source_hashes, pending, updated_at) VALUES (?, ?, 7, '{\"a\":1}', 1, 8)").bind(translated.id, original.id).run();
    const side = () => d1().prepare("SELECT * FROM content_translations WHERE content_id = ?").bind(translated.id).first();
    const before = await side();
    await provider.delete(POST, translated.id);
    expect(await side()).toBeNull();
    expect((await provider.restore(POST, translated.id))?.entry.translationGroup).toBe(original.translationGroup);
    expect(await side()).toEqual(before);

    await provider.delete(POST, translated.id);
    await post({ ...pair, title: "Newer" });
    expect((await provider.restore(POST, translated.id))?.entry.translationGroup).not.toBe(original.translationGroup);
  });

  it("an inbox message comes back with its state", async () => {
    const message = await provider.create("blog.message", { title: WORD });
    await d1().prepare("INSERT INTO content_submissions (content_id, type, state, replied_at, updated_at) VALUES (?, 'blog.message', 'archived', 5, 6)").bind(message.id).run();
    const opts = { type: "message", inbox: true };
    expect((await crud("DELETE", "message/:id", { id: message.id }, opts)).status).toBe(200);
    expect((await d1().prepare("SELECT COUNT(*) AS n FROM content_submissions").first<{ n: number }>())?.n).toBe(0);
    expect((await crud("POST", "message/trash/:id/restore", { id: message.id }, opts)).status).toBe(200);
    expect(await d1().prepare("SELECT state, replied_at FROM content_submissions").first()).toEqual({ state: "archived", replied_at: 5 });
  });

  it("if the move fails, nothing has changed", async () => {
    const entry = await post();
    await d1().prepare("ALTER TABLE content_trash_revisions RENAME TO gone").run();
    await expect(provider.delete(POST, entry.id)).rejects.toThrow();
    await d1().prepare("ALTER TABLE gone RENAME TO content_trash_revisions").run();
    expect((await provider.get(POST, entry.id))?.status).toBe("published");
    expect(await listRevisions(entry.id)).toHaveLength(1);
    expect(await countTrash(POST)).toBe(0);
  });

  it("the trash can hold every column an entry and its history have", () => {
    expect(columnsTrashWouldLose()).toEqual([]);
  });
});

describe("hooks, tools and who deleted it", () => {
  it("plugins hear content:deleted with the data when it is trashed, content:created when it is back", async () => {
    const heard: unknown[] = [];
    const hooks = runtime.hooks as HookBus;
    const entry = await post();
    hooks.register("test", "content:deleted", (payload: unknown) => void heard.push(["deleted", payload]));
    hooks.register("test", "content:created", (payload: unknown) => void heard.push(["created", payload]));
    await provider.delete(POST, entry.id);
    expect(heard).toEqual([["deleted", { type: POST, id: entry.id, data: entry.data }]]);
    await provider.restore(POST, entry.id);
    expect(heard[1]).toEqual(["created", { type: POST, id: entry.id, data: entry.data }]);
    // 永久刪除不再通知一次:對插件來說它早就不在了。
    await provider.delete(POST, entry.id);
    await crud("DELETE", "post/trash/:id", { id: entry.id });
    expect(heard).toHaveLength(3);
  });

  it("the assistant's delete goes to the trash, under the person's name", async () => {
    const entry = await post();
    currentUser.id = null; // AI 連線的請求沒有登入的人,執行者從工具的範圍來。
    await tool("content.blog_post.delete", { id: entry.id });
    expect((await listTrash(POST)).items).toMatchObject([{ id: entry.id, deletedByName: "Mei", deletedOrigin: "assistant", status: "published" }]);
  });

  it("another type's id cannot be restored or deleted through this type", async () => {
    const entry = await post();
    await provider.delete(POST, entry.id);
    expect((await crud("POST", "tag/trash/:id/restore", { id: entry.id }, { type: "tag" })).status).toBe(404);
    expect((await crud("DELETE", "tag/trash/:id", { id: entry.id }, { type: "tag" })).status).toBe(404);
    expect(await countTrash(POST)).toBe(1);
  });
});

describe("gone for good", () => {
  const trashRows = async () =>
    (await d1().prepare("SELECT (SELECT COUNT(*) FROM content_trash) + (SELECT COUNT(*) FROM content_trash_revisions) AS n").first<{ n: number }>())?.n;

  it("after the kept days, not before", async () => {
    const entry = await post();
    await provider.delete(POST, entry.id);
    const now = Date.now();
    expect(await purgeTrash(now + (TRASH_KEEP_DAYS - 1) * DAY)).toBe(0);
    const reports = await runDueJobs(now + TRASH_KEEP_DAYS * DAY + 1000);
    expect(reports.find((r) => r.id === "trash-purge")).toMatchObject({ ok: true, processed: 1 });
    expect(await trashRows()).toBe(0);
  });

  it("removing a plugin together with its content", async () => {
    await provider.delete(POST, (await post()).id);
    await purgeExtensionTrash("other");
    expect(await countTrash(POST)).toBe(1);
    await purgeExtensionTrash("blog");
    expect(await trashRows()).toBe(0);
  });

  it("deleting for good, and permanent deletes, leave nothing behind", async () => {
    const entry = await post();
    await provider.delete(POST, entry.id);
    expect((await crud("DELETE", "post/trash/:id", { id: entry.id })).status).toBe(200);
    const expired = await post();
    await provider.delete(POST, expired.id, { permanent: true });
    expect(await trashRows()).toBe(0);
    expect((await d1().prepare("SELECT COUNT(*) AS n FROM content_revisions").first<{ n: number }>())?.n).toBe(0);
  });
});
