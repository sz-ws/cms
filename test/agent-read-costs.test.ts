// 助理的一組變更:準備與核可各要幾趟資料庫。Free plan 一個請求最多 50 個 D1 查詢,超過就連「這一項失敗了」都
// 寫不進去 —— 那一項停在 running,整組卡住兩分鐘,然後被標成「可能做了、可能沒做」。這裡用真的 migrations、
// 真的內容工具,把第 51 個查詢擋下來。
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, recordingD1, type SeenStatement } from "./fixtures/recording-d1";

const seen = vi.hoisted(() => ({ list: [] as SeenStatement[], db: null as unknown }));

vi.mock("@/lib/cf", () => ({
  getEnv: () => ({ ...(env as object), DB: seen.db }),
  getDB: () => seen.db,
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
import { executeChangeSet } from "../src/ext/agent-runs";
import { AgentToolRegistryImpl } from "../src/ext/agent-tools";
import type { AgentToolCtx } from "../src/ext/agent-tools";
import { coreAgentTools } from "../src/ext/agent-tools-core";
import { CoreContentProvider } from "../src/ext/dx/content-provider";
import { HookBus } from "../src/ext/hooks";
import { runInRequestScope } from "../src/lib/request-scope";
import { ADMIN, calls, says, scripted } from "./fixtures/agent-chat-kit";

const real = () => (env as unknown as { MIGRATIONS_DB: D1Database }).MIGRATIONS_DB;
const FREE_PLAN_QUERIES = 50;
/** 端點自己要的:登入、頻率限制、版本戳、插件清單。 */
const ROUTE_QUERIES = 5;
const ITEMS = 10;
let trips = 0;
let limit = Infinity;

const MANIFEST = {
  kind: "declarative", id: "blog", name: "Blog", version: "1.0.0", coreApi: "^2.0.0",
  contentTypes: [{ name: "post", label: "Post", slugField: "title", fields: [{ key: "title", type: "text", required: true }, { key: "summary", type: "text" }] }],
  adminPages: [{ slug: "", title: "Posts", view: "collection", contentType: "post" }],
};
const provider = new CoreContentProvider(new HookBus());
const ctx = { user: ADMIN, services: { providers: { get: () => provider } } } as unknown as AgentToolCtx;
const registry = new AgentToolRegistryImpl();

/** 一個請求:自己的請求範圍(同 custom-worker.ts),查詢數從端點用掉的那幾個算起。 */
function request<T>(run: () => Promise<T>): Promise<T> {
  seen.list.length = 0;
  trips = ROUTE_QUERIES;
  return runInRequestScope(run);
}

/** 讀內容表讀了幾列:照 id 找,不隨這個型別有幾筆而變(下面種了 500 筆不相干的)。 */
const contentRows = () => seen.list.filter((s) => /^select .* from "contents"/i.test(s.sql)).reduce((n, s) => n + s.rowsRead, 0);

beforeAll(async () => {
  seen.db = recordingD1(real(), seen.list, () => {
    if (++trips > limit) throw new Error("D1_ERROR: Too many API requests by single worker invocation.");
  });
  await applyMigrations(real());
  await real().prepare("INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, 'x', 'Admin', 'admin', 1)").bind(ADMIN.id, ADMIN.email).run();
  await real()
    .prepare("INSERT INTO declarative_extensions (id, manifest, version, enabled, installed_at, updated_at) VALUES ('blog', ?, '1.0.0', 1, 1, 1)")
    .bind(JSON.stringify(MANIFEST))
    .run();
  for (const tool of coreAgentTools()) registry.register(tool);
});

beforeEach(async () => {
  limit = Infinity;
  for (const table of ["contents", "content_revisions", "agent_changes", "agent_runs", "agent_audit"]) await real().prepare(`DELETE FROM ${table}`).run();
  const old = Date.now() - 86_400_000;
  const n = (max: number) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${max})`;
  await real()
    .prepare(`${n(ITEMS)} INSERT INTO contents (id, type, locale, translation_group, slug, status, data, created_at, updated_at) SELECT 'p' || i, 'blog.post', 'en', 'p' || i, 'p' || i, 'published', '{"title":"P' || i || '"}', 1, ${old} FROM n`)
    .run();
  await real()
    .prepare(`${n(500)} INSERT INTO contents (id, type, locale, translation_group, slug, status, data, created_at, updated_at) SELECT 'z' || i, 'blog.post', 'en', 'z' || i, 'z' || i, 'draft', '{"title":"Z"}', 1, 1 FROM n`)
    .run();
  // 每一筆都有 20 個版本,最新的不是現在的樣子:執行時要補一筆、寫一筆、修剪兩筆。
  await real()
    .prepare(`${n(ITEMS * 20)} INSERT INTO content_revisions (id, content_id, type, slug, status, data, reason, created_at, origin) SELECT 'v' || i, 'p' || (1 + i % ${ITEMS}), 'blog.post', NULL, 'draft', '{}', 'update', i, 'assistant' FROM n`)
    .run();
});

/** 助理一次改十筆,送出確認卡。 */
async function propose() {
  const input = { type: "blog.post", items: Array.from({ length: ITEMS }, (_, i) => ({ id: `p${i + 1}`, data: { summary: `New ${i + 1}` } })) };
  const outcome = await request(() =>
    runAgentChat({
      chat: scripted([calls(["core.content.update_many", input]), says("Please review")]).chat,
      registry, ctx, system: "sys",
      messages: [{ role: "user", content: [{ type: "text", text: "Fill in the summaries" }] }],
    }),
  );
  if (outcome.status !== "changes") throw new Error(JSON.stringify(outcome).slice(0, 500));
  return outcome.changeSet;
}

describe("ten changes in one card", () => {
  it("preparing the card does not ask the database once per entry", async () => {
    const set = await propose();
    expect(set.items).toHaveLength(ITEMS);
    expect(set.items.map((item) => [item.title, item.risk, item.preview?.lines.length])).toEqual(
      Array.from({ length: ITEMS }, (_, i) => [`P${i + 1}`, "live", 1]),
    );
    expect(trips).toBeLessThan(40);
    expect(contentRows()).toBeLessThan(ITEMS * 20);
  });

  it("every request that carries them out stays within the 50 queries of the Free plan", async () => {
    const set = await propose();
    limit = FREE_PLAN_QUERIES;
    let requests = 0;
    for (;;) {
      const outcome = await request(() =>
        executeChangeSet({ setId: set.id, decision: { approve: set.items.map((i) => i.id), reject: [] }, registry, ctx }),
      );
      requests += 1;
      if (outcome.status !== "ok") throw new Error(outcome.status);
      expect(trips).toBeLessThanOrEqual(FREE_PLAN_QUERIES);
      expect(contentRows()).toBeLessThan(40);
      // 進行中的請求之間不留下 running 的項目。
      expect(outcome.items.filter((item) => item.state === "running")).toEqual([]);
      if (outcome.done) {
        expect(outcome.items.map((item) => item.state)).toEqual(Array(ITEMS).fill("done"));
        break;
      }
      expect(requests).toBeLessThan(ITEMS);
    }
    const saved = await real().prepare("SELECT count(*) AS n FROM contents WHERE json_extract(data, '$.summary') LIKE 'New %'").first<number>("n");
    expect(saved).toBe(ITEMS);
    // 每一筆:補一筆寫入前的、寫一筆新的,助理的版本留 20 筆,補的那一筆算人的。
    expect(await real().prepare("SELECT count(*) AS n FROM content_revisions WHERE content_id = 'p1'").first<number>("n")).toBe(21);
  });
});
