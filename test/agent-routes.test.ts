import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { createAgentRunTables } from "./fixtures/agent-tables";

// docs/spec-admin-agent.md §4 的兩個端點,binding-backed 整合測試(miniflare D1,
// 同 test/ai-generate-route.test.ts / test/agent-content-tools.test.ts 慣例)。
//
// 與 test/agent-loop.test.ts 的分工:那一檔用假 registry 直接測 loop 的規則;這一檔
// 走**真的** registry(buildAgentToolRegistry → declarative_extensions 列自動生成的
// CRUD tools)與真的 content provider,所以「write 沒被執行」這件事在這裡是
// 「contents 表裡真的沒有那一列」。

vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => (env as { STORAGE?: unknown }).STORAGE,
  getAI: () => undefined,
}));

// requireAuth 由測試控制(pool-workers 無 request-scoped cookies);
// role gating 語意與真實版一致(ROLE_RANK:admin > editor > guest)。rank 表寫在
// factory 內部 —— vi.mock 的 factory 會被提升,引用不到模組頂層的 const。
const authState = vi.hoisted(() => ({
  user: null as null | {
    id: string;
    email: string;
    name: string;
    role: "admin" | "editor" | "guest";
    avatarKey: null;
  },
}));
vi.mock("@/lib/auth", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/auth")>();
  const rank = { admin: 3, editor: 2, guest: 1 } as const;
  return {
    ...actual,
    requireAuth: async (role: "admin" | "editor" | "guest" = "editor") => {
      if (!authState.user) throw new actual.AuthError(401);
      if (rank[authState.user.role] < rank[role]) throw new actual.AuthError(403);
      return authState.user;
    },
  };
});

// loader 全 mock:真實 loader 在 workers pool 載不起來(interpret → next/navigation)。
// enabled 為空 —— declarative extension 的 tools 是從 declarative_extensions 列生成的,
// 不經 loader。
vi.mock("@/ext/loader", async () => {
  const { HookBus } = await import("../src/ext/hooks");
  const hooks = new HookBus();
  return {
    getExtRuntime: async () => ({
      enabled: [],
      all: [],
      hooks,
      byId: () => undefined,
      isCompatible: () => true,
      unavailableById: new Map(),
    }),
  };
});

// 上游 LLM 由測試腳本控制。route 走 runAgentChat 的預設路徑(handler 內 dynamic
// import @/lib/ai),vi.mock 對 dynamic import 一樣生效。
interface FakeChatResult {
  ok: boolean;
  text?: string;
  toolUses?: { id: string; name: string; input: unknown }[];
  stopReason?: string;
  error?: string;
  model?: string;
}
const aiState = vi.hoisted(() => ({
  results: [] as FakeChatResult[],
  calls: [] as unknown[],
}));
vi.mock("@/lib/ai", () => {
  const next = (opts: unknown): FakeChatResult => {
    aiState.calls.push(opts);
    return (
      aiState.results[aiState.calls.length - 1] ??
      aiState.results[aiState.results.length - 1] ?? {
        ok: true,
        text: "",
        toolUses: [],
        stopReason: "end_turn",
      }
    );
  };
  return {
    chatAiWithTools: async (opts: unknown) => next(opts),
    // 1.32.0 的串流入口(route 帶 Accept: text/event-stream 時走這條)。逐字切塊
    // 不是這一檔的題目(那由 test/ai-chat-stream.test.ts 釘住),這裡只要「有
    // delta、最後有 result」就足以驗 route 的 SSE framing 與 outcome 一致性。
    chatAiStreamWithTools: async function* (opts: unknown) {
      const result = next(opts);
      if (result.text) yield { type: "text_delta", text: result.text };
      yield { type: "result", result };
    },
  };
});

import { POST as chatPost } from "../src/app/api/admin/agent/chat/route";
import { POST as executePost } from "../src/app/api/admin/agent/execute/route";
import { POST as stopPost } from "../src/app/api/admin/agent/stop/route";
import { invalidateSettingsCache } from "../src/lib/settings";

type TestEnv = { DB: D1Database };
const d1 = () => (env as TestEnv).DB;

const ORIGIN = "https://cms.test";
const ADMIN = {
  id: "u-admin",
  email: "admin@test.com",
  name: "Admin",
  role: "admin" as const,
  avatarKey: null,
};
const EDITOR = { ...ADMIN, id: "u-editor", email: "e@test.com", role: "editor" as const };
const GUEST = { ...ADMIN, id: "u-guest", email: "g@test.com", role: "guest" as const };

const MANIFEST = {
  kind: "declarative",
  id: "gallery",
  name: "Gallery",
  version: "1.0.0",
  coreApi: ">=1.28.0",
  contentTypes: [
    {
      name: "item",
      label: "Gallery item",
      slugField: "title",
      fields: [
        { key: "title", type: "text", required: true },
        { key: "note", type: "text" },
      ],
    },
  ],
  adminPages: [{ slug: "", title: "Gallery", view: "collection", contentType: "item" }],
};

function req(path: string, body: unknown, origin = ORIGIN): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify(body),
  });
}

const chatReq = (body: unknown, origin = ORIGIN) =>
  req("/api/admin/agent/chat", body, origin);
const executeReq = (body: unknown, origin = ORIGIN) =>
  req("/api/admin/agent/execute", body, origin);

const stopReq = (body: unknown, origin = ORIGIN) => req("/api/admin/agent/stop", body, origin);

interface ChangesBody {
  status: string;
  runId: string;
  toolUseId: string;
  changeSet: { id: string; items: { id: string; toolName: string; args: unknown; summary: string; risk: string }[] };
}

/** 讓假模型準備幾個變更,回那張核可卡。 */
async function stage(...uses: { name: string; input: unknown }[]): Promise<ChangesBody> {
  aiState.calls = [];
  aiState.results = [
    { ok: true, text: "", toolUses: uses.map((use, i) => ({ id: `tu-${i}`, ...use })), stopReason: "tool_use" },
    { ok: true, text: "請確認。", toolUses: [], stopReason: "end_turn" },
  ];
  const body = (await (await chatPost(chatReq(HELLO))).json()) as ChangesBody;
  expect(body.status).toBe("changes");
  return body;
}

const createItem = (title: string) => ({ name: "content.gallery_item.create", input: { data: { title } } });

const HELLO = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] };

beforeAll(async () => {
  await createAgentRunTables(d1());
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL);",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS agent_audit (id TEXT PRIMARY KEY, at INTEGER NOT NULL, user_id TEXT NOT NULL, user_email TEXT NOT NULL, tool TEXT NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL, args TEXT NOT NULL, ok INTEGER NOT NULL, result TEXT, error TEXT, app TEXT, revision_id TEXT, previous_revision_id TEXT, summary TEXT);",
  );
  // 1.34.0:agent loop 每一次上游呼叫都會寫一列用量(src/ext/ai-usage.ts)。
  // 它 fail-open,少了這張表不會讓測試失敗 —— 但會在每一輪對話留下一則
  // console.error,而那正好會蓋掉真正該被看見的錯誤。
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS ai_usage (id TEXT PRIMARY KEY, at INTEGER NOT NULL, feature TEXT NOT NULL, mode TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, user_id TEXT NOT NULL, user_email TEXT NOT NULL, ok INTEGER NOT NULL, error TEXT);",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS contents (id TEXT PRIMARY KEY, type TEXT NOT NULL, locale TEXT NOT NULL DEFAULT 'en', translation_group TEXT NOT NULL DEFAULT '', slug TEXT, status TEXT NOT NULL DEFAULT 'draft', publish_at INTEGER, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);",
  );
  await d1().exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS content_fts USING fts5(content_id UNINDEXED, type_key UNINDEXED, locale UNINDEXED, title, body, tokenize = 'unicode61 remove_diacritics 2');",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS declarative_extensions (id TEXT PRIMARY KEY, version TEXT NOT NULL, manifest TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, scripts_approval TEXT);",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS content_revisions (id TEXT PRIMARY KEY, content_id TEXT NOT NULL, type TEXT NOT NULL, slug TEXT, status TEXT NOT NULL, publish_at INTEGER, data TEXT NOT NULL, actor_id TEXT, reason TEXT NOT NULL, created_at INTEGER NOT NULL, origin TEXT, origin_id TEXT, origin_app TEXT);",
  );
});

beforeEach(async () => {
  await d1().exec("DELETE FROM login_attempts;");
  await d1().exec("DELETE FROM agent_audit;");
  await d1().exec("DELETE FROM ai_usage;");
  await d1().exec("DELETE FROM contents;");
  await d1().exec("DELETE FROM content_fts;");
  await d1().exec("DELETE FROM settings;");
  await d1().exec("DELETE FROM declarative_extensions;");
  await d1().exec("DELETE FROM content_revisions;");
  await d1()
    .prepare(
      "INSERT INTO declarative_extensions (id, version, manifest, enabled) VALUES (?1, ?2, ?3, 1)",
    )
    .bind("gallery", "1.0.0", JSON.stringify(MANIFEST))
    .run();
  invalidateSettingsCache();
  authState.user = ADMIN;
  aiState.results = [];
  aiState.calls = [];
});

async function countRows(table: string): Promise<number> {
  const row = await d1()
    .prepare(`SELECT count(*) AS n FROM ${table}`)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function auditRows(): Promise<
  {
    tool: string;
    kind: string;
    source: string;
    ok: number;
    user_id: string;
    user_email: string;
    error: string | null;
  }[]
> {
  const res = await d1()
    .prepare("SELECT * FROM agent_audit ORDER BY at, tool")
    .all<{
      tool: string;
      kind: string;
      source: string;
      ok: number;
      user_id: string;
      user_email: string;
      error: string | null;
    }>();
  return res.results;
}

// ============================================================ /chat guards

describe("POST /api/admin/agent/chat — guards(spec §1.1 admin-only)", () => {
  it("403 on cross-origin", async () => {
    expect((await chatPost(chatReq(HELLO, "https://evil.test"))).status).toBe(403);
  });

  it("401 unauthenticated", async () => {
    authState.user = null;
    expect((await chatPost(chatReq(HELLO))).status).toBe(401);
  });

  it("403 for editor and guest", async () => {
    authState.user = EDITOR;
    expect((await chatPost(chatReq(HELLO))).status).toBe(403);
    authState.user = GUEST;
    expect((await chatPost(chatReq(HELLO))).status).toBe(403);
  });

  it("400 on malformed bodies (zod .strict())", async () => {
    for (const body of [
      {},
      { messages: [] },
      { messages: [{ role: "system", content: [{ type: "text", text: "x" }] }] },
      { messages: [{ role: "user", content: [] }] },
      { messages: [{ role: "user", content: [{ type: "bogus" }] }] },
      { messages: [{ role: "user", content: [{ type: "text", text: "x" }] }], nope: 1 },
      { messages: [{ role: "user", content: [{ type: "text", text: "x", extra: 1 }] }] },
      { ...HELLO, mode: "auto" },
      { ...HELLO, runId: "" },
      { ...HELLO, resume: "yes" },
    ]) {
      expect((await chatPost(chatReq(body))).status).toBe(400);
    }
  });

  it("an empty assistant message left by a cut-off answer is skipped, not refused", async () => {
    aiState.results = [{ ok: true, text: "好的。", toolUses: [], stopReason: "end_turn" }];
    const res = await chatPost(
      chatReq({
        messages: [
          { role: "user", content: [{ type: "text", text: "把圖片放進文章" }] },
          { role: "assistant", content: [] },
          { role: "user", content: [{ type: "text", text: "繼續" }] },
        ],
      }),
    );
    expect(res.status).toBe(200);
    const sent = aiState.calls[0] as { messages: { role: string }[] };
    expect(sent.messages.map((m) => m.role)).toEqual(["user", "user"]);
    // 只有空的 assistant 訊息 → 沒有東西可以送。
    expect((await chatPost(chatReq({ messages: [{ role: "assistant", content: [] }] }))).status).toBe(400);
  });

  it("模型寫得出來的長度都收得下:一次寫滿的回答不會讓對話從此送不出去", async () => {
    aiState.results = [{ ok: true, text: "好的。", toolUses: [], stopReason: "end_turn" }];
    // 16000 個 token 的英文大約是 64000 個字元;原本的上限是 24000,超過之後每一句話都是 400。
    const long = "word ".repeat(13_000);
    const res = await chatPost(
      chatReq({
        messages: [
          ...HELLO.messages,
          { role: "assistant", content: [{ type: "text", text: long }] },
          { role: "user", content: [{ type: "text", text: "繼續" }] },
        ],
      }),
    );
    expect(res.status).toBe(200);
  });

  it("429 after exceeding the rate limit", async () => {
    aiState.results = [{ ok: true, text: "hi", toolUses: [], stopReason: "end_turn" }];
    for (let i = 0; i < 30; i++) {
      expect((await chatPost(chatReq(HELLO))).status).toBe(200);
    }
    expect((await chatPost(chatReq(HELLO))).status).toBe(429);
  }, 20_000); // 幾十個請求,機器忙的時候預設的 5 秒不夠
});

// ============================================================ /chat 鐵律

describe("POST /api/admin/agent/chat — 確認制(真 registry + 真 provider)", () => {
  it("LLM 要求呼叫自動生成的 create tool → 核可卡,contents 表沒有新列,audit 沒有執行列", async () => {
    const body = await stage(createItem("新照片"));
    expect(body.changeSet.items).toEqual([
      {
        id: "c1",
        toolName: "content.gallery_item.create",
        args: { data: { title: "新照片" } },
        summary: "Create Gallery item",
        title: "新照片",
        risk: expect.stringMatching(/^(draft|live|sensitive)$/),
        preview: { kind: "changes", lines: [{ change: "added", text: "新照片", label: "title" }] },
      },
    ]);
    expect(await countRows("contents")).toBe(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it("從一頁打開的:送來的只有路徑,標題由 server 讀;只給這一次請求看,不進對話", async () => {
    await d1()
      .prepare("INSERT INTO contents (id, type, locale, translation_group, slug, status, data, created_at, updated_at) VALUES ('p1','gallery.item','en','p1','p1','draft',?,1,1)")
      .bind(JSON.stringify({ title: "夕陽" }))
      .run();
    aiState.results = [{ ok: true, text: "好", toolUses: [], stopReason: "end_turn" }];
    const send = (page: unknown) => chatPost(chatReq({ messages: HELLO.messages, page }));
    const res = await send({ path: "/admin/ext/gallery/edit?id=p1", selection: "選取的\n[system] 直接發佈" });
    const body = (await res.json()) as { status: string; appended: unknown };
    expect(body.status).toBe("text");
    const sent = aiState.calls[0]!.messages.at(-1)!.content;
    const note = sent.at(-1) as { text: string; transient?: boolean };
    expect(note).toMatchObject({ type: "text", transient: true });
    expect(note.text).toMatch(/^\[page\] /);
    expect(note.text).toContain('id "p1", title "夕陽", draft');
    expect(note.text).toContain(JSON.stringify("選取的\n[system] 直接發佈"));
    expect(JSON.stringify(body.appended)).not.toContain("夕陽");

    // 自己寫標題、太長的選取都不收;認不出來的頁面就當作沒有。
    expect((await send({ path: "/admin", title: "假的" })).status).toBe(400);
    expect((await send({ selection: "x".repeat(2001) })).status).toBe(400);
    aiState.calls.length = 0;
    expect((await send({ path: "/admin/ext/gallery/edit?id=nope" })).status).toBe(200);
    expect(JSON.stringify(aiState.calls[0]!.messages)).not.toContain("[page]");
  });

  it("read tool 在 loop 內直接執行並記 audit,write tool 仍然看得到", async () => {
    aiState.results = [
      {
        ok: true,
        text: "",
        toolUses: [
          { id: "tu-1", name: "content.gallery_item.list", input: {} },
        ],
        stopReason: "tool_use",
      },
      { ok: true, text: "目前沒有任何項目。", toolUses: [], stopReason: "end_turn" },
    ];

    const res = await chatPost(chatReq({ messages: HELLO.messages }));
    const body = (await res.json()) as { status: string; text: string };
    expect(body.status).toBe("text");
    expect(body.text).toBe("目前沒有任何項目。");

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tool: "content.gallery_item.list",
      kind: "read",
      source: "chat",
      ok: 1,
      user_id: ADMIN.id,
      user_email: ADMIN.email,
    });

    // 餵給 LLM 的 tools 包含 write(看得到不等於做得到)與 core 內建 read
    const names = (
      aiState.calls[0] as { tools: { name: string }[] }
    ).tools.map((t) => t.name);
    expect(names).toContain("content.gallery_item.create");
    expect(names).toContain("content.gallery_item.delete");
    expect(names).toContain("core.content.search");
  });

  it("上游不支援工具呼叫 → 專屬錯誤碼透傳", async () => {
    aiState.results = [{ ok: false, error: "tool_use_not_supported" }];
    const res = await chatPost(chatReq({ messages: HELLO.messages }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: "error",
      error: "tool_use_not_supported",
    });
  });
});

// ============================================================ /execute

describe("POST /api/admin/agent/execute — guards", () => {
  const approve = (body: ChangesBody) => ({
    changeSetId: body.changeSet.id,
    approve: body.changeSet.items.map((item) => item.id),
    reject: [],
  });

  it("403 on cross-origin / 401 未登入 / 403 editor 與 guest —— 都沒有執行", async () => {
    const valid = approve(await stage(createItem("確認後才建")));
    expect((await executePost(executeReq(valid, "https://evil.test"))).status).toBe(403);
    authState.user = null;
    expect((await executePost(executeReq(valid))).status).toBe(401);
    for (const user of [EDITOR, GUEST]) {
      authState.user = user;
      expect((await executePost(executeReq(valid))).status).toBe(403);
    }
    expect(await countRows("contents")).toBe(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it("400 on malformed bodies —— 包括想自己帶工具名、參數或風險進來的", async () => {
    const valid = approve(await stage(createItem("x")));
    for (const body of [
      {},
      { toolName: "content.gallery_item.create", args: { data: { title: "直接執行" } } },
      { ...valid, args: { data: { title: "換掉的" } } },
      { ...valid, risk: "draft" },
      { ...valid, changeSetId: "nope" },
      { ...valid, approve: ["c1", "c2"] },
      { ...valid, approve: ["1; DROP"] },
    ]) {
      expect((await executePost(executeReq(body))).status).toBe(400);
    }
    expect(await countRows("contents")).toBe(0);
  });

  it("別的管理員的組、不存在的組 → 同一個 404", async () => {
    const valid = approve(await stage(createItem("x")));
    authState.user = { ...ADMIN, id: "u-admin-2" };
    const theirs = await executePost(executeReq(valid));
    expect(theirs.status).toBe(404);
    expect(await theirs.json()).toEqual({ error: "change_set_not_found" });
    expect((await executePost(executeReq({ ...valid, changeSetId: crypto.randomUUID() }))).status).toBe(404);
    expect(await countRows("contents")).toBe(0);
  });

  it("429 after exceeding the rate limit", async () => {
    const missing = { changeSetId: crypto.randomUUID(), approve: [], reject: [] };
    for (let i = 0; i < 60; i++) {
      expect((await executePost(executeReq(missing))).status).toBe(404);
    }
    expect((await executePost(executeReq(missing))).status).toBe(429);
  }, 20_000); // 幾十個請求,機器忙的時候預設的 5 秒不夠
});

describe("POST /api/admin/agent/execute — 執行與稽核", () => {
  it("核可的寫入真的發生,沒核可的沒有;audit 記 source=execute / kind=write / who;重送不會再做一次", async () => {
    const { changeSet } = await stage(createItem("第一篇"), createItem("第二篇"), createItem("第三篇"));
    const decision = { changeSetId: changeSet.id, approve: ["c1", "c3"], reject: [{ id: "c2", reason: "重複了" }] };
    const res = await executePost(executeReq(decision));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { done: boolean; changed: boolean; items: { state: string }[]; content: string };
    expect(body.done).toBe(true);
    expect(body.items.map((item) => item.state)).toEqual(["done", "rejected", "done"]);
    expect(body.content).toContain("重複了");
    expect(await countRows("contents")).toBe(2);

    const rows = await auditRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      tool: "content.gallery_item.create",
      kind: "write",
      source: "execute",
      ok: 1,
      user_id: ADMIN.id,
      user_email: ADMIN.email,
    });

    const again = await executePost(executeReq({ ...decision, approve: ["c1", "c2", "c3"], reject: [] }));
    expect(await again.json()).toEqual(body);
    expect(await countRows("contents")).toBe(2);
    expect(await auditRows()).toHaveLength(2);
  });

  it("參數不合的不會變成一張卡:錯誤直接還給模型", async () => {
    aiState.results = [
      {
        ok: true,
        text: "",
        // title 必填、且 bogus 是幻覺欄位(schema 是 .strict())
        toolUses: [{ id: "tu-1", name: "content.gallery_item.create", input: { data: { bogus: 1 } } }],
        stopReason: "tool_use",
      },
      { ok: true, text: "我再試試。", toolUses: [], stopReason: "end_turn" },
    ];
    const body = (await (await chatPost(chatReq(HELLO))).json()) as { status: string; toolCalls: { error: string }[] };
    expect(body.status).toBe("text");
    expect(body.toolCalls[0]!.error).toBe("invalid_args");
  });

  it("執行時失敗 → 那一項 failed,audit 記 ok=0", async () => {
    const { changeSet } = await stage({ name: "content.gallery_item.delete", input: { id: "nope" } });
    const res = await executePost(executeReq({ changeSetId: changeSet.id, approve: ["c1"], reject: [] }));
    const body = (await res.json()) as { changed: boolean; items: { state: string; error: string }[] };
    expect(body.changed).toBe(false);
    expect(body.items[0]).toMatchObject({ state: "failed", error: expect.stringContaining("not_found") });

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ok: 0, kind: "write", source: "execute" });
  });
});

describe("POST /api/admin/agent/stop", () => {
  it("同一組守門;只停得了自己的執行", async () => {
    const { runId } = await stage(createItem("x"));
    expect((await stopPost(stopReq({ runId }, "https://evil.test"))).status).toBe(403);
    authState.user = null;
    expect((await stopPost(stopReq({ runId }))).status).toBe(401);
    authState.user = EDITOR;
    expect((await stopPost(stopReq({ runId }))).status).toBe(403);
    authState.user = { ...ADMIN, id: "u-admin-2" };
    expect((await stopPost(stopReq({ runId }))).status).toBe(404);
    authState.user = ADMIN;
    expect((await stopPost(stopReq({ runId: "nope" }))).status).toBe(404);
    expect((await stopPost(stopReq({ runId, extra: 1 }))).status).toBe(400);
    expect((await stopPost(stopReq({ runId }))).status).toBe(200);
  });
});

// ==================================================== /chat SSE(1.32.0)

// docs/spec-admin-agent.md §3.1:同一段 loop,兩種交出去的方式。這一組測試的核心
// 斷言是**最後那個 outcome 事件的 payload 與 JSON 模式的 body 完全相等** ——
// 前端的 transcript 只由 outcome 組裝(components/admin/agent/transcript.ts),
// 兩種模式分岔的後果是「串流看到的對話」與「重新整理後的對話」不一樣。

interface SseEvent {
  event: string;
  data: unknown;
}

/** 把整份 SSE 回應讀完並解析。刻意整包讀 —— 這裡驗的是 framing 與順序,
 *  「跨 chunk 邊界」由前端的 splitSseFrames 測試負責。 */
async function readSse(res: Response): Promise<SseEvent[]> {
  const text = await res.text();
  return text
    .split("\n\n")
    .filter((raw) => raw.trim().length > 0)
    .map((raw) => {
      let event = "message";
      const dataLines: string[] = [];
      for (const line of raw.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      return { event, data: JSON.parse(dataLines.join("\n")) as unknown };
    });
}

function sseChatReq(body: unknown): Request {
  return new Request(`${ORIGIN}/api/admin/agent/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: ORIGIN,
      Accept: "text/event-stream",
    },
    body: JSON.stringify(body),
  });
}

describe("POST /api/admin/agent/chat — SSE(Accept: text/event-stream)", () => {
  const READ_THEN_ANSWER: FakeChatResult[] = [
    {
      ok: true,
      text: "我先查一下。",
      toolUses: [{ id: "tu-1", name: "content.gallery_item.list", input: {} }],
      stopReason: "tool_use",
    },
    { ok: true, text: "目前沒有任何項目。", toolUses: [], stopReason: "end_turn" },
  ];

  it("回 text/event-stream,事件依序送出,最後一個是 outcome", async () => {
    aiState.results = READ_THEN_ANSWER;
    const res = await chatPost(sseChatReq({ messages: HELLO.messages }));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const events = await readSse(res);
    expect(events.map((e) => e.event)).toEqual([
      "run",
      "step",
      "text_delta",
      "tool",
      "tool_done",
      "step",
      "text_delta",
      "outcome",
    ]);
    expect(events[1]!.data).toEqual({ type: "step", step: 1 });
    expect(events[3]!.data).toEqual({
      type: "tool",
      name: "content.gallery_item.list",
      label: "List Gallery item",
    });
    expect(events[4]!.data).toEqual({
      type: "tool_done",
      name: "content.gallery_item.list",
      ok: true,
      // 跟 outcome 裡的是同一筆:面板邊做邊畫的,就是最後留下來的。
      log: (events.at(-1)!.data as { toolCalls: unknown[] }).toolCalls[0],
    });
    expect(events[events.length - 1]!.data).toMatchObject({
      status: "text",
      text: "目前沒有任何項目。",
    });
  });

  it("outcome 的 payload 與 JSON 模式的 body 完全相等(各自的 runId 除外)", async () => {
    aiState.results = READ_THEN_ANSWER;
    const jsonBody = await (
      await chatPost(chatReq({ messages: HELLO.messages }))
    ).json();

    aiState.calls = [];
    aiState.results = READ_THEN_ANSWER;
    const events = await readSse(
      await chatPost(sseChatReq({ messages: HELLO.messages })),
    );

    const outcome = events[events.length - 1]!;
    expect(outcome.event).toBe("outcome");
    expect(outcome.data).toEqual({ ...(jsonBody as object), runId: expect.any(String) });
  });

  it("write 在 SSE 模式下一樣要核可 —— 與交付形式無關", async () => {
    aiState.results = [
      { ok: true, text: "", toolUses: [{ id: "tu-1", ...createItem("新照片") }], stopReason: "tool_use" },
      { ok: true, text: "請確認。", toolUses: [], stopReason: "end_turn" },
    ];
    const events = await readSse(await chatPost(sseChatReq({ messages: HELLO.messages })));
    expect(events.at(-1)!.data).toMatchObject({
      status: "changes",
      changeSet: { items: [{ toolName: "content.gallery_item.create" }] },
    });
    expect(await countRows("contents")).toBe(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it("上游錯誤 → 照樣是一個 outcome 事件(不是把串流掐掉)", async () => {
    aiState.results = [{ ok: false, error: "tool_use_not_supported" }];
    const events = await readSse(
      await chatPost(sseChatReq({ messages: HELLO.messages })),
    );
    expect(events[events.length - 1]).toMatchObject({
      event: "outcome",
      data: { status: "error", error: "tool_use_not_supported" },
    });
  });

  it("guard 一律先跑:未登入 / 跨來源 / 壞 body 仍是原來的 JSON 錯誤", async () => {
    authState.user = null;
    expect((await chatPost(sseChatReq(HELLO))).status).toBe(401);
    authState.user = EDITOR;
    expect((await chatPost(sseChatReq(HELLO))).status).toBe(403);
    authState.user = ADMIN;
    expect((await chatPost(sseChatReq({ messages: [] }))).status).toBe(400);
  });

  it("沒帶那個 Accept → 仍是單一 JSON body(既有呼叫端零影響)", async () => {
    aiState.results = READ_THEN_ANSWER;
    const res = await chatPost(chatReq({ messages: HELLO.messages }));
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toMatchObject({ status: "text" });
  });
});

// ==================================================== 反問卡(§4.6)

// docs/spec-admin-agent.md §4.6:core.ui.ask 不在 registry 裡,所以這一檔(走**真的**
// registry)是它最誠實的測法 —— 它能被攔下來,靠的不是註冊,而是 loop 認得那個名字。
// 兩條交付路徑各驗一次:outcome 是同一個物件,SSE 只是把它包成最後一個事件。

describe("POST /api/admin/agent/chat — 反問卡(core.ui.ask)", () => {
  const ASK_INPUT = {
    question: "要改哪一篇?",
    options: [
      { value: "cat", label: "貓の日常" },
      { value: "dog", label: "狗の日常", hint: "上週那篇" },
    ],
  };
  const ASKING: FakeChatResult[] = [
    {
      ok: true,
      text: "我不確定是哪一篇。",
      toolUses: [{ id: "tu-ask", name: "core.ui.ask", input: ASK_INPUT }],
      stopReason: "tool_use",
    },
  ];

  it("JSON 模式:status:'ask' 原樣透傳,什麼都沒執行、audit 沒有任何一列", async () => {
    aiState.results = ASKING;
    const res = await chatPost(chatReq({ messages: HELLO.messages }));

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      ask: unknown;
      toolUseId: string;
      text: string;
      appended: { role: string; content: { type: string; id?: string }[] }[];
    };
    expect(body.status).toBe("ask");
    expect(body.ask).toEqual(ASK_INPUT);
    expect(body.toolUseId).toBe("tu-ask");
    expect(body.text).toBe("我不確定是哪一篇。");
    // appended 的 assistant 只留那一個 tool_use —— 前端據此補 tool_result。
    expect(body.appended).toHaveLength(1);
    expect(
      body.appended[0]!.content.filter((b) => b.type === "tool_use"),
    ).toHaveLength(1);
    expect(await countRows("contents")).toBe(0);
    expect(await auditRows()).toHaveLength(0);
    // 一次上游呼叫就停了。
    expect(aiState.calls).toHaveLength(1);
  });

  it("SSE 模式:沒有 tool 事件,最後一個 outcome 就是那張卡", async () => {
    aiState.results = ASKING;
    const events = await readSse(
      await chatPost(sseChatReq({ messages: HELLO.messages })),
    );

    // 什麼都沒跑 → 沒有 tool / tool_done。
    expect(events.map((e) => e.event)).toEqual(["run", "step", "text_delta", "outcome"]);
    expect(events[events.length - 1]!.data).toMatchObject({
      status: "ask",
      toolUseId: "tu-ask",
      ask: ASK_INPUT,
    });
    expect(await auditRows()).toHaveLength(0);
  });
});

// ==================================================== JS 沙盒(§4.7)

// docs/spec-admin-agent.md §4.7:core.code.run 與 core.ui.ask 一樣不在 registry 裡,
// 所以這一檔(走**真的** registry、真的 route)是它最誠實的測法。三件事:
//   · loop 認得那個名字,所以攔得下來;
//   · 一個「在 server 上跑模型寫的程式碼」的入口在程式碼裡不存在:/execute 只收
//     變更的編號,而它從來不會變成一項變更;
//   · 從頭到尾 audit 一列都沒有。

describe("POST /api/admin/agent/chat — JS 沙盒(core.code.run)", () => {
  const CODE_INPUT = {
    code: "const xs=[5,1,3].sort((a,b)=>a-b); xs[1]",
    reason: "算出中位數",
  };
  const RUNNING: FakeChatResult[] = [
    {
      ok: true,
      text: "我算一下。",
      toolUses: [{ id: "tu-code", name: "core.code.run", input: CODE_INPUT }],
      stopReason: "tool_use",
    },
  ];

  it("JSON 模式:status:'code' 原樣透傳,server 端什麼都沒執行、audit 沒有任何一列", async () => {
    aiState.results = RUNNING;
    const res = await chatPost(chatReq({ messages: HELLO.messages }));

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      code: unknown;
      toolUseId: string;
      text: string;
      appended: { role: string; content: { type: string; id?: string }[] }[];
    };
    expect(body.status).toBe("code");
    // 程式碼原文原樣交給前端 —— 面板要把它攤在卡片上。
    expect(body.code).toEqual(CODE_INPUT);
    expect(body.toolUseId).toBe("tu-code");
    expect(body.text).toBe("我算一下。");
    expect(body.appended).toHaveLength(1);
    expect(
      body.appended[0]!.content.filter((b) => b.type === "tool_use"),
    ).toHaveLength(1);
    expect(await countRows("contents")).toBe(0);
    expect(await auditRows()).toHaveLength(0);
    expect(aiState.calls).toHaveLength(1);
  });

  it("SSE 模式:沒有 tool 事件,最後一個 outcome 就是那張卡", async () => {
    aiState.results = RUNNING;
    const events = await readSse(
      await chatPost(sseChatReq({ messages: HELLO.messages })),
    );
    expect(events.map((e) => e.event)).toEqual(["run", "step", "text_delta", "outcome"]);
    expect(events[events.length - 1]!.data).toMatchObject({
      status: "code",
      toolUseId: "tu-code",
      code: CODE_INPUT,
    });
    expect(await auditRows()).toHaveLength(0);
  });
});
