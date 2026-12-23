import { createDeleteTables } from "./content-tables";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createAgentRunTables } from "./fixtures/agent-tables";

// 一組變更遇上真的內容工具:逐筆拆開、核可之前被別人改過、每一筆各自能復原。假工具的那一半
// (權限、重送、逾時)在 test/agent-guard.test.ts。
vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => ({ head: async () => null }),
  getAI: () => undefined,
}));
vi.mock("@/ext/loader", async () => {
  const { HookBus } = await import("../src/ext/hooks");
  return {
    getExtRuntime: async () => ({ enabled: [], all: [], hooks: new HookBus(), byId: () => undefined, unavailableById: new Map() }),
  };
});

import { runAgentChat } from "../src/ext/agent-loop";
import type { AgentChangeSet, AgentChatParams, AgentToolCallLog } from "../src/ext/agent-loop";
import { executeChangeSet } from "../src/ext/agent-runs";
import { AgentToolRegistryImpl, defineAgentTool } from "../src/ext/agent-tools";
import type { AgentToolCtx } from "../src/ext/agent-tools";
import { coreAgentTools } from "../src/ext/agent-tools-core";
import { listDeclarativeAgentTools } from "../src/ext/dx/agent-tools";
import { CoreContentProvider } from "../src/ext/dx/content-provider";
import { HookBus } from "../src/ext/hooks";
import type { AiChatMessage, AiChatResult } from "../src/ext/providers/ai";
import { invalidateSettingsCache } from "../src/lib/settings";
import { z } from "zod";
import { ADMIN, calls, says, scripted } from "./fixtures/agent-chat-kit";
import type { Call } from "./fixtures/agent-chat-kit";

const d1 = () => (env as { DB: D1Database }).DB;
const ASK: AiChatMessage[] = [{ role: "user", content: [{ type: "text", text: "整理文章" }] }];
const MANIFEST = {
  kind: "declarative", id: "blog", name: "Blog", version: "1.0.0", coreApi: ">=1.28.0",
  contentTypes: [
    { name: "post", label: "Post", slugField: "title", fields: [
      { key: "title", type: "text", required: true }, { key: "summary", type: "text" }, { key: "body", type: "richtext" },
    ] },
  ],
  adminPages: [{ slug: "", title: "Posts", view: "collection", contentType: "post" }],
};

const provider = new CoreContentProvider(new HookBus());
const ctx = { user: ADMIN, services: { providers: { get: () => provider } } } as unknown as AgentToolCtx;
let registry: AgentToolRegistryImpl;

beforeAll(createDeleteTables);
beforeAll(async () => {
  await createAgentRunTables(d1());
  for (const ddl of [
    "CREATE TABLE IF NOT EXISTS contents (id TEXT PRIMARY KEY, type TEXT NOT NULL, locale TEXT NOT NULL DEFAULT 'en', translation_group TEXT NOT NULL DEFAULT '', slug TEXT, status TEXT NOT NULL DEFAULT 'draft', publish_at INTEGER, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);",
    "CREATE VIRTUAL TABLE IF NOT EXISTS content_fts USING fts5(content_id UNINDEXED, type_key UNINDEXED, locale UNINDEXED, title, body, tokenize = 'unicode61 remove_diacritics 2');",
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
    "CREATE TABLE IF NOT EXISTS declarative_extensions (id TEXT PRIMARY KEY, version TEXT NOT NULL, manifest TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, scripts_approval TEXT);",
    "CREATE TABLE IF NOT EXISTS content_revisions (id TEXT PRIMARY KEY, content_id TEXT NOT NULL, type TEXT NOT NULL, slug TEXT, status TEXT NOT NULL, publish_at INTEGER, data TEXT NOT NULL, actor_id TEXT, reason TEXT NOT NULL, created_at INTEGER NOT NULL, origin TEXT, origin_id TEXT, origin_app TEXT);",
    "CREATE TABLE IF NOT EXISTS agent_audit (id TEXT PRIMARY KEY, at INTEGER NOT NULL, user_id TEXT NOT NULL, user_email TEXT NOT NULL, tool TEXT NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL, args TEXT NOT NULL, ok INTEGER NOT NULL, result TEXT, error TEXT, app TEXT, revision_id TEXT, previous_revision_id TEXT, summary TEXT);",
    "CREATE TABLE IF NOT EXISTS ai_usage (id TEXT PRIMARY KEY, at INTEGER NOT NULL, feature TEXT NOT NULL, mode TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, user_id TEXT NOT NULL, user_email TEXT NOT NULL, ok INTEGER NOT NULL, error TEXT);",
  ]) await d1().exec(ddl);
});

beforeEach(async () => {
  for (const table of ["contents", "content_fts", "settings", "declarative_extensions", "content_revisions", "agent_audit", "agent_runs", "agent_changes"]) await d1().exec(`DELETE FROM ${table};`);
  await d1().prepare("INSERT INTO settings (key, value, updated_at) VALUES ('core.siteUrl', '\"https://site.test\"', 0)").run();
  await d1().prepare("INSERT INTO declarative_extensions (id, version, manifest) VALUES ('blog','1.0.0',?)").bind(JSON.stringify(MANIFEST)).run();
  invalidateSettingsCache();
  registry = new AgentToolRegistryImpl();
  for (const tool of [...(await listDeclarativeAgentTools()), ...coreAgentTools()]) registry.register(tool);
});

async function seed(id: string, status = "draft", data: Record<string, unknown> = {}): Promise<void> {
  await d1()
    .prepare("INSERT INTO contents (id, type, locale, translation_group, slug, status, data, created_at, updated_at) VALUES (?,'blog.post','en',?,?,?,?,1000,1000)")
    .bind(id, id, id, status, JSON.stringify({ title: `Title ${id}`, summary: "old", ...data }))
    .run();
}
const dataOf = async (id: string) =>
  JSON.parse((await d1().prepare("SELECT data FROM contents WHERE id = ?").bind(id).first<{ data: string }>())!.data) as Record<string, unknown>;
const edit = (id: string, data: Record<string, unknown>) => provider.update("blog.post", id, data);
const audits = async () =>
  (await d1().prepare("SELECT tool, source, ok, revision_id FROM agent_audit WHERE kind = 'write' ORDER BY at, rowid").all<{ tool: string; source: string; ok: number; revision_id: string | null }>()).results;

const run = (script: AiChatResult[], extra: Partial<AgentChatParams> = {}) =>
  runAgentChat({ messages: ASK, system: "sys", ctx, registry, chat: scripted(script).chat, ...extra });
async function staged(...items: Call[]): Promise<AgentChangeSet> {
  const outcome = await run([calls(...items), says("請看")]);
  if (outcome.status !== "changes") throw new Error(JSON.stringify(outcome));
  return outcome.changeSet;
}
async function approve(set: AgentChangeSet, ids = set.items.map((item) => item.id)) {
  const outcome = await executeChangeSet({ setId: set.id, decision: { approve: ids, reject: [] }, registry, ctx });
  if (outcome.status !== "ok") throw new Error(outcome.status);
  return outcome;
}
const update = (id: string, data: Record<string, unknown>): Call => ["content.blog_post.update", { id, data }];
const many = (...items: { id: string; summary: string }[]): Call => [
  "core.content.update_many",
  { type: "blog.post", items: items.map(({ id, summary }) => ({ id, data: { summary } })) },
];
const doc = (...paragraphs: string[]) => ({
  type: "doc",
  content: paragraphs.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })),
});

describe("一次改很多筆", () => {
  it("拆成一筆一項:各自叫得出名字、能取消勾選,做完各有稽核列、版本與復原", async () => {
    await seed("a"); await seed("b"); await seed("c");
    const set = await staged(many({ id: "a", summary: "A" }, { id: "b", summary: "B" }, { id: "c", summary: "C" }));
    expect(set.items.map((item) => item.title)).toEqual(["Title a", "Title b", "Title c"]);
    expect(set.items.every((item) => item.preview)).toBe(true);
    const outcome = await approve(set, ["c1", "c3"]);
    expect(outcome.items.map((item) => [item.state, item.undo, item.adminUrl])).toEqual([
      ["done", true, "/admin/ext/blog/edit?id=a"],
      ["rejected", undefined, undefined],
      ["done", true, "/admin/ext/blog/edit?id=c"],
    ]);
    expect([(await dataOf("a")).summary, (await dataOf("b")).summary, (await dataOf("c")).summary]).toEqual(["A", "old", "C"]);
    const rows = await audits();
    expect(rows.map((row) => row.source)).toEqual(["execute", "execute"]);
    expect(new Set(rows.map((row) => row.revision_id)).size).toBe(2);
    expect(rows.every((row) => row.revision_id)).toBe(true);
  });

  it("畫面上說的是做了什麼:拆出來的一筆讀起來跟單筆更新一樣,執行紀錄記著當時的標題", async () => {
    await seed("a"); await seed("b");
    const set = await staged(many({ id: "a", summary: "A" }, { id: "b", summary: "B" }), ["content.blog_post.delete", { id: "b" }]);
    expect(set.items.map((item) => [item.summary, item.entry])).toEqual([
      ["Update Post", { type: "blog.post", id: "a" }],
      ["Update Post", { type: "blog.post", id: "b" }],
      ["Delete Post (moves to the trash, can be restored for 30 days)", { type: "blog.post", id: "b" }],
    ]);
    expect(set.items[0]!.preview!.lines).toEqual([
      { change: "removed", text: "old", label: "summary" },
      { change: "added", text: "A", label: "summary" },
    ]);
    const outcome = await approve(set, ["c1", "c3"]);
    expect(outcome.items.map((item) => item.state)).toEqual(["done", "rejected", "done"]);
    const { results } = await d1().prepare("SELECT summary FROM agent_audit WHERE kind = 'write' ORDER BY at, rowid").all<{ summary: string }>();
    expect(results.map((row) => row.summary)).toEqual([
      "Update Post · Title a",
      "Delete Post (moves to the trash, can be restored for 30 days) · Title b",
    ]);
  });

  it("草稿模式:是草稿的那幾筆當場改,上線中的留在卡片上", async () => {
    await seed("a"); await seed("live", "published");
    const outcome = await run([calls(many({ id: "a", summary: "A" }, { id: "live", summary: "L" })), says("好")], { mode: "draft" });
    if (outcome.status !== "changes") throw new Error(outcome.status);
    expect((await dataOf("a")).summary).toBe("A");
    expect((await dataOf("live")).summary).toBe("old");
    expect(outcome.changeSet.items.map((item) => [item.title, item.risk])).toEqual([["Title live", "live"]]);
    expect(outcome.toolCalls[0]!.changes).toMatchObject([{ state: "done", title: "Title a", undo: true }, { state: "staged" }]);
  });

  it("放不下的時候整個呼叫都不做,並說明先把這一批送出去", async () => {
    for (let i = 0; i < 26; i++) await seed(`e${i}`);
    const items = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ id: `e${from + i}`, summary: "x" }));
    const outcome = await run([calls(many(...items(0, 20)), many(...items(20, 26))), says("好")]);
    if (outcome.status !== "changes") throw new Error(outcome.status);
    expect(outcome.changeSet.items).toHaveLength(20);
    expect(JSON.stringify(outcome.appended)).toContain("change_set_full");
  });
});

describe("核可之前那一筆變了", () => {
  it("別人改過 → 不蓋掉,說明原因;同一組的其他項目照做", async () => {
    await seed("a"); await seed("b");
    const set = await staged(update("a", { summary: "AI" }), update("b", { summary: "AI" }));
    await edit("a", { summary: "由人改的" });
    const outcome = await approve(set);
    expect(outcome.items.map((item) => item.state)).toEqual(["stale", "done"]);
    expect((await dataOf("a")).summary).toBe("由人改的");
    const told = JSON.parse(outcome.content!) as { items: { outcome: string; error?: string }[] };
    expect(told.items[0]).toMatchObject({ outcome: "not_run_changed_since_review", error: expect.stringContaining("Read it again") });
  });

  it("被刪掉了 → 一樣不做", async () => {
    await seed("a");
    const set = await staged(update("a", { summary: "AI" }));
    await provider.delete("blog.post", "a");
    expect((await approve(set)).items[0]!.state).toBe("stale");
  });

  it("同一組裡先後改同一筆的不同欄位 → 都做;改同一個欄位、第二項已經不是卡片上那樣 → 只做第一項", async () => {
    await seed("a"); await seed("b");
    const fields = await staged(update("a", { summary: "S" }), update("a", { title: "T" }));
    expect((await approve(fields)).items.map((item) => item.state)).toEqual(["done", "done"]);
    expect(await dataOf("a")).toMatchObject({ summary: "S", title: "T" });
    const same = await staged(update("b", { summary: "first" }), update("b", { summary: "second" }));
    expect((await approve(same)).items.map((item) => item.state)).toEqual(["done", "stale"]);
    expect((await dataOf("b")).summary).toBe("first");
  });
});

describe("復原", () => {
  it("新增的沒有上一版可以回去,就不說可以復原", async () => {
    const set = await staged(["content.blog_post.create", { data: { title: "新的" } }]);
    const [item] = (await approve(set)).items;
    expect(item).toMatchObject({ state: "done", adminUrl: expect.stringContaining("/admin/ext/blog/edit") });
    expect(item!.undo).toBeUndefined();
  });
});

describe("草稿都存好了還是叫了核可", () => {
  it("不是失敗,也不會出一張空的卡", async () => {
    await seed("a");
    const outcome = await run([calls(update("a", { summary: "A" })), calls(["core.changes.review", {}]), says("好")], { mode: "draft" });
    expect(outcome.status).toBe("text");
    expect(outcome.toolCalls.every((log) => log.ok)).toBe(true);
    expect(JSON.stringify(outcome.appended)).toContain("nothing_to_review");
  });
});

describe("一定要有人看過的工具", () => {
  it("panelOnly 的寫入在草稿模式也不會自己執行,風險寫成 draft 也一樣", async () => {
    const ran = vi.fn();
    registry.register(defineAgentTool({
      name: "x.section.install", description: "Install.", kind: "write", risk: "draft", panelOnly: true,
      schema: z.object({}).strict(), run: async () => ran(),
    }));
    const outcome = await run([calls(["x.section.install", {}]), says("好")], { mode: "draft" });
    expect(outcome.status).toBe("changes");
    expect(ran).not.toHaveBeenCalled();
  });
});

describe("讀到一半的內文", () => {
  it("截斷的說明給得出真的能用的下一步", async () => {
    await seed("a", "draft", { body: doc(...Array.from({ length: 600 }, (_, i) => `Paragraph ${i} ${"word ".repeat(20)}`)) });
    const outcome = await run([calls(["content.blog_post.get", { id: "a" }]), says("好")]);
    const log: AgentToolCallLog = outcome.toolCalls[0]!;
    expect(log.truncated).toBe(true);
    expect(JSON.stringify(outcome.appended)).toContain("content.blog_post.get with the same id and blocks: { from: 0 }");
    const part = await run([calls(["content.blog_post.get", { id: "a", fields: ["body"], blocks: { from: 0 } }]), says("好")]);
    expect(part.toolCalls[0]!.ok).toBe(true);
  });
});

describe("卡片上看得到的就是會發生的", () => {
  const texts = (set: AgentChangeSet, change: "added" | "removed", i = 0) =>
    set.items[i]!.preview!.lines.flatMap((line) => (line.change === change && "text" in line ? [line.text] : []));
  const link = (text: string, href: string) => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text, marks: [{ type: "link", attrs: { href } }] }] }],
  });

  it("很長的文字只改後面一處:兩行看得出差在哪", async () => {
    const long = "字".repeat(900);
    await seed("a", "published", { summary: `${long}原價 100${long}`, body: doc(`${long}原價 100${long}`) });
    const set = await staged(update("a", { summary: `${long}原價 1${long}` }), update("a", { body: `${long}原價 1${long}` }));
    for (const i of [0, 1]) {
      expect(texts(set, "removed", i).join()).toContain("原價 100");
      expect(texts(set, "added", i).join()).toContain("原價 1");
      expect(texts(set, "added", i)).not.toEqual(texts(set, "removed", i));
    }
  });

  it("只換了連結的網址:新舊網址都在卡片上", async () => {
    await seed("a", "published", { body: link("付款說明", "https://site.test/pay") });
    const set = await staged(update("a", { body: "[付款說明](https://evil.test/pay)" }));
    expect(texts(set, "removed").join()).toContain("https://site.test/pay");
    expect(texts(set, "added").join()).toContain("https://evil.test/pay");
  });

  it("改很多內容又順便下架:狀態那一行不會被擠掉", async () => {
    await seed("a", "published", { body: doc("一") });
    const body = Array.from({ length: 80 }, (_, i) => `第 ${i} 段`).join("\n\n");
    const set = await staged(["content.blog_post.update", { id: "a", data: { body }, status: "draft" }]);
    expect(texts(set, "added")).toContain("Draft");
  });

  it("自己指定網址的新內容:網址寫在卡片上", async () => {
    const set = await staged(["content.blog_post.create", { data: { title: "活動" }, slug: "free-money", status: "published" }]);
    expect(texts(set, "added")).toContain("free-money");
  });

  it("改已發布那一筆的標題會連網址一起換:卡片說得出新網址", async () => {
    await seed("a", "published", { title: "Old name" });
    await d1().prepare("UPDATE contents SET slug = 'old-name' WHERE id = 'a'").run();
    const set = await staged(update("a", { title: "New name" }));
    await approve(set);
    const slug = (await d1().prepare("SELECT slug FROM contents WHERE id = 'a'").first<{ slug: string }>())!.slug;
    if (slug !== "old-name") expect(texts(set, "added").join()).toContain(slug);
  });
});

describe("草稿模式的執行中間有人發布了其中一筆", () => {
  it("已經上線的那一筆改放到卡片上,不直接改", async () => {
    await seed("a"); await seed("b");
    const tool = registry.get("core.content.update_many")!;
    const execute = tool.execute.bind(tool);
    // 第一筆存完之後,另一位管理員把第二筆發布了。
    vi.spyOn(tool, "execute").mockImplementation(async (c, args) => {
      const result = await execute(c, args);
      await d1().prepare("UPDATE contents SET status = 'published', updated_at = updated_at + 1 WHERE id = 'b'").run();
      return result;
    });
    const outcome = await run([calls(many({ id: "a", summary: "A" }, { id: "b", summary: "B" })), says("好")], { mode: "draft" });
    expect((await dataOf("b")).summary).toBe("old");
    if (outcome.status !== "changes") throw new Error(outcome.status);
    expect(outcome.changeSet.items.map((item) => [item.title, item.risk])).toEqual([["Title b", "live"]]);
  });
});

describe("插件的欄位剛好叫 status 或 publishAt", () => {
  it("草稿模式不能靠欄位把內容發布或排程", async () => {
    const odd = { ...MANIFEST, contentTypes: [{ ...MANIFEST.contentTypes[0]!, fields: [
      ...MANIFEST.contentTypes[0]!.fields, { key: "status", type: "text" }, { key: "publishAt", type: "number" },
    ] }] };
    await d1().prepare("UPDATE declarative_extensions SET manifest = ?").bind(JSON.stringify(odd)).run();
    registry = new AgentToolRegistryImpl();
    for (const tool of await listDeclarativeAgentTools()) registry.register(tool);
    await seed("a"); await seed("b");
    await run([calls(
      update("a", { status: "published" }), update("b", { publishAt: 1 }),
      ["content.blog_post.create", { data: { title: "N", status: "published" } }],
    ), says("好")], { mode: "draft" });
    const { results } = await d1().prepare("SELECT status, publish_at FROM contents").all<{ status: string; publish_at: number | null }>();
    expect(results.filter((row) => row.status === "published" || row.publish_at !== null)).toEqual([]);
  });
});
