import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createDeleteTables } from "./content-tables";

// migrations/0028:版本記得是誰寫的(人、後台助理、哪一條 AI 連線),AI 的寫入可以復原,
// 舊網址找得到現在的網址。binding-backed(miniflare D1),同 test/revisions.test.ts。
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
  const hooks = new HookBus();
  return {
    getExtRuntime: async () => ({ enabled: [], all: [], hooks, byId: () => undefined, isCompatible: () => true }),
  };
});
vi.mock("@/lib/public-cache", () => ({ publicContentChanged: () => {} }));

import { invokeAgentTool, type AgentToolCtx } from "../src/ext/agent-tools";
import { listAgentAudit, recordAgentToolRun } from "../src/ext/agent-audit";
import { contentTypeAgentTools } from "../src/ext/dx/agent-tools";
import { CoreContentProvider } from "../src/ext/dx/content-provider";
import { buildCrudRoutes } from "../src/ext/dx/crud";
import type { DeclarativeContentType } from "../src/ext/dx/manifest";
import { HookBus } from "../src/ext/hooks";
import type { ApiCtx } from "../src/ext/types";
import { currentAddress } from "../src/lib/forwarding-address";
import { runDueJobs } from "../src/lib/jobs";
import { restoreRevision } from "../src/lib/revision-restore";
import { captureRevision, listRevisions, REVISION_ADDRESS_CAP } from "../src/lib/revisions";
import { invalidateSettingsCache, setSettings } from "../src/lib/settings";
import type { WriteOrigin } from "../src/lib/write-origin";

const d1 = () => (env as { DB: D1Database }).DB;
const TYPE = "blog.post";
const CT: DeclarativeContentType = {
  name: "post",
  label: "Post",
  slugField: "title",
  fields: [
    { key: "title", type: "text" },
    { key: "body", type: "text" },
  ],
};
const DEF = {
  type: TYPE,
  slugField: "title",
  fields: [
    { key: "title", type: "text" as const },
    { key: "body", type: "text" as const },
  ],
};
const ALICE = { id: "u-alice", email: "alice@test.com", name: "Alice", role: "admin" as const, avatarKey: null };

const TABLES = [
  "CREATE TABLE IF NOT EXISTS contents (id TEXT PRIMARY KEY, type TEXT NOT NULL, locale TEXT NOT NULL DEFAULT 'en', translation_group TEXT NOT NULL DEFAULT '', slug TEXT, status TEXT NOT NULL DEFAULT 'draft', publish_at INTEGER, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);",
  "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'editor', created_at INTEGER NOT NULL, avatar_key TEXT, staff_role_id TEXT);",
  "CREATE TABLE IF NOT EXISTS content_revisions (id TEXT PRIMARY KEY, content_id TEXT NOT NULL REFERENCES contents(id) ON DELETE CASCADE, type TEXT NOT NULL, slug TEXT, status TEXT NOT NULL, publish_at INTEGER, data TEXT NOT NULL, actor_id TEXT REFERENCES users(id) ON DELETE SET NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, origin TEXT, origin_id TEXT, origin_app TEXT);",
  "CREATE VIRTUAL TABLE IF NOT EXISTS content_fts USING fts5(content_id UNINDEXED, type_key UNINDEXED, locale UNINDEXED, title, body, tokenize = 'unicode61 remove_diacritics 2');",
  "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
  "CREATE TABLE IF NOT EXISTS agent_audit (id TEXT PRIMARY KEY, at INTEGER NOT NULL, user_id TEXT NOT NULL, user_email TEXT NOT NULL, tool TEXT NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL, args TEXT NOT NULL, ok INTEGER NOT NULL, result TEXT, error TEXT, app TEXT, revision_id TEXT, previous_revision_id TEXT, summary TEXT);",
  "CREATE TABLE IF NOT EXISTS content_submissions (content_id TEXT PRIMARY KEY, type TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'unread', replied_at INTEGER, updated_at INTEGER NOT NULL);",
  "CREATE TABLE IF NOT EXISTS heartbeats (key TEXT PRIMARY KEY, at INTEGER NOT NULL);",
];

let provider: CoreContentProvider;

beforeAll(async () => {
  for (const sql of TABLES) await d1().exec(sql);
});
beforeAll(createDeleteTables);

beforeEach(async () => {
  for (const table of ["agent_audit", "content_revisions", "contents", "content_fts", "users", "settings"]) {
    await d1().exec(`DELETE FROM ${table};`);
  }
  invalidateSettingsCache();
  await d1()
    .prepare("INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, 'x', ?, 'admin', 1)")
    .bind(ALICE.id, ALICE.email, ALICE.name)
    .run();
  authState.user = ALICE;
  provider = new CoreContentProvider(new HookBus());
  await provider.ensureType(DEF);
});

const ctx = () => ({ user: ALICE, services: { providers: { get: () => provider } } }) as unknown as AgentToolCtx;

const APP_ONE: WriteOrigin = { kind: "mcp", connectionId: "grant-1", app: "App One" };
const APP_TWO: WriteOrigin = { kind: "mcp", connectionId: "grant-2", app: "App Two" };

/** 助理(或一條連線)執行一次 tool,並照端點的做法寫稽核。回 outcome。 */
async function runTool(leaf: string, args: unknown, origin?: WriteOrigin) {
  const tool = contentTypeAgentTools("blog", CT).find((t) => t.name === `content.blog_post.${leaf}`)!;
  // 權杖請求沒有 session cookie。
  if (origin?.kind === "mcp") authState.user = null;
  const outcome = await invokeAgentTool(tool, ctx(), args, origin);
  authState.user = ALICE;
  await recordAgentToolRun({
    actor: ALICE,
    toolName: tool.name,
    kind: tool.kind,
    source: origin?.kind === "mcp" ? "mcp" : "execute",
    args,
    outcome,
  });
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome;
}

async function bodies(id: string): Promise<unknown[]> {
  const res = await d1()
    .prepare("SELECT data FROM content_revisions WHERE content_id = ? ORDER BY created_at DESC, id DESC")
    .bind(id)
    .all<{ data: string }>();
  return res.results.map((r) => (JSON.parse(r.data) as { body?: unknown }).body);
}

describe("版本記得是誰寫的", () => {
  it("助理的修改不會蓋掉同一位管理員剛存的版本", async () => {
    const entry = await provider.create(TYPE, { title: "A", body: "one" });
    await provider.update(TYPE, entry.id, { body: "HUMAN" });
    await runTool("update", { id: entry.id, data: { body: "AGENT" } });
    expect(await bodies(entry.id)).toEqual(["AGENT", "HUMAN", "one"]);

    // 人接著存,也不會併進助理那一筆。
    await provider.update(TYPE, entry.id, { body: "HUMAN 2" });
    expect(await bodies(entry.id)).toEqual(["HUMAN 2", "AGENT", "HUMAN", "one"]);
    const list = await listRevisions(entry.id);
    expect(list.map((r) => r.origin)).toEqual(["person", "assistant", "person", "person"]);
  });

  it("AI 連線的寫入記下真正的使用者與 App;兩條連線不合併", async () => {
    const entry = await provider.create(TYPE, { title: "A", body: "one" });
    await runTool("update", { id: entry.id, data: { body: "x" } }, APP_ONE);
    await runTool("update", { id: entry.id, data: { body: "y" } }, APP_TWO);
    const list = await listRevisions(entry.id);
    expect(list.map((r) => [r.origin, r.originApp, r.actorName])).toEqual([
      ["mcp", "App Two", "Alice"],
      ["mcp", "App One", "Alice"],
      ["person", null, "Alice"],
    ]);
    const ids = await d1().prepare("SELECT origin_id FROM content_revisions WHERE origin = 'mcp' ORDER BY origin_id").all();
    expect(ids.results).toEqual([{ origin_id: "grant-1" }, { origin_id: "grant-2" }]);
  });

  it("助理連續改很多次,也擠不掉人的版本", async () => {
    await setSettings({ "core.revisions.keep": 3 });
    const entry = await provider.create(TYPE, { title: "A", body: "one" });
    await provider.update(TYPE, entry.id, { body: "HUMAN" });
    for (let i = 0; i < 8; i++) await runTool("update", { id: entry.id, data: { body: `agent ${i}` } });
    expect(await bodies(entry.id)).toEqual(["agent 7", "agent 6", "agent 5", "HUMAN", "one"]);
  });
});

describe("復原 AI 的寫入", () => {
  const restoreRoute = () =>
    buildCrudRoutes("blog", CT).find((r) => r.path === "post/:id/revisions/:revId/restore")!;

  async function undo(row: Awaited<ReturnType<typeof listAgentAudit>>["rows"][number]): Promise<Response> {
    const u = row.undo!;
    return restoreRoute().handler(
      new Request(`https://cms.test/api/ext/blog/post/x/revisions/y/restore?onlyIfLatest=${u.revisionId}`, { method: "POST" }),
      { id: u.contentId, revId: u.previousRevisionId },
      { user: ALICE, services: { providers: { get: () => provider } } } as unknown as ApiCtx,
    );
  }

  it("寫入回傳版本 id,稽核列記下它,復原回到寫入前的樣子", async () => {
    const entry = await provider.create(TYPE, { title: "A", body: "one" });
    await provider.update(TYPE, entry.id, { body: "HUMAN" });
    const outcome = await runTool("update", { id: entry.id, data: { body: "AGENT" } });
    const revisionId = (outcome.result as { revisionId?: string }).revisionId;
    expect(revisionId).toBe((await listRevisions(entry.id))[0].id);

    const row = (await listAgentAudit()).rows[0];
    expect(row.undo).toMatchObject({ extId: "blog", typeName: "post", contentId: entry.id, revisionId, changedSince: false });
    const res = await undo(row);
    expect(res.status).toBe(200);
    expect((await provider.get(TYPE, entry.id))?.data.body).toBe("HUMAN");
    const top = (await listRevisions(entry.id))[0];
    expect([top.reason, top.origin, top.actorName]).toEqual(["restore", "person", "Alice"]);

    // 已經復原過:再按一次不會動到任何東西。
    expect((await undo(row)).status).toBe(409);
    expect((await listAgentAudit()).rows[0].undo?.changedSince).toBe(true);
  });

  it("寫入之後有人改過就拒絕,人的修改留著", async () => {
    const entry = await provider.create(TYPE, { title: "A", body: "one" });
    await runTool("update", { id: entry.id, data: { body: "AGENT" } });
    const row = (await listAgentAudit()).rows[0];
    await provider.update(TYPE, entry.id, { body: "HUMAN" });
    const res = await undo(row);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "changed_since" });
    expect((await provider.get(TYPE, entry.id))?.data.body).toBe("HUMAN");
  });

  it("沒留下版本的修改(版本紀錄關著時存的)也算改過", async () => {
    const entry = await provider.create(TYPE, { title: "A", body: "one" });
    await runTool("update", { id: entry.id, data: { body: "AGENT" } });
    const row = (await listAgentAudit()).rows[0];
    await setSettings({ "core.revisions.keep": 0 });
    await provider.update(TYPE, entry.id, { body: "HUMAN" });
    expect((await undo(row)).status).toBe(409);
  });

  it("連續兩次助理寫入各有一筆:只能復原最後那次,而且只退一步", async () => {
    const entry = await provider.create(TYPE, { title: "A", body: "one" });
    await runTool("update", { id: entry.id, data: { body: "AGENT 1" } });
    await runTool("update", { id: entry.id, data: { body: "AGENT 2" } });
    const [second, first] = (await listAgentAudit()).rows;
    expect((await undo(first)).status).toBe(409);
    expect((await undo(second)).status).toBe(200);
    expect((await provider.get(TYPE, entry.id))?.data.body).toBe("AGENT 1");
  });

  it("排程發佈之後助理才改:復原回到已發佈的樣子,不會變回草稿", async () => {
    const entry = await provider.create(TYPE, { title: "A", body: "one", publishAt: Date.now() - 1_000 });
    await runDueJobs(Date.now());
    expect((await provider.get(TYPE, entry.id))?.status).toBe("published");
    await runTool("update", { id: entry.id, data: { body: "AGENT" } });
    expect((await undo((await listAgentAudit()).rows[0])).status).toBe(200);
    expect(await provider.get(TYPE, entry.id)).toMatchObject({ status: "published", data: { body: "one" } });
  });

  it("建立與刪除沒有可退回的版本,不提供復原", async () => {
    const created = await runTool("create", { data: { title: "New" } });
    const id = (created.result as { id: string }).id;
    expect((created.result as { revisionId?: string }).revisionId).toBeTruthy();
    expect((await listAgentAudit()).rows[0].undo).toBeNull();
    await runTool("delete", { id });
    expect((await listAgentAudit()).rows[0].undo).toBeNull();
  });
});

describe("還原不會自己發佈、不會拿錯網址", () => {
  it("還原帶著舊排程的草稿:排程不回來,之後的排程不會把它發佈", async () => {
    await setSettings({ "core.revisions.coalesceMs": 0 });
    for (const publishAt of [Date.now() - 86_400_000, Date.now() + 86_400_000]) {
      const entry = await provider.create(TYPE, { title: "Launch", body: "embargoed", publishAt });
      await provider.update(TYPE, entry.id, { body: "not yet", publishAt: null });
      const first = (await listRevisions(entry.id)).slice(-1)[0];
      const result = await restoreRevision(entry.id, first.id, { actorId: ALICE.id });
      expect(result).toMatchObject({ status: "draft", publishAt: null });
      await runDueJobs(Date.now() + 2 * 86_400_000);
      expect(await provider.get(TYPE, entry.id)).toMatchObject({ status: "draft", data: { body: "embargoed" } });
    }
  });

  it("還原只帶回內容:線上的文章還原成草稿時的版本仍在線上,目前的排程也照舊", async () => {
    await setSettings({ "core.revisions.coalesceMs": 0 });
    const live = await provider.create(TYPE, { title: "Live", body: "draft text" });
    await provider.update(TYPE, live.id, { status: "published", body: "live text" });
    await restoreRevision(live.id, (await listRevisions(live.id)).slice(-1)[0].id, {});
    expect(await provider.get(TYPE, live.id)).toMatchObject({ status: "published", data: { body: "draft text" } });

    const publishAt = Date.now() + 86_400_000;
    const planned = await provider.create(TYPE, { title: "Launch", body: "one", publishAt });
    await provider.update(TYPE, planned.id, { body: "two" });
    const result = await restoreRevision(planned.id, (await listRevisions(planned.id)).slice(-1)[0].id, {});
    expect(result).toMatchObject({ status: "draft", publishAt, data: { body: "one" } });
  });

  it("復原助理的「下架」會重新上線;復原助理的「發佈」不留下已過期的排程", async () => {
    const live = await provider.create(TYPE, { title: "Live", status: "published" });
    await runTool("update", { id: live.id, data: {}, status: "draft" });
    let row = (await listAgentAudit()).rows[0];
    await restoreRevision(live.id, row.undo!.previousRevisionId, { onlyIfLatest: row.undo!.revisionId });
    expect((await provider.get(TYPE, live.id))?.status).toBe("published");

    const planned = await provider.create(TYPE, { title: "Planned", publishAt: Date.now() + 1_000 });
    await runTool("update", { id: planned.id, data: {}, status: "published" });
    row = (await listAgentAudit()).rows.find((r) => r.undo?.contentId === planned.id)!;
    const later = Date.now() + 5_000;
    const result = await restoreRevision(planned.id, row.undo!.previousRevisionId, {
      onlyIfLatest: row.undo!.revisionId,
      now: later,
    });
    expect(result).toMatchObject({ status: "draft", publishAt: null });
  });

  it("翻譯共用同一個 slug 不算佔用(slug 在同型別同語言內才唯一)", async () => {
    await setSettings({ "core.revisions.coalesceMs": 0 });
    const en = await provider.create(TYPE, { title: "About", locale: "en" });
    await provider.create(TYPE, { title: "About", locale: "fr" });
    await provider.update(TYPE, en.id, { title: "Company" });
    const first = (await listRevisions(en.id)).slice(-1)[0];
    const result = await restoreRevision(en.id, first.id, {});
    expect([result.slugKept, result.slug]).toEqual([false, "about"]);
  });
});

describe("舊網址", () => {
  it("改名兩次(合併視窗內),兩個舊網址都指到現在的網址", async () => {
    const entry = await provider.create(TYPE, { title: "One", status: "published" });
    await provider.update(TYPE, entry.id, { title: "Two" });
    await provider.update(TYPE, entry.id, { title: "Three" });
    expect(await currentAddress(TYPE, "one")).toBe("three");
    expect(await currentAddress(TYPE, "two")).toBe("three");
    expect(await currentAddress(TYPE, "three")).toBeNull(); // 現在的網址不轉
    expect(await currentAddress(TYPE, "never")).toBeNull();
    expect(await currentAddress("blog.other", "one")).toBeNull();
  });

  it("排程發佈過的項目改名,舊網址一樣找得到", async () => {
    const entry = await provider.create(TYPE, { title: "One", publishAt: Date.now() - 1_000 });
    await runDueJobs(Date.now());
    await provider.update(TYPE, entry.id, { title: "Two" });
    expect(await currentAddress(TYPE, "one")).toBe("two");
  });

  it("還原改掉的網址也算", async () => {
    const entry = await provider.create(TYPE, { title: "One", status: "published" });
    await provider.update(TYPE, entry.id, { title: "Two" });
    await restoreRevision(entry.id, (await listRevisions(entry.id)).slice(-1)[0].id, {});
    expect(await currentAddress(TYPE, "two")).toBe("one");
  });

  it("下架或刪除的項目、只當過草稿的 slug,都不透露", async () => {
    const entry = await provider.create(TYPE, { title: "One", status: "published" });
    await provider.update(TYPE, entry.id, { title: "Two" });
    await provider.update(TYPE, entry.id, { status: "draft" });
    expect(await currentAddress(TYPE, "one")).toBeNull();

    const draft = await provider.create(TYPE, { title: "Secret name" });
    await provider.update(TYPE, draft.id, { title: "Public name" });
    await provider.update(TYPE, draft.id, { status: "published" });
    expect(await currentAddress(TYPE, "secret-name")).toBeNull();

    await provider.update(TYPE, entry.id, { status: "published" });
    expect(await currentAddress(TYPE, "one")).toBe("two");
    await provider.delete(TYPE, entry.id);
    expect(await currentAddress(TYPE, "one")).toBeNull();
  });

  it("現在用著這個 slug 的已發佈項目贏;草稿佔著不影響(也不透露)", async () => {
    const entry = await provider.create(TYPE, { title: "One", status: "published" });
    await provider.update(TYPE, entry.id, { title: "Two" });
    const taker = await provider.create(TYPE, { title: "One" });
    expect(taker.slug).toBe("one");
    expect(await currentAddress(TYPE, "one")).toBe("two");
    await provider.update(TYPE, taker.id, { status: "published" });
    expect(await currentAddress(TYPE, "one")).toBeNull();
  });

  it("兩個項目用過同一個 slug:取最近那個", async () => {
    const a = await provider.create(TYPE, { title: "Same", status: "published" });
    await provider.update(TYPE, a.id, { title: "First" });
    const b = await provider.create(TYPE, { title: "Same", status: "published" });
    await provider.update(TYPE, b.id, { title: "Second" });
    expect(await currentAddress(TYPE, "same")).toBe("second");
  });

  it("修剪留下每個發佈過的 slug 最新那筆,總數有上限", async () => {
    await setSettings({ "core.revisions.keep": 2, "core.revisions.coalesceMs": 0 });
    const entry = await provider.create(TYPE, { title: "One", status: "published" });
    await provider.update(TYPE, entry.id, { title: "Two" });
    for (let i = 0; i < 6; i++) await provider.update(TYPE, entry.id, { body: `edit ${i}` });
    expect(await currentAddress(TYPE, "one")).toBe("two");
    expect(await listRevisions(entry.id)).toHaveLength(3);

    for (let i = 0; i < REVISION_ADDRESS_CAP + 5; i++) {
      await captureRevision({
        contentId: entry.id, type: TYPE, slug: `name-${i}`, status: "published", publishAt: null,
        data: {}, reason: "update", actorId: ALICE.id, now: Date.now() + i * 1_000,
      });
    }
    expect(await listRevisions(entry.id)).toHaveLength(REVISION_ADDRESS_CAP);
  });
});
