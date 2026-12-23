import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { createDeleteTables } from "./content-tables";

// docs/spec-admin-agent.md Phase A:declarative contentTypes → agent tools 的自動生成。
// 三件事要守住:(1) 生出來的 tool 名字/kind 正確,(2) 收件匣型別不長出 create/update,
// (3) 從 manifest fields 衍生的 args schema 真的擋得住壞資料、也真的收得下好資料。
vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => (env as { STORAGE?: unknown }).STORAGE,
}));

// @/ext/loader 全 mock:provider 的 create 會經 getDefaultContentLocale → getSetting
// → secretKeySetAsync,而它 dynamic import loader(真實 loader 在 workers pool 載不起來)。
vi.mock("@/ext/loader", async () => {
  const { HookBus } = await import("../src/ext/hooks");
  const rt = {
    enabled: [] as unknown[],
    all: [] as unknown[],
    hooks: new HookBus(),
    byId: () => undefined,
    isCompatible: () => true,
    unavailableById: new Map(),
  };
  return { getExtRuntime: async () => rt };
});

import { z } from "zod";
import { invokeAgentTool } from "../src/ext/agent-tools";
import type { AgentTool, AgentToolCtx } from "../src/ext/agent-tools";
import {
  contentToolSlug,
  contentTypeAgentTools,
  listDeclarativeAgentTools,
  manifestAgentTools,
} from "../src/ext/dx/agent-tools";
import { describeFields } from "../src/ext/dx/agent-field-schema";
import { buildAgentToolRegistry } from "../src/ext/agent-tools-runtime";
import { parseManifest } from "../src/ext/dx/manifest";
import type { DeclarativeContentType } from "../src/ext/dx/manifest";
import { CoreContentProvider } from "../src/ext/dx/content-provider";
import { HookBus } from "../src/ext/hooks";
import { invalidateSettingsCache } from "../src/lib/settings";

type TestEnv = { DB: D1Database };
const d1 = () => (env as TestEnv).DB;

const CONTENTS_DDL =
  "CREATE TABLE IF NOT EXISTS contents (id TEXT PRIMARY KEY, type TEXT NOT NULL, locale TEXT NOT NULL DEFAULT 'en', translation_group TEXT NOT NULL DEFAULT '', slug TEXT, status TEXT NOT NULL DEFAULT 'draft', publish_at INTEGER, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);";

beforeAll(async () => {
  await d1().exec(CONTENTS_DDL);
  await d1().exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS content_fts USING fts5(content_id UNINDEXED, type_key UNINDEXED, locale UNINDEXED, title, body, tokenize = 'unicode61 remove_diacritics 2');",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS declarative_extensions (id TEXT PRIMARY KEY, version TEXT NOT NULL, manifest TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, scripts_approval TEXT);",
  );
  // provider 的 create/update 會留版本快照(best-effort,缺表只是 log)。建起來讓
  // 端到端測試走的是完整寫入路徑,而不是一條吞掉一半的降級路徑。
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS content_revisions (id TEXT PRIMARY KEY, content_id TEXT NOT NULL, type TEXT NOT NULL, slug TEXT, status TEXT NOT NULL, publish_at INTEGER, data TEXT NOT NULL, actor_id TEXT, reason TEXT NOT NULL, created_at INTEGER NOT NULL, origin TEXT, origin_id TEXT, origin_app TEXT);",
  );
});
beforeAll(createDeleteTables);
// 版本紀錄記著執行者(u1),搬進垃圾桶時外鍵要對得上。
beforeAll(async () => {
  await d1().exec("INSERT OR IGNORE INTO users (id) VALUES ('u1');");
});

beforeEach(async () => {
  await d1().exec("DELETE FROM contents;");
  await d1().exec("DELETE FROM content_fts;");
  await d1().exec("DELETE FROM settings;");
  await d1().exec("DELETE FROM declarative_extensions;");
  await d1().exec("DELETE FROM content_revisions;");
  invalidateSettingsCache();
});

function makeCtx(): AgentToolCtx {
  const provider = new CoreContentProvider(new HookBus());
  return {
    user: { id: "u1", email: "a@test.com", name: "A", role: "admin", avatarKey: null },
    services: { providers: { get: () => provider } },
  } as unknown as AgentToolCtx;
}

const ITEM: DeclarativeContentType = {
  name: "item",
  label: "Gallery item",
  slugField: "title",
  fields: [
    { key: "title", type: "text", required: true },
    { key: "shotAt", type: "date" },
    { key: "tag", type: "select", options: ["street", "studio"] },
    { key: "body", type: "richtext" },
    { key: "related", type: "relations", to: "gallery.item" },
    { key: "meta", type: "group", fields: [{ key: "camera", type: "text", required: true }] },
    { key: "rows", type: "repeater", fields: [{ key: "caption", type: "text" }] },
    {
      key: "layout",
      type: "blocks",
      blocks: [
        { name: "hero", fields: [{ key: "heading", type: "text", required: true }] },
        { name: "quote", fields: [{ key: "text", type: "text" }] },
      ],
    },
  ],
};

function byName(tools: readonly AgentTool[]): Map<string, AgentTool> {
  return new Map(tools.map((t) => [t.name, t]));
}

/** 造一份會通過 parseManifest 的 manifest(fixture 不會偷偷偏離真實 schema)。 */
function manifestOf(
  contentTypes: unknown[],
  publicRoutes?: unknown[],
): ReturnType<typeof parseManifest>["manifest"] {
  const parsed = parseManifest({
    kind: "declarative",
    id: "gallery",
    name: "Gallery",
    version: "1.0.0",
    coreApi: ">=1.28.0",
    contentTypes,
    ...(publicRoutes ? { publicRoutes } : {}),
  });
  if (!parsed.ok || !parsed.manifest) throw new Error(`bad fixture: ${parsed.error}`);
  return parsed.manifest;
}

const SIMPLE_TYPE = { name: "item", fields: [{ key: "title", type: "text" }] };

// ------------------------------------------------------------- 生成的形狀

describe("contentTypeAgentTools(spec §2:每個 content type 自動長出 CRUD tools)", () => {
  it("一般內容型別:list/get 為 read,create/update/delete 為 write", () => {
    const tools = contentTypeAgentTools("gallery", ITEM);
    expect(tools.map((t) => `${t.name} ${t.kind}`).sort()).toEqual([
      "content.gallery_item.create write",
      "content.gallery_item.delete write",
      "content.gallery_item.edit_text write",
      "content.gallery_item.get read",
      "content.gallery_item.list read",
      "content.gallery_item.update write",
    ]);
  });

  it("type key 的 `.` 壓成 `_`(spec §2 的 content.gallery_item.list 例子)", () => {
    expect(contentToolSlug("gallery", "item")).toBe("gallery_item");
  });

  it("id 或 type name 帶連字號時照樣生得出合法、不撞名的 tool", () => {
    expect(contentToolSlug("social-proof", "sample")).toBe("social__proof_sample");
    const pairs: [string, string][] = [["a-b", "c"], ["a", "b-c"], ["a-", "b"], ["a", "b"], ["ab", "c"], ["a-b-c", "d-e"]];
    const slugs = pairs.map(([ext, type]) => contentToolSlug(ext, type));
    expect(new Set(slugs).size).toBe(pairs.length);
    const names = [...byName(contentTypeAgentTools("social-proof", { ...ITEM, name: "sample-item" })).keys()];
    expect(names).toContain("content.social__proof_sample__item.list");
  });

  it("description 帶著欄位清單 —— Phase B 之前那是模型認識欄位的唯一管道", () => {
    const tools = byName(contentTypeAgentTools("gallery", ITEM));
    const create = tools.get("content.gallery_item.create")!;
    expect(create.description).toContain("title (text, required)");
    expect(create.description).toContain("tag (select: street|studio)");
    expect(create.description).toContain("related (relations → gallery.item)");
  });

  it("describeFields 把結構欄位的子欄位也講出來", () => {
    expect(describeFields(ITEM.fields)).toContain("meta (group{camera})");
    expect(describeFields(ITEM.fields)).toContain("layout (blocks{hero|quote})");
  });
});

// ------------------------------------------------------------ submission 收窄

describe("submission 收窄(訊息不可變,且站方不偽造來信)", () => {
  it("收件匣型別只長出 list/get/delete", () => {
    const tools = contentTypeAgentTools("contact", ITEM, true);
    expect(tools.map((t) => t.name).sort()).toEqual([
      "content.contact_item.delete",
      "content.contact_item.get",
      "content.contact_item.list",
    ]);
  });

  it('明寫 kind:"submission" → manifestAgentTools 一路收窄', () => {
    const m = manifestOf([{ ...SIMPLE_TYPE, kind: "submission" }]);
    expect(manifestAgentTools(m!).map((t) => t.name).sort()).toEqual([
      "content.gallery_item.delete",
      "content.gallery_item.get",
      "content.gallery_item.list",
    ]);
  });

  it("向後相容推論:public:true 且無任何 list/detail public route → 收窄", () => {
    const m = manifestOf(
      [{ ...SIMPLE_TYPE, public: true }],
      [{ pattern: "/contact", view: "form", contentType: "item" }],
    );
    expect(manifestAgentTools(m!).some((t) => t.kind === "write" && t.name.endsWith(".create"))).toBe(
      false,
    );
  });

  it("public:true 但有公開 list route(UGC 留言板)→ 不收窄,CRUD 齊全", () => {
    const m = manifestOf(
      [{ ...SIMPLE_TYPE, public: true }],
      [{ pattern: "/wall", view: "list", contentType: "item" }],
    );
    expect(manifestAgentTools(m!).map((t) => t.name).sort()).toEqual([
      "content.gallery_item.create",
      "content.gallery_item.delete",
      "content.gallery_item.get",
      "content.gallery_item.list",
      "content.gallery_item.update",
    ]);
  });

  it('明寫 kind:"content" 關掉推論(public:true 也照樣長出 create/update)', () => {
    const m = manifestOf([{ ...SIMPLE_TYPE, public: true, kind: "content" }]);
    expect(manifestAgentTools(m!).map((t) => t.name)).toContain(
      "content.gallery_item.create",
    );
  });
});

// -------------------------------------------------------- 從 fields 衍生的 schema

describe("args schema 從 manifest fields 衍生", () => {
  const tools = byName(contentTypeAgentTools("gallery", ITEM));
  const create = tools.get("content.gallery_item.create")!;
  const update = tools.get("content.gallery_item.update")!;
  const list = tools.get("content.gallery_item.list")!;

  const parse = (tool: AgentTool, args: unknown) => tool.schema.safeParse(args);

  it("create:必填欄位缺了就退回", () => {
    expect(parse(create, { data: { shotAt: 1 } }).success).toBe(false);
    expect(parse(create, { data: { title: "T" } }).success).toBe(true);
  });

  it("update:全部 optional(只改一個欄位是合法的,provider 端本來就是淺層合併)", () => {
    expect(parse(update, { id: "x", data: {} }).success).toBe(true);
    expect(parse(update, { id: "x", data: { shotAt: 1 } }).success).toBe(true);
    expect(parse(update, { data: { title: "T" } }).success).toBe(false); // 缺 id
  });

  it("未宣告的欄位一律退回(不讓幻覺出來的欄位安靜落地)", () => {
    const bad = parse(create, { data: { title: "T", nonsense: 1 } });
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error?.issues)).toContain("nonsense");
  });

  it("select 只收宣告過的選項", () => {
    expect(parse(create, { data: { title: "T", tag: "studio" } }).success).toBe(true);
    expect(parse(create, { data: { title: "T", tag: "kitchen" } }).success).toBe(false);
  });

  it("date 收 epoch 數字與可解析字串(不比 provider 嚴)", () => {
    expect(parse(create, { data: { title: "T", shotAt: 1_700_000_000_000 } }).success).toBe(true);
    expect(parse(create, { data: { title: "T", shotAt: "2026-08-07" } }).success).toBe(true);
    expect(parse(create, { data: { title: "T", shotAt: true } }).success).toBe(false);
  });

  it("richtext 收 Tiptap 文件物件,也收 provider 仍相容的純字串", () => {
    expect(parse(create, { data: { title: "T", body: "plain" } }).success).toBe(true);
    expect(
      parse(create, { data: { title: "T", body: { type: "doc", content: [] } } }).success,
    ).toBe(true);
    expect(parse(create, { data: { title: "T", body: 42 } }).success).toBe(false);
  });

  it("richtext 裡的圖片:media key 與 /api/files 路徑都收,外站網址退回並說明該給什麼", () => {
    const withImage = (src: string) => ({
      data: { title: "T", body: { type: "doc", content: [{ type: "image", attrs: { src } }] } },
    });
    expect(parse(create, withImage("core/2026/10/abc.png")).success).toBe(true);
    expect(parse(create, withImage("/api/files/core/2026/10/abc.png")).success).toBe(true);
    const refused = parse(create, withImage("https://cdn.example.com/a.jpg"));
    expect(refused.success).toBe(false);
    expect(JSON.stringify(refused.error?.issues)).toContain("/api/files/<media key>");
  });

  it("richtext 欄位帶著給模型看的格式說明:圖片怎麼寫、update 是整份取代", () => {
    const schema = JSON.stringify(z.toJSONSchema(create.schema));
    expect(schema).toContain("/api/files/<media key>");
    expect(schema).toContain("replaces the whole field");
  });

  it("relations 收字串陣列;空字串元素退回", () => {
    expect(parse(create, { data: { title: "T", related: ["a", "b"] } }).success).toBe(true);
    expect(parse(create, { data: { title: "T", related: [""] } }).success).toBe(false);
    expect(parse(create, { data: { title: "T", related: "a" } }).success).toBe(false);
  });

  it("group/repeater 的子欄位必填照宣告執行(巢狀是整包替換語意)", () => {
    expect(parse(create, { data: { title: "T", meta: { camera: "X100" } } }).success).toBe(true);
    expect(parse(create, { data: { title: "T", meta: {} } }).success).toBe(false);
    expect(
      parse(create, { data: { title: "T", rows: [{ caption: "a" }, {}] } }).success,
    ).toBe(true);
  });

  it("blocks 是具名 union:block 名稱不對、或該 block 的必填缺了都退回", () => {
    expect(
      parse(create, { data: { title: "T", layout: [{ block: "hero", heading: "H" }] } }).success,
    ).toBe(true);
    expect(
      parse(create, { data: { title: "T", layout: [{ block: "hero" }] } }).success,
    ).toBe(false);
    expect(
      parse(create, { data: { title: "T", layout: [{ block: "banner" }] } }).success,
    ).toBe(false);
  });

  it("list 的 sort 限成「已宣告欄位 + 兩個 row 時戳」", () => {
    expect(parse(list, { sort: "title" }).success).toBe(true);
    expect(parse(list, { sort: "updatedAt", dir: "asc" }).success).toBe(true);
    expect(parse(list, { sort: "whatever" }).success).toBe(false);
    expect(parse(list, { perPage: 500 }).success).toBe(false);
  });
});

// ------------------------------------------------------------- 端到端(D1)

describe("生成的 tools 端到端跑在真的 D1 上", () => {
  const tools = byName(contentTypeAgentTools("blog", {
    name: "post",
    label: "Post",
    slugField: "title",
    fields: [
      { key: "title", type: "text", required: true },
      { key: "views", type: "number" },
    ],
  }));

  it("create → get → list → update → delete 全程可用", async () => {
    const ctx = makeCtx();

    const created = await invokeAgentTool(tools.get("content.blog_post.create")!, ctx, {
      data: { title: "Concentric radii", views: 1 },
      status: "published",
    });
    expect(created.ok).toBe(true);
    const id = created.ok === true ? (created.result as { id: string }).id : "";
    expect(id).toBeTruthy();

    const got = await invokeAgentTool(tools.get("content.blog_post.get")!, ctx, { id });
    expect(got.ok === true && (got.result as { data: unknown; slug: string }).slug).toBe(
      "concentric-radii",
    );

    // list 回摘要(含推導出來的 title),刻意不帶整份 data。
    const listed = await invokeAgentTool(tools.get("content.blog_post.list")!, ctx, {});
    expect(listed.ok).toBe(true);
    const page = listed.ok === true ? (listed.result as { items: Record<string, unknown>[]; total: number }) : { items: [], total: 0 };
    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({ id, title: "Concentric radii", status: "published" });
    expect(Object.hasOwn(page.items[0], "data")).toBe(false);

    const updated = await invokeAgentTool(tools.get("content.blog_post.update")!, ctx, {
      id,
      data: { views: 99 },
    });
    // 寫入只回摘要,不把模型剛寫的整筆再送回去。
    expect(updated).toEqual({
      ok: true,
      result: { id, slug: "concentric-radii", status: "published", updatedAt: expect.any(Number), adminUrl: null, warnings: [], revisionId: expect.any(String) },
      // 這次留下的版本,給稽核頁的還原用。
      revision: { id: expect.any(String), previousId: expect.any(String) },
    });
    // 只送了 views,title 由 provider 的淺層合併保留下來。
    const reread = await invokeAgentTool(tools.get("content.blog_post.get")!, ctx, { id });
    expect(reread.ok === true && (reread.result as { data: Record<string, unknown> }).data).toMatchObject({
      title: "Concentric radii",
      views: 99,
    });

    const removed = await invokeAgentTool(tools.get("content.blog_post.delete")!, ctx, { id });
    expect(removed).toEqual({ ok: true, result: { deleted: id, inTrashForDays: 30 } });

    const after = await invokeAgentTool(tools.get("content.blog_post.get")!, ctx, { id });
    expect(after).toEqual({ ok: true, result: null });
  });

  it("已知既有行為:status 同時設定 row 狀態,也會被留在 JSON data 裡", async () => {
    // ContentProvider 沒有「只設 row 狀態」的入口 —— status 必須放在 payload 裡送,
    // 而 validateData 依 core-v2 §2.4 保留未宣告的 top-level key。CRUD route(POST/PUT
    // 直接把整個 body 交給 provider)長久以來就是這個行為,不是本次生成器新增的。
    // 這裡明寫成斷言,是為了讓它是「已知的」而不是「沒人看見的」。
    const created = await invokeAgentTool(tools.get("content.blog_post.create")!, makeCtx(), {
      data: { title: "T" },
      status: "published",
    });
    expect(created.ok === true && (created.result as { status: string }).status).toBe(
      "published",
    );
    const id = created.ok === true ? (created.result as { id: string }).id : "";
    const got = await invokeAgentTool(tools.get("content.blog_post.get")!, makeCtx(), { id });
    expect(got.ok === true && (got.result as { data: Record<string, unknown> }).data).toHaveProperty("status", "published");
  });

  it("delete 不存在的 id 明確失敗,不會回報成「已刪除」", async () => {
    const res = await invokeAgentTool(tools.get("content.blog_post.delete")!, makeCtx(), {
      id: "ghost",
    });
    expect(res).toMatchObject({ ok: false });
    expect(res.ok === false && res.error).toContain("not_found");
  });

  it("media 欄位收的是 key,不是網址或路徑(1.60.0 起 schema 就用同一支 isMediaKey 擋)", async () => {
    const withMedia = byName(
      contentTypeAgentTools("blog", {
        name: "shot",
        fields: [{ key: "image", type: "media", required: true }],
      }),
    );
    const create = withMedia.get("content.blog_shot.create")!;
    for (const image of ["../../etc/passwd", "https://cdn.example.com/a.jpg", "/api/files/core/2026/09/a.jpg"]) {
      const res = await invokeAgentTool(create, makeCtx(), { data: { image } });
      expect(res).toMatchObject({ ok: false, error: "invalid_args" });
      expect(res.ok === false && res.issues?.join(" ")).toContain("core.media.upload");
    }
    expect(create.description).toContain("core.media.upload");
    expect(create.description).toContain("image (media key, required)");
  });
});

// ------------------------------------------------------------ edit_text(1.70.0)

describe("edit_text:改內文的一部分", () => {
  const tools = byName(
    contentTypeAgentTools("blog", {
      name: "post",
      label: "Post",
      slugField: "title",
      fields: [
        { key: "title", type: "text", required: true },
        { key: "body", type: "richtext" },
      ],
    }),
  );
  const edit = tools.get("content.blog_post.edit_text")!;
  const para = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

  async function seedPost(ctx: AgentToolCtx): Promise<string> {
    const created = await invokeAgentTool(tools.get("content.blog_post.create")!, ctx, {
      data: { title: "CEO 講堂", body: "第一段。\n\n第二段。\n\n第三段。" },
    });
    if (!created.ok) throw new Error("seed failed");
    return (created.result as { id: string }).id;
  }

  it("只有帶 richtext 欄位的型別才有這個 tool;收件匣沒有", () => {
    expect(edit.kind).toBe("write");
    expect(edit.description).toContain("Rich text fields: body");
    const plain = byName(contentTypeAgentTools("blog", { name: "tag", fields: [{ key: "title", type: "text" }] }));
    expect(plain.has("content.blog_tag.edit_text")).toBe(false);
    const inbox = byName(contentTypeAgentTools("contact", ITEM, true));
    expect(inbox.has("content.contact_item.edit_text")).toBe(false);
  });

  it("在兩段之間插一張圖:其餘段落不必重送,圖片存成 /api/files/<key>,回傳新的大綱", async () => {
    const ctx = makeCtx();
    const id = await seedPost(ctx);
    const res = await invokeAgentTool(edit, ctx, {
      id,
      field: "body",
      edits: [
        { op: "insert", match: "第一段", blocks: [{ type: "image", attrs: { src: "core/2026/10/abc.png", alt: "現場" } }] },
        { op: "replace", index: 2, blocks: ["改寫過的第三段。"] },
      ],
    });
    expect(res).toMatchObject({
      ok: true,
      result: {
        id,
        field: "body",
        blocks: [
          { index: 0, type: "paragraph", text: "第一段。" },
          { index: 1, type: "image", text: "現場 /api/files/core/2026/10/abc.png" },
          { index: 2, type: "paragraph", text: "第二段。" },
          { index: 3, type: "paragraph", text: "改寫過的第三段。" },
        ],
      },
    });
    const got = await invokeAgentTool(tools.get("content.blog_post.get")!, ctx, { id, format: "json" });
    const body = got.ok === true ? (got.result as { data: { title: string; body: { content: unknown[] } } }).data : null;
    expect(body?.title).toBe("CEO 講堂");
    expect(body?.body.content[2]).toEqual(para("第二段。"));
  });

  it("check:指不到段落、不存在的 id、不合法的節點 → 一句原因;指得到 → null,而且什麼都沒寫", async () => {
    const ctx = makeCtx();
    const id = await seedPost(ctx);
    const miss = await edit.check!(ctx, { id, field: "body", edits: [{ op: "remove", match: "沒有這段" }] });
    expect(miss).toContain("0 paragraph: 第一段。");
    expect(await edit.check!(ctx, { id: "nope", field: "body", edits: [{ op: "remove", index: 0 }] })).toContain("not_found");
    expect(
      await edit.check!(ctx, { id, field: "body", edits: [{ op: "insert", blocks: [{ type: "iframe" }] }] }),
    ).toContain("not a valid rich text block");
    // schema 沒過的也由 check 回報(insert 沒帶 blocks、外站圖片)。
    expect(await edit.check!(ctx, { id, field: "body", edits: [{ op: "insert" }] })).toContain("blocks");
    expect(
      await edit.check!(ctx, {
        id,
        field: "body",
        edits: [{ op: "insert", blocks: [{ type: "image", attrs: { src: "https://cdn.example.com/a.jpg" } }] }],
      }),
    ).toContain("/api/files/<media key>");

    expect(await edit.check!(ctx, { id, field: "body", edits: [{ op: "remove", index: 0 }] })).toBeNull();
    const got = await invokeAgentTool(tools.get("content.blog_post.get")!, ctx, { id, format: "json" });
    expect(got.ok === true && (got.result as { data: { body: { content: unknown[] } } }).data.body.content).toHaveLength(3);
  });

  it("preview:確認卡看得到圖會加在哪一段後面;參數不合或指不到 → 沒有預覽", async () => {
    const ctx = makeCtx();
    const id = await seedPost(ctx);
    const args = {
      id,
      field: "body",
      edits: [{ op: "insert", match: "第一段", blocks: [{ type: "image", attrs: { src: "core/2026/10/abc.png", alt: "現場" } }] }],
    };
    expect(await edit.preview!(ctx, args)).toEqual({
      kind: "changes",
      lines: [
        { change: "kept", text: "第一段。" },
        { change: "added", text: "現場", image: "/api/files/core/2026/10/abc.png" },
        { change: "kept", text: "第二段。" },
        { change: "gap", count: 1 },
      ],
    });
    expect(await edit.preview!(ctx, { id, field: "body", edits: [{ op: "remove", match: "沒有這段" }] })).toBeUndefined();
    expect(await edit.preview!(ctx, { id, field: "nope", edits: [] })).toBeUndefined();
  });

  it("確認卡的摘要說得出改了幾處", () => {
    const args = { id: "abc", field: "body", edits: [{ op: "insert" }, { op: "insert" }, { op: "remove" }] };
    expect(edit.summarize!(args, "zh-Hant")).toBe("修改一筆「Post」的內文(id: abc;新增 2 處、移除 1 處)");
    expect(edit.summarize!(args, "en")).toBe('Edit the text of one "Post" entry (id: abc; add 2, remove 1)');
    expect(edit.summarize!({}, "zh-Hant")).toBe("修改一筆「Post」的內文");
  });
});

// ---------------------------------------------------- 從 DB 列組出所有 tools

describe("listDeclarativeAgentTools", () => {
  async function seed(id: string, manifest: unknown, enabled = 1): Promise<void> {
    await d1()
      .prepare(
        "INSERT INTO declarative_extensions (id, version, manifest, enabled) VALUES (?,?,?,?)",
      )
      .bind(id, "1.0.0", JSON.stringify(manifest), enabled)
      .run();
  }

  it("只吃 enabled 的列,壞掉的列跳過而不是讓整份清單掛掉", async () => {
    await seed("gallery", {
      kind: "declarative",
      id: "gallery",
      name: "Gallery",
      version: "1.0.0",
      coreApi: ">=1.28.0",
      contentTypes: [SIMPLE_TYPE],
    });
    await seed("disabled", {
      kind: "declarative",
      id: "disabled",
      name: "Off",
      version: "1.0.0",
      coreApi: ">=1.28.0",
      contentTypes: [SIMPLE_TYPE],
    }, 0);
    // 非 JSON 的列。
    await d1()
      .prepare(
        "INSERT INTO declarative_extensions (id, version, manifest, enabled) VALUES (?,?,?,?)",
      )
      .bind("broken", "1.0.0", "{not json", 1)
      .run();

    const names = (await listDeclarativeAgentTools()).map((t) => t.name).sort();
    expect(names).toEqual([
      "content.gallery_item.create",
      "content.gallery_item.delete",
      "content.gallery_item.get",
      "content.gallery_item.list",
      "content.gallery_item.update",
    ]);
  });

  it("buildAgentToolRegistry 把 core 與生成的 tools 收進同一個 registry", async () => {
    await seed("gallery", {
      kind: "declarative",
      id: "gallery",
      name: "Gallery",
      version: "1.0.0",
      coreApi: ">=1.28.0",
      contentTypes: [SIMPLE_TYPE],
    });

    const registry = await buildAgentToolRegistry();
    const names = registry.names();
    // core 前綴與 content 前綴共存,且沒有任何撞名(register 會 throw,走到這裡就代表沒撞)。
    expect(names).toContain("core.settings.get");
    expect(names).toContain("content.gallery_item.list");
    expect(new Set(names).size).toBe(names.length);
    // kind 標注一路帶到 registry —— Phase C 的 loop 只會取 read 那一半。
    // 1.60.0:core 的第一個 write tool(媒體上傳)也在同一份裡。
    expect(registry.list("write").map((t) => t.name).sort()).toEqual([
      "content.gallery_item.create",
      "content.gallery_item.delete",
      "content.gallery_item.update",
      "core.content.update_many",
      "core.media.set_alt",
      "core.media.upload",
      "core.section.install",
      "core.section.update",
      "core.settings.update",
      "core.translation.save",
    ]);
  });
});

// ------------------------------------------------------------- 確認卡摘要

// 1.31.0:AgentTool.summarize —— 確認卡那一行是 admin 按下「確認執行」之前唯一讀到
// 的字,所以它要用 admin 的介面語言、要指名動的是哪一筆,而且**餵什麼進去都不能炸**
// (摘要跑在唯一沒有 parse 的時點上:write 永不在 loop 內執行)。
describe("summarize:自動生成的 write 動詞(1.31.0)", () => {
  /** label 寫成 per-locale 物件 —— 摘要該解出「作品」,而 description 仍取 en。 */
  const LOCALIZED: DeclarativeContentType = {
    name: "item",
    label: { en: "Gallery item", "zh-Hant": "作品" },
    fields: [{ key: "title", type: "text", required: true }],
  };

  const tools = () => byName(contentTypeAgentTools("gallery", LOCALIZED));
  const say = (name: string, args: unknown, locale: "en" | "zh-Hant"): string => {
    const tool = tools().get(name)!;
    return tool.summarize!(args, locale);
  };

  it("read tool 沒有摘要 —— 它不會產生確認卡", () => {
    expect(tools().get("content.gallery_item.list")!.summarize).toBeUndefined();
    expect(tools().get("content.gallery_item.get")!.summarize).toBeUndefined();
  });

  it("label 依 locale 解析(description 仍固定取 en,讀者是 LLM)", () => {
    expect(say("content.gallery_item.create", { data: {} }, "zh-Hant")).toBe(
      "建立一筆新的「作品」",
    );
    expect(say("content.gallery_item.create", { data: {} }, "en")).toBe(
      'Create a new "Gallery item" entry',
    );
    expect(tools().get("content.gallery_item.create")!.description).toContain(
      '"Gallery item"',
    );
  });

  it("update:指名 id 與被改的欄位數 —— 「動的是哪一筆」要看得見", () => {
    const args = { id: "abc", data: { title: "新標題", shotAt: "2026-01-01" } };
    expect(say("content.gallery_item.update", args, "zh-Hant")).toBe(
      "更新一筆「作品」(id: abc;2 個欄位)",
    );
    expect(say("content.gallery_item.update", args, "en")).toBe(
      'Update one "Gallery item" entry (id: abc; 2 fields)',
    );
  });

  it("update:id 或 data 缺席 → 整段括號省略,不生出半句假參數", () => {
    for (const args of [{ data: { title: "x" } }, { id: "abc" }, {}]) {
      expect(say("content.gallery_item.update", args, "zh-Hant")).toBe(
        "更新一筆「作品」",
      );
      expect(say("content.gallery_item.update", args, "en")).toBe(
        'Update one "Gallery item" entry',
      );
    }
  });

  it("delete:還原期限那句留在句尾;缺 id 時仍是一句完整的話", () => {
    expect(say("content.gallery_item.delete", { id: "abc" }, "zh-Hant")).toBe(
      "把一筆「作品」移到垃圾桶(id: abc)—— 30 天內可以還原",
    );
    expect(say("content.gallery_item.delete", { id: "abc" }, "en")).toBe(
      'Move one "Gallery item" entry (id: abc) to the trash — can be restored for 30 days',
    );
    expect(say("content.gallery_item.delete", {}, "zh-Hant")).toBe(
      "把一筆「作品」移到垃圾桶 —— 30 天內可以還原",
    );
  });

  it("餵任何垃圾都不 throw,且一定生得出非空字串(args 未經 schema 驗證)", () => {
    const junk = [
      undefined,
      null,
      "not an object",
      42,
      [],
      {},
      { id: 123, data: "not an object" },
      { id: "abc", data: [1, 2] },
      { data: null },
    ];
    for (const name of [
      "content.gallery_item.create",
      "content.gallery_item.update",
      "content.gallery_item.delete",
    ]) {
      for (const args of junk) {
        for (const locale of ["zh-Hant", "en"] as const) {
          const out = say(name, args, locale);
          expect(out.trim().length, `${name} ${JSON.stringify(args)}`).toBeGreaterThan(0);
        }
      }
    }
  });

  it("沒有 label 的型別退回 type name(既有 fallback 鏈不變)", () => {
    const bare = byName(
      contentTypeAgentTools("gallery", { name: "item", fields: [] }),
    );
    expect(bare.get("content.gallery_item.create")!.summarize!({}, "zh-Hant")).toBe(
      "建立一筆新的「item」",
    );
  });
});
