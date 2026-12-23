// 後台每天開很多次的那幾頁不掃整張表。D1 以「讀了幾列」計價(不是回傳幾列),所以這裡用真的 migrations、
// 真的程式碼產生的 SQL,加總 workerd 回報的 meta.rows_read。數字變大 = 有一條查詢又開始掃表了。
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, recordingD1, type SeenStatement } from "./fixtures/recording-d1";

const seen = vi.hoisted(() => ({ list: [] as SeenStatement[], db: null as unknown }));

vi.mock("@/lib/cf", () => ({
  getEnv: () => ({ ...(env as object), DB: seen.db }),
  getDB: () => seen.db,
  getStorage: () => undefined,
  getAI: () => undefined,
}));
vi.mock("@/ext/dx/runtime", async (original) => {
  const { CoreContentProvider } = await import("../src/ext/dx/content-provider");
  const { HookBus } = await import("../src/ext/hooks");
  const provider = new CoreContentProvider(new HookBus());
  return { ...(await original<object>()), getContentProvider: async () => provider };
});
vi.mock("@/ext/loader", () => ({ getExtRuntime: async () => ({ enabled: [], hooks: { doAction: async () => {} } }) }));

import { getWeeklyActivity } from "../src/components/admin/dashboard/widget-data";
import { queryDashboardContentSnapshot } from "../src/components/admin/dashboard/snapshot";
import { AgentToolRegistryImpl } from "../src/ext/agent-tools";
import { listAgentAudit } from "../src/ext/agent-audit";
import { listPaymentIssues } from "../src/ext/commerce-kit/payment-issues";
import { createReturnsEngine } from "../src/ext/commerce-kit/returns-engine";
import { pageSuggestions, siteSuggestions } from "../src/ext/dx/agent-suggestions";
import { CoreContentProvider } from "../src/ext/dx/content-provider";
import { buildCrudRoutes } from "../src/ext/dx/crud";
import { HookBus } from "../src/ext/hooks";
import type { ApiCtx } from "../src/ext/types";
import { db } from "../src/lib/db";
import { pruneRevisions } from "../src/lib/revisions";
import { listSubmissions } from "../src/lib/submissions";
import { shopMigrations } from "../extensions/shop/schema";

const real = () => (env as unknown as { MIGRATIONS_DB: D1Database }).MIGRATIONS_DB;
const cost = () => seen.list.reduce((n, s) => n + s.rowsRead, 0);
const run = (sql: string, ...params: unknown[]) => real().prepare(sql).bind(...params).run();

const N = 2000;
const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const TYPE = "blog.post";
const INBOX = "contact.message";
const ORDERS = "ext_shop_orders";
const POST = {
  name: "post", label: "Post", slugField: "title",
  fields: [{ key: "title", type: "text", required: true }, { key: "summary", type: "text" }],
};
const seq = (n: number) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n})`;
const provider = new CoreContentProvider(new HookBus());

beforeAll(async () => {
  seen.db = recordingD1(real(), seen.list);
  await applyMigrations(real());
  for (const m of shopMigrations) for (const sql of m.sql.split(";").map((s) => s.trim()).filter(Boolean)) await run(sql);
  // 兩年的內容,一天約三筆;最近 28 天有 28 × 2.7 筆。i 越大越新。
  for (const [type, prefix] of [[TYPE, "c"], [INBOX, "m"]]) {
    await run(
      `${seq(N)} INSERT INTO contents (id, type, locale, translation_group, slug, status, data, created_at, updated_at)
       SELECT '${prefix}' || i, '${type}', 'en', '${prefix}' || i, NULL, 'draft', '{"title":"Entry ' || i || '"}', ${NOW} - (${N} - i) * ${DAY / 3}, ${NOW} - ((i * 7919) % ${N}) FROM n`,
    );
  }
  await run(`${seq(N)} INSERT INTO agent_audit (id, at, user_id, user_email, tool, kind, source, args, ok) SELECT 'a' || i, i, 'u', 'u@site.test', 'x.y', 'read', 'chat', '{}', i % 100 <> 0 FROM n`);
  await run(
    `${seq(N)} INSERT INTO ${ORDERS} (order_no, status, lines, subtotal, total, payment_provider, customer_name, customer_email, created_at, updated_at, payment_issue)
     SELECT 'o' || i, 'completed', '[{"productId":"p","name":"茶","unitPrice":1,"qty":2}]', 1, 1, 'x', 'n', 'n@site.test', i, i, CASE WHEN i % 500 = 0 THEN 'duplicate' END FROM n`,
  );
  await run(
    `${seq(3)} INSERT INTO ext_shop_return_requests (return_no, order_no, status, lines, reason, requested_amount, customer_name, created_by, created_at, updated_at)
     SELECT 'r' || i, 'o' || i, 'requested', '[{"productId":"p","name":"茶","unitPrice":1,"qty":' || i || '}]', 'x', 1, 'n', 'u', i, i FROM n`,
  );
  await run(
    `${seq(30)} INSERT INTO content_revisions (id, content_id, type, slug, status, data, reason, created_at, origin)
     SELECT 'v' || i, 'c1', '${TYPE}', 's' || (i % 3), 'published', '{}', 'update', i, CASE WHEN i % 2 THEN 'assistant' END FROM n`,
  );
  await run(
    "INSERT INTO declarative_extensions (id, manifest, version, enabled, installed_at, updated_at) VALUES ('blog', ?, '1.0.0', 1, 1, 1)",
    JSON.stringify({ kind: "declarative", id: "blog", name: "Blog", version: "1.0.0", coreApi: "^2.0.0", contentTypes: [POST], adminPages: [{ slug: "", title: "Posts", view: "collection", contentType: "post" }] }),
  );
  await provider.ensureType({ type: TYPE, slugField: "title", fields: [{ key: "title", type: "text" }] });
});
beforeEach(() => {
  seen.list.length = 0;
});

describe("dashboard", () => {
  it("the activity chart reads the last 28 days, not every entry ever made", async () => {
    const all = (await real().prepare("SELECT count(*) AS n FROM contents WHERE created_at >= ?").bind(NOW - 14 * DAY).first<number>("n"))!;
    const trend = await getWeeklyActivity(NOW);
    expect(trend.value).toBe(all);
    expect(all).toBeGreaterThan(50);
    expect(cost()).toBeLessThan(250);
    seen.list.length = 0;
    expect((await getWeeklyActivity(NOW, [TYPE])).value).toBe(all / 2);
    expect(cost()).toBeLessThan(250);
  });

  it("the recent list reads a few rows per type", async () => {
    const { recent } = await queryDashboardContentSnapshot([{ typeKey: TYPE, titleKey: "title" }, { typeKey: INBOX, titleKey: "title" }]);
    expect(recent).toHaveLength(9);
    expect(recent.every((row, i) => i === 0 || row.updatedAt <= recent[i - 1].updatedAt)).toBe(true);
    expect(seen.list.find((s) => /order by/i.test(s.sql))!.rowsRead).toBeLessThan(100);
  });
});

describe("inbox", () => {
  it("the page does not count its messages a second time", async () => {
    const { items, total } = await listSubmissions(INBOX, { perPage: 25 });
    expect([items[0].id, items[24].id, total]).toEqual([`m${N}`, `m${N - 24}`, N]);
    // 收件匣那一頁已經有各狀態的筆數(submissionCounts)。
    seen.list.length = 0;
    expect((await listSubmissions(INBOX, { perPage: 25, total: false })).items).toHaveLength(25);
    expect(seen.list).toHaveLength(1);
  });
});

describe("orders", () => {
  it("the payment issues above the order list read only the orders with an issue", async () => {
    const rows = await listPaymentIssues({ db: db() }, ORDERS);
    expect(rows.map((r) => r.orderNo)).toEqual(["o2000", "o1500", "o1000", "o500"]);
    expect(cost()).toBeLessThan(100);
  });

  it("the check for fully returned orders reads only the orders that have a return", async () => {
    const page = Array.from({ length: 100 }, (_, i) => `o${i + 1}`);
    const engine = createReturnsEngine(seen.db as D1Database, { ordersTable: ORDERS, prefix: "ext_shop_return" });
    expect((await engine.fullyReturned(page)).sort()).toEqual(["o2", "o3"]);
    expect(seen.list).toHaveLength(1);
    expect(cost()).toBeLessThan(130);
  });
});

describe("assistant", () => {
  it("the audit log filtered on failures reads the failures", async () => {
    const page = await listAgentAudit({ ok: false, limit: 5 });
    expect(page.rows.map((r) => r.id)).toEqual(["a2000", "a1900", "a1800", "a1700", "a1600"]);
    expect(cost()).toBeLessThan(20);
    seen.list.length = 0;
    expect((await listAgentAudit({ ok: false, limit: 5, cursor: page.nextCursor! })).rows[0].id).toBe("a1500");
    expect(cost()).toBeLessThan(30);
  });

  it("opening the panel from a list counts that type once", async () => {
    const page = { path: "/admin/ext/blog", kind: "list", type: TYPE, typeLabel: "Post", inbox: false } as unknown as Parameters<typeof pageSuggestions>[0];
    const facts = new Map();
    const [forPage, forSite] = await Promise.all([
      pageSuggestions(page, "en", facts),
      siteSuggestions({ registry: new AgentToolRegistryImpl(), locale: "en", imagesWithoutAlt: async () => 0, facts }),
    ]);
    expect(forPage[0]).toContain("2000");
    expect(forSite[0]).toContain("2000");
    expect(cost()).toBeLessThan(N * 1.5);
  });
});

describe("content", () => {
  const ctx = { user: { id: "u" }, services: { providers: { get: () => provider } } } as unknown as ApiCtx;
  const options = async (query: string) => {
    const route = buildCrudRoutes("blog", POST as Parameters<typeof buildCrudRoutes>[1]).find((r) => r.path === "post/options")!;
    const res = await route.handler(new Request(`https://site.test/x?${query}`), {}, ctx);
    return ((await res.json()) as { options: { id: string }[] }).options.map((o) => o.id);
  };

  it("the relation picker reads the rows it shows and no total", async () => {
    expect(await options("limit=20")).toHaveLength(20);
    expect(cost()).toBeLessThan(60);
  });

  it("the relation picker names its chosen entries in one query, in the order asked", async () => {
    expect(await options("ids=c9,c3,nope,c7")).toEqual(["c9", "c3", "c7"]);
    expect(seen.list).toHaveLength(1);
  });

  it("pruning reads each version of the entry about once and removes the same ones as before", async () => {
    // 30 個版本:人與助理各留最新 5 筆,三個發佈過的網址各留最新一筆(都已經在那 10 筆裡)。
    expect(await pruneRevisions("c1", 5)).toBe(20);
    const left = await real().prepare("SELECT id FROM content_revisions WHERE content_id = 'c1' ORDER BY created_at").all<{ id: string }>();
    expect(left.results.map((r) => r.id)).toEqual(Array.from({ length: 10 }, (_, i) => `v${i + 21}`));
    seen.list.length = 0;
    expect(await pruneRevisions("c1", 5)).toBe(0);
    expect(cost()).toBeLessThan(25);
  });
});
