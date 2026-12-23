import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";

// 編輯既有的一筆,從編輯器的值走到資料庫(miniflare D1 + 真的 CRUD handler):
//   · 清空的欄位要真的清空;API / AI 工具沒帶的欄位照舊不動。
//   · 帶著載入時的版本存檔,別人先存了就 409、什麼都不寫。
//   · 手動發佈會清掉排程。
vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => (env as { STORAGE?: unknown }).STORAGE,
}));
const authState = vi.hoisted(() => ({ user: null as null | { id: string } }));
vi.mock("@/lib/auth", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/auth")>();
  return { ...actual, getSessionUser: async () => authState.user };
});
vi.mock("@/ext/loader", async () => {
  const { HookBus } = await import("../src/ext/hooks");
  return {
    getExtRuntime: async () => ({
      enabled: [],
      all: [],
      hooks: new HookBus(),
      byId: () => undefined,
      isCompatible: () => true,
    }),
  };
});

import { CoreContentProvider, ContentConflictError } from "../src/ext/dx/content-provider";
import { buildCrudRoutes } from "../src/ext/dx/crud";
import { ENTRY_VERSION_HEADER, readConflict } from "../src/ext/dx/edit-conflict";
import { buildUpdateValues, toFieldValue } from "../src/ext/dx/fields/field-values";
import type { DeclarativeContentType, DeclarativeField } from "../src/ext/dx/manifest";
import { toTypeDef } from "../src/ext/dx/runtime";
import { HookBus } from "../src/ext/hooks";
import type { ApiCtx } from "../src/ext/types";
import { invalidateSettingsCache } from "../src/lib/settings";
import { buildBlogPayload } from "../extensions/blog/payload";

const d1 = () => (env as { DB: D1Database }).DB;

const FIELDS: DeclarativeField[] = [
  { key: "title", type: "text", required: true },
  { key: "summary", type: "text" },
  { key: "price", type: "number" },
  { key: "day", type: "date" },
  { key: "kind", type: "select", options: ["a", "b"] },
  { key: "flag", type: "boolean" },
  { key: "body", type: "richtext" },
  { key: "cover", type: "media" },
  { key: "photos", type: "gallery" },
  { key: "meta", type: "json" },
  { key: "hero", type: "group", fields: [{ key: "heading", type: "text" }, { key: "size", type: "number" }] },
  { key: "faqs", type: "repeater", fields: [{ key: "q", type: "text" }, { key: "a", type: "text" }] },
  {
    key: "sections",
    type: "blocks",
    blocks: [{ name: "quote", label: "Quote", fields: [{ key: "text", type: "text" }, { key: "by", type: "text" }] }],
  },
] as DeclarativeField[];

const CT: DeclarativeContentType = { name: "item", label: "Item", slugField: "title", fields: FIELDS };
const TYPE = "demo.item";
const IMG = "media/2026/09/aaaaaaaa-0000-4000-8000-000000000001.png";
const paragraph = (text?: string) => ({
  type: "doc",
  content: [{ type: "paragraph", ...(text ? { content: [{ type: "text", text }] } : {}) }],
});

const FULL = {
  title: "One",
  summary: "wrong summary",
  price: 5,
  day: 1_700_000_000_000,
  kind: "a",
  flag: true,
  body: paragraph("hello"),
  cover: IMG,
  photos: [IMG],
  meta: { a: 1 },
  hero: { heading: "Hi", size: 3 },
  faqs: [{ q: "Q1", a: "A1" }, { q: "Q2", a: "A2" }],
  sections: [{ block: "quote", text: "T", by: "B" }],
};

/** 每一種欄位在編輯器裡被清空之後的值。 */
const EMPTIED: Record<string, unknown> = {
  summary: "",
  price: "",
  day: undefined,
  kind: "",
  body: paragraph(),
  cover: "",
  photos: [],
  meta: undefined,
  hero: { heading: "", size: "" },
  faqs: [],
  sections: [],
};

let provider: CoreContentProvider;

async function call(method: string, id: string | undefined, body?: unknown, headers: Record<string, string> = {}) {
  const path = id ? "item/:id" : "item";
  const found = buildCrudRoutes("demo", CT).find((r) => r.method === method && r.path === path);
  if (!found) throw new Error(`route not found: ${method} ${path}`);
  const req = new Request("https://cms.test/api/ext/demo/item", {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const ctx = { user: { id: "u-ann" }, services: { providers: { get: () => provider } } } as unknown as ApiCtx;
  const res = await found.handler(req, id ? { id } : {}, ctx);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function row(id: string) {
  const r = await d1()
    .prepare("SELECT data, status, publish_at, updated_at FROM contents WHERE id = ?")
    .bind(id)
    .first<{ data: string; status: string; publish_at: number | null; updated_at: number }>();
  if (!r) throw new Error("row not found");
  return { ...r, data: JSON.parse(r.data) as Record<string, unknown> };
}

const editorValues = (data: Record<string, unknown>) =>
  Object.fromEntries(FIELDS.map((f) => [f.key, toFieldValue(f, data[f.key])]));

/** 打開編輯器、改幾個欄位、存檔:FormView 會送出的 body。 */
function formBody(data: Record<string, unknown>, edits: Record<string, unknown>) {
  const loaded = editorValues(data);
  return buildUpdateValues(FIELDS, { ...loaded, ...edits }, loaded);
}

const version = (v: number) => ({ [ENTRY_VERSION_HEADER]: String(v) });

beforeAll(async () => {
  for (const ddl of [
    "CREATE TABLE IF NOT EXISTS contents (id TEXT PRIMARY KEY, type TEXT NOT NULL, locale TEXT NOT NULL DEFAULT 'en', translation_group TEXT NOT NULL DEFAULT '', slug TEXT, status TEXT NOT NULL DEFAULT 'draft', publish_at INTEGER, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);",
    "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'editor', created_at INTEGER NOT NULL, avatar_key TEXT, staff_role_id TEXT);",
    "CREATE TABLE IF NOT EXISTS content_revisions (id TEXT PRIMARY KEY, content_id TEXT NOT NULL REFERENCES contents(id) ON DELETE CASCADE, type TEXT NOT NULL, slug TEXT, status TEXT NOT NULL, publish_at INTEGER, data TEXT NOT NULL, actor_id TEXT REFERENCES users(id) ON DELETE SET NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, origin TEXT NOT NULL DEFAULT 'person', origin_id TEXT, origin_app TEXT);",
    "CREATE VIRTUAL TABLE IF NOT EXISTS content_fts USING fts5(content_id UNINDEXED, type_key UNINDEXED, locale UNINDEXED, title, body, tokenize = 'unicode61 remove_diacritics 2');",
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
  ]) {
    await d1().exec(ddl);
  }
});

beforeEach(async () => {
  for (const table of ["content_revisions", "contents", "content_fts", "settings", "users"]) {
    await d1().exec(`DELETE FROM ${table};`);
  }
  await d1().exec("INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('u-ann', 'ann@test.com', 'x', 'Ann', 'editor', 1), ('u-ben', 'ben@test.com', 'x', 'Ben', 'editor', 1);");
  invalidateSettingsCache();
  authState.user = { id: "u-ann" };
  provider = new CoreContentProvider(new HookBus());
  await provider.ensureType(toTypeDef("demo", CT));
});

describe("emptying a field in the editor", () => {
  it.each(Object.keys(EMPTIED))("empties %s and leaves the rest alone", async (key) => {
    const { id } = await provider.create(TYPE, FULL);
    const before = (await row(id)).data;
    const res = await call("PUT", id, formBody(before, { [key]: EMPTIED[key] }));
    expect(res.status).toBe(200);
    const { [key]: gone, ...rest } = before;
    expect(gone).toBeDefined();
    expect((await row(id)).data).toEqual(rest);
  });

  it("empties one subfield of a group, a repeater row and a block", async () => {
    const { id } = await provider.create(TYPE, FULL);
    const res = await call(
      "PUT",
      id,
      formBody((await row(id)).data, {
        hero: { heading: "Hi", size: "" },
        faqs: [{ q: "Q1", a: "" }],
        sections: [{ block: "quote", text: "T", by: "" }],
      }),
    );
    expect(res.status).toBe(200);
    expect((await row(id)).data).toMatchObject({
      hero: { heading: "Hi" },
      faqs: [{ q: "Q1" }],
      sections: [{ block: "quote", text: "T" }],
    });
    const { data } = await row(id);
    expect(data.hero).not.toHaveProperty("size");
    expect((data.faqs as object[])[0]).not.toHaveProperty("a");
    expect((data.sections as object[])[0]).not.toHaveProperty("by");
  });

  it("refuses to empty a required field and keeps the stored value", async () => {
    const { id } = await provider.create(TYPE, FULL);
    const res = await call("PUT", id, formBody((await row(id)).data, { title: "" }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "validation", fields: { title: expect.any(String) } });
    expect((await row(id)).data.title).toBe("One");
  });

  it("leaves fields alone that a caller did not send", async () => {
    const { id } = await provider.create(TYPE, FULL);
    const before = (await row(id)).data;
    expect((await call("PUT", id, { price: 9 })).status).toBe(200);
    expect((await row(id)).data).toEqual({ ...before, price: 9 });
  });

  it("does not delete a stored value the form cannot show when another field is saved", async () => {
    const { id } = await provider.create(TYPE, FULL);
    const stored = { ...(await row(id)).data, sections: [{ block: "gone", text: "keep me" }] };
    const body = formBody(stored, { summary: "new" });
    expect(body).not.toHaveProperty("sections");
    expect(body.summary).toBe("new");
  });

  it("the blog layout empties fields too, the date included", async () => {
    await provider.ensureType(
      toTypeDef("demo", {
        ...CT,
        name: "post",
        fields: [
          { key: "title", type: "text", required: true },
          { key: "excerpt", type: "text" },
          { key: "publishedAt", type: "date" },
          { key: "body", type: "richtext" },
        ] as DeclarativeField[],
      }),
    );
    const { id } = await provider.create("demo.post", {
      title: "T",
      excerpt: "E",
      publishedAt: 1_700_000_000_000,
      body: paragraph("x"),
    });
    await provider.update(
      "demo.post",
      id,
      buildBlogPayload({
        strings: { title: "T", excerpt: "", publishedAt: "" },
        body: paragraph(),
        status: "draft",
        publishAt: null,
        extraFields: [],
        extra: {},
      }),
    );
    const { data } = await row(id);
    expect(data.excerpt || undefined).toBeUndefined();
    expect(data.publishedAt || undefined).toBeUndefined();
    expect(data.body).toEqual(paragraph());
  });
});

describe("two people editing the same entry", () => {
  it("refuses the second save, writes nothing and returns the newer copy", async () => {
    const { id, updatedAt } = await provider.create(TYPE, { title: "One", summary: "old" });
    authState.user = { id: "u-ben" };
    const first = await call("PUT", id, { summary: "Ben's" }, version(updatedAt));
    expect(first.status).toBe(200);

    authState.user = { id: "u-ann" };
    const second = await call("PUT", id, { summary: "Ann's" }, version(updatedAt));
    expect(second.status).toBe(409);
    expect((await row(id)).data.summary).toBe("Ben's");
    const newer = readConflict(second.body);
    expect(newer).toMatchObject({ data: { title: "One", summary: "Ben's" }, status: "draft", changedBy: "Ben" });

    // 用新的版本號再存 = 選擇蓋過去。
    const again = await call("PUT", id, { summary: "Ann's" }, version(newer!.updatedAt!));
    expect(again.status).toBe(200);
    expect((await row(id)).data.summary).toBe("Ann's");
  });

  it("one person's own saves in a row never conflict", async () => {
    const entry = await provider.create(TYPE, { title: "One" });
    let loaded = entry.updatedAt;
    for (let i = 0; i < 5; i++) {
      const res = await call("PUT", entry.id, { summary: `v${i}` }, version(loaded));
      expect(res.status).toBe(200);
      const next = (res.body.entry as { updatedAt: number }).updatedAt;
      expect(next).toBeGreaterThan(loaded);
      loaded = next;
    }
  });

  it("lets only one of two saves through when they arrive together", async () => {
    const { id, updatedAt } = await provider.create(TYPE, { title: "One" });
    const results = await Promise.all(
      ["a", "b", "c"].map((s) => call("PUT", id, { summary: s }, version(updatedAt))),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
  });

  it("saves as before without a version, and rejects one that is not a version", async () => {
    const { id } = await provider.create(TYPE, { title: "One" });
    await call("PUT", id, { summary: "a" });
    expect((await call("PUT", id, { summary: "b" })).status).toBe(200);
    expect((await call("PUT", id, { summary: "c" }, { [ENTRY_VERSION_HEADER]: "abc" })).status).toBe(400);
    expect((await row(id)).data.summary).toBe("b");
  });

  it("throws ContentConflictError for a plugin that passes the version to the provider", async () => {
    const { id, updatedAt } = await provider.create(TYPE, { title: "One" });
    await provider.update(TYPE, id, { summary: "a" });
    await expect(
      provider.update(TYPE, id, { summary: "b" }, { expectedUpdatedAt: updatedAt }),
    ).rejects.toBeInstanceOf(ContentConflictError);
  });
});

describe("publishing by hand ends the schedule", () => {
  it("does not publish again after a scheduled entry is published early and taken down", async () => {
    const due = Date.now() + 60_000;
    const { id } = await provider.create(TYPE, { title: "One", publishAt: due });
    // 列表的批次列只送 status。
    await call("PUT", id, { status: "published" });
    expect((await row(id)).publish_at).toBeNull();
    await call("PUT", id, { status: "draft" });
    // 排程工作只挑 publish_at 有值的草稿(lib/jobs.ts publishDueJob)。
    expect(await row(id)).toMatchObject({ status: "draft", publish_at: null });
  });

  it("drops a schedule left on an entry that was published before this fix", async () => {
    const { id } = await provider.create(TYPE, { title: "One", status: "published" });
    await d1().prepare("UPDATE contents SET publish_at = 5 WHERE id = ?").bind(id).run();
    await call("PUT", id, { status: "draft" });
    expect((await row(id)).publish_at).toBeNull();
  });

  it("keeps the schedule when a scheduled draft is edited", async () => {
    const due = Date.now() + 60_000;
    const { id } = await provider.create(TYPE, { title: "One", publishAt: due });
    await call("PUT", id, { summary: "x" });
    expect((await row(id)).publish_at).toBe(due);
  });
});
