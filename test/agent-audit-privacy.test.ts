import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";

// 執行紀錄、錯誤訊息與它們的期限:記得「讀了哪一筆」,不記得裡面寫了什麼。
vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
}));

import { z } from "zod";
import { AGENT_AUDIT_KEEP_DAYS, purgeAgentLogs, recordAgentToolRun } from "../src/ext/agent-audit";
import { defineAgentTool, invokeAgentTool, type AgentToolCtx } from "../src/ext/agent-tools";
import { contentTypeAgentTools } from "../src/ext/dx/agent-tools";
import { plainCall } from "../src/ext/agent-tool-results";
import { db } from "../src/lib/db";
import { contents } from "../src/lib/schema";
import migration from "../migrations/0037_private_agent_logs.sql?raw";
import type { DeclarativeContentType } from "../src/ext/dx/manifest";

const d1 = () => (env as { DB: D1Database }).DB;
const actor = { id: "u1", email: "owner@example.com" };
const SECRET = "我的電話是 0912-345-678，請不要告訴別人";
const DAY = 24 * 60 * 60 * 1000;

const form: DeclarativeContentType = {
  name: "message",
  label: "Messages",
  fields: [{ key: "name", type: "text", label: "Name" }],
} as unknown as DeclarativeContentType;

beforeAll(async () => {
  for (const sql of [
    "CREATE TABLE IF NOT EXISTS agent_audit (id TEXT PRIMARY KEY, at INTEGER NOT NULL, user_id TEXT NOT NULL, user_email TEXT NOT NULL, tool TEXT NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL, args TEXT NOT NULL, ok INTEGER NOT NULL, result TEXT, error TEXT, app TEXT, revision_id TEXT, previous_revision_id TEXT, summary TEXT);",
    "CREATE INDEX IF NOT EXISTS agent_audit_at_desc ON agent_audit (at DESC);",
    "CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL, steps INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, stop_requested INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL);",
    "CREATE INDEX IF NOT EXISTS agent_runs_created ON agent_runs (created_at);",
    "CREATE TABLE IF NOT EXISTS agent_changes (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, set_id TEXT, user_id TEXT NOT NULL, seq INTEGER NOT NULL, created_at INTEGER NOT NULL, tool TEXT NOT NULL, args TEXT NOT NULL, risk TEXT NOT NULL, basis TEXT, state TEXT NOT NULL, decided_at INTEGER, reason TEXT, result TEXT, error TEXT);",
    "CREATE INDEX IF NOT EXISTS agent_changes_created ON agent_changes (created_at);",
  ]) await d1().exec(sql);
});
beforeEach(async () => {
  await d1().exec("DELETE FROM agent_audit;");
  await d1().exec("DELETE FROM agent_runs;");
  await d1().exec("DELETE FROM agent_changes;");
});

const only = async () => (await d1().prepare("SELECT * FROM agent_audit").first<Record<string, unknown>>())!;
const record = (entry: Partial<Parameters<typeof recordAgentToolRun>[0]>) =>
  recordAgentToolRun({ actor, toolName: "content.contact_message.get", kind: "read", source: "chat", args: {}, outcome: { ok: true, result: null }, ...entry });

describe("the activity log", () => {
  it("keeps which entry was read, not what it says", async () => {
    await record({ args: { id: "m1" }, outcome: { ok: true, result: { id: "m1", slug: null, title: SECRET, updatedAt: 5, data: { message: SECRET, id: SECRET } } } });
    const row = await only();
    expect(JSON.stringify(row)).not.toContain("0912");
    expect(JSON.parse(row.result as string)).toEqual({ id: "m1", updatedAt: 5 });
  });

  it("keeps how many and which for a list", async () => {
    const items = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, title: SECRET, values: { phone: SECRET } }));
    await record({ outcome: { ok: true, result: { items, total: 60, nextCursor: SECRET } } });
    const row = await only();
    expect(JSON.stringify(row)).not.toContain("0912");
    const kept = JSON.parse(row.result as string);
    expect(kept).toMatchObject({ total: 60, items: { count: 60 } });
    expect(kept.items.ids.slice(0, 2)).toEqual(["m0", "m1"]);
  });

  it.each([[SECRET], [[SECRET, SECRET]], [{ id: SECRET, adminUrl: `/admin/x?note=${SECRET}` }], [null], [7]])(
    "never keeps free text, whatever a tool returns (%#)",
    async (result) => {
      await record({ outcome: { ok: true, result } });
      expect(JSON.stringify(await only())).not.toContain("0912");
    },
  );

  it("does not keep what was searched for in messages, nor their titles", async () => {
    const tools = contentTypeAgentTools("contact", form, true);
    const list = tools.find((t) => t.name.endsWith(".list"))!;
    const remove = tools.find((t) => t.name.endsWith(".delete"))!;
    expect(list.privateText).toBe(true);
    await record({ privateText: list.privateText, args: { filters: [{ field: "name", is: "contains", value: SECRET }], perPage: 5 } });
    const row = await only();
    expect(JSON.stringify(row)).not.toContain("0912");
    expect(JSON.parse(row.args as string)).toEqual({ filters: [{ field: "name", is: "contains", value: "…" }], perPage: 5 });
    expect(plainCall(remove, { id: "m1" }, "en", { title: SECRET })).not.toContain("0912");
    expect(contentTypeAgentTools("blog", form, false).some((t) => t.privateText)).toBe(false);
  });
});

describe("a failed query", () => {
  it("says what failed, never the values", async () => {
    const error = await db()
      .insert(contents)
      .values({ id: "x", type: "contact.message", data: SECRET, status: "draft", createdAt: 1, updatedAt: 1 } as never)
      .then(() => null, (e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    const logged = `${error!.message}\n${error!.stack}\n${JSON.stringify({ ...error })}`;
    expect(logged).toContain("Failed query: insert into");
    expect(logged).not.toContain("0912");
  });

  it("reaches neither the assistant nor the log", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const tool = defineAgentTool({
      name: "test.fail",
      description: "Fails.",
      kind: "read",
      schema: z.object({}),
      run: () => db().insert(contents).values({ id: SECRET, type: "a.b", data: "{}" } as never),
    });
    const outcome = await invokeAgentTool(tool, { user: actor } as unknown as AgentToolCtx, {});
    expect(outcome.ok).toBe(false);
    const said = logged.mock.calls.flat().map((part) => (part instanceof Error ? `${part.message}${part.stack}` : String(part))).join("\n");
    logged.mockRestore();
    expect(JSON.stringify(outcome) + said).not.toContain("0912");
  });
});

describe("how long it is kept", () => {
  it("deletes what is past its time, and reads only that", async () => {
    const now = 1_800_000_000_000;
    const audit = d1().prepare("INSERT INTO agent_audit (id, at, user_id, user_email, tool, kind, source, args, ok) VALUES (?, ?, 'u', 'e', 't', 'read', 'chat', '{}', 1)");
    const change = d1().prepare("INSERT INTO agent_changes (id, run_id, user_id, seq, created_at, tool, args, risk, state) VALUES (?, 'r', 'u', 1, ?, 't', '{}', 'live', 'done')");
    await d1().batch([
      ...Array.from({ length: 50 }, (_, i) => audit.bind(`new${i}`, now - i * DAY)),
      ...Array.from({ length: 3 }, (_, i) => audit.bind(`old${i}`, now - (AGENT_AUDIT_KEEP_DAYS + 2 + i) * DAY)),
      change.bind("fresh", now - DAY),
      change.bind("stale", now - 9 * DAY),
    ]);
    expect(await purgeAgentLogs(now)).toBe(4);
    expect((await d1().prepare("SELECT count(*) AS n FROM agent_audit").first<{ n: number }>())!.n).toBe(50);
    expect((await d1().prepare("SELECT id FROM agent_changes").all()).results).toEqual([{ id: "fresh" }]);
    for (const [table, column] of [["agent_audit", "at"], ["agent_runs", "created_at"], ["agent_changes", "created_at"]]) {
      const plan = await d1().prepare(`EXPLAIN QUERY PLAN DELETE FROM ${table} WHERE ${column} < 5`).all<{ detail: string }>();
      expect(plan.results.map((r) => r.detail).join()).toContain("USING INDEX");
    }
  });
});

describe("migration 0037", () => {
  it("empties what was stored before, and keeps who did what", async () => {
    await d1().exec("CREATE TABLE IF NOT EXISTS content_submissions (content_id TEXT PRIMARY KEY, type TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'unread', replied_at INTEGER, updated_at INTEGER);");
    await d1().prepare("INSERT OR REPLACE INTO content_submissions (content_id, type) VALUES ('m1', 'my-form.message')").run();
    const add = d1().prepare("INSERT INTO agent_audit (id, at, user_id, user_email, tool, kind, source, args, ok, result, error, summary) VALUES (?, ?, 'u', 'e', ?, 'read', 'chat', ?, 1, ?, ?, ?)");
    const now = Date.now();
    await d1().batch([
      add.bind("get", now, "content.my__form_message.get", '{"id":"m1"}', SECRET, null, "Read Messages"),
      add.bind("list", now, "content.my__form_message.list", JSON.stringify({ q: SECRET }), SECRET, null, "List Messages"),
      add.bind("gone", now, "content.my__form_message.delete", '{"id":"m1"}', "{}", null, `Delete · ${SECRET}`),
      add.bind("fail", now, "core.settings.update", "{}", null, `Failed query: update x\nparams: ${SECRET}`, "Change settings"),
      add.bind("other", now, "content.blog_post.list", '{"perPage":5}', SECRET, null, "List Posts"),
      add.bind("old", now - 100 * DAY, "content.blog_post.list", "{}", null, null, null),
    ]);
    const sql = migration.split("\n").filter((line) => !line.startsWith("--")).join("\n");
    for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) await d1().prepare(statement).run();
    const { results } = await d1().prepare("SELECT id, args, summary, error FROM agent_audit ORDER BY id").all();
    expect(results).toEqual([
      { id: "fail", args: "{}", summary: "Change settings", error: "Failed query" },
      { id: "get", args: '{"id":"m1"}', summary: "Read Messages", error: null },
      { id: "gone", args: '{"id":"m1"}', summary: null, error: null },
      { id: "list", args: "{}", summary: "List Messages", error: null },
      { id: "other", args: '{"perPage":5}', summary: "List Posts", error: null },
    ]);
    expect(JSON.stringify((await d1().prepare("SELECT * FROM agent_audit").all()).results)).not.toContain("0912");
  });
});
