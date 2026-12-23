import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";

// core.section.*:助理做一個站上自製的區塊 —— 驗證、提案前的檢查、核准後寫入、更新,以及跟
// registry 安裝互不覆蓋。形狀與規則的測試在 site-section.test.ts。

vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => (env as { STORAGE?: unknown }).STORAGE,
}));
vi.mock("@/lib/i18n/server", () => ({ getLocale: async () => "en" }));
vi.mock("@/lib/auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/auth")>()),
  requireAuth: async () => ({ id: "u", email: "a@example.com", name: "A", role: "admin" }),
}));
vi.mock("@/lib/security", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/security")>()),
  assertSameOrigin: () => {},
}));
const rt = vi.hoisted(() => ({ all: [] as unknown[], enabled: [] as unknown[] }));
vi.mock("@/ext/loader", () => ({
  getExtRuntime: async () => ({
    all: rt.all,
    enabled: rt.enabled,
    byId: () => undefined,
    hooks: { doAction: async () => {}, applyFilters: async (_n: string, v: unknown) => v },
  }),
  invalidateExtRuntimeMemo: () => {},
}));
vi.mock("@/lib/public-cache", () => ({ publicContentChanged: () => {} }));

import { POST } from "../src/app/api/registry/install/route";
import { agentPreviewSchema } from "../src/ext/agent-preview";
import { AgentToolRegistryImpl, invokeAgentTool, type AgentTool, type AgentToolCtx } from "../src/ext/agent-tools";
import { sectionAgentTools } from "../src/ext/agent-tools-sections";
import { handleMcpBody, visibleTools } from "../src/ext/mcp-server";
import { listingVerdict } from "../src/ext/plugin-ref";

const d1 = () => (env as unknown as { DB: D1Database }).DB;
const admin = { user: { id: "u", email: "a@example.com", name: "A", role: "admin", avatarKey: null }, services: {} } as unknown as AgentToolCtx;
const tools = new Map(sectionAgentTools().map((tool) => [tool.name, tool]));
const tool = (name: string) => tools.get(`core.section.${name}`) as AgentTool;
const run = async (name: string, args: unknown, ctx = admin) => {
  const out = await invokeAgentTool(tool(name), ctx, args);
  if (!out.ok) throw new Error(`${out.error} ${(out.issues ?? []).join("\n")}`);
  return out.result as Record<string, unknown>;
};
const row = (id = "events") =>
  d1().prepare("SELECT version, source, enabled, manifest, stylesheet, scripts_approval FROM declarative_extensions WHERE id = ?").bind(id)
    .first<{ version: string; source: string | null; enabled: number; manifest: string; stylesheet: string | null }>();

const section = (over: Record<string, unknown> = {}) => ({
  id: "events",
  name: "Events",
  contentTypes: [
    {
      name: "event",
      label: "Event",
      kind: "content",
      slugField: "title",
      fields: [
        { key: "title", type: "text", label: "Title", required: true },
        { key: "date", type: "date", label: "Date" },
      ],
    },
    { name: "sign-up", label: "Sign-ups", kind: "submission", fields: [{ key: "email", type: "text", label: "Email", required: true }] },
  ],
  publicRoutes: [
    { pattern: "/events", view: "list", contentType: "event" },
    { pattern: "/events/:slug", view: "detail", contentType: "event" },
    { pattern: "/events/sign-up", view: "form", contentType: "sign-up" },
  ],
  ...over,
});
const withPrice = () => {
  const next = section();
  next.contentTypes[0].fields.push({ key: "price", type: "number", label: "Price" });
  return next;
};

beforeAll(async () => {
  await d1().batch(
    [
      "CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS extensions (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, installed_at INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS declarative_extensions (id TEXT PRIMARY KEY, manifest TEXT NOT NULL, version TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, source TEXT, stylesheet TEXT, installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, scripts_approval TEXT);",
      "CREATE TABLE IF NOT EXISTS declarative_previous (id TEXT PRIMARY KEY NOT NULL, manifest TEXT NOT NULL, version TEXT NOT NULL, source TEXT, stylesheet TEXT, scripts_approval TEXT, replaced_at INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS ext_migrations (id TEXT PRIMARY KEY, ext_id TEXT NOT NULL, applied_at INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS contents (id TEXT PRIMARY KEY, type TEXT NOT NULL, locale TEXT NOT NULL DEFAULT 'en', translation_group TEXT NOT NULL DEFAULT '', slug TEXT, status TEXT NOT NULL DEFAULT 'draft', publish_at INTEGER, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);",
    ].map((sql) => d1().prepare(sql)),
  );
});
beforeEach(async () => {
  await d1().batch(
    ["declarative_extensions", "declarative_previous", "ext_migrations", "settings", "login_attempts", "extensions", "contents"].map((table) =>
      d1().prepare(`DELETE FROM ${table};`),
    ),
  );
  rt.all = [];
  rt.enabled = [];
});

describe("draft → approve → use", () => {
  it("drafting saves nothing", async () => {
    expect(await run("draft", { section: section() })).toMatchObject({ ok: true, next: "core.section.install" });
    expect(await row()).toBeNull();
  });

  it("a draft with problems says each one in full", async () => {
    const bad = section({ publicRoutes: [{ pattern: "/admin", view: "list", contentType: "event" }, { pattern: "/x", view: "list", contentType: "ghost" }] });
    const out = await run("draft", { section: bad });
    expect(out.ok).toBe(false);
    expect(out.problems).toHaveLength(2);
    // 形狀不對的(多了不能有的 key)也逐條說。
    const refused = await invokeAgentTool(tool("draft"), admin, { section: { ...section(), scripts: [{ inline: "alert(1)" }] } });
    expect(refused).toMatchObject({ ok: false, error: "invalid_args" });
    expect((refused as { issues: string[] }).issues[0]).toContain('"scripts" is not available');
  });

  it("the draft's own answer can be installed as it is", async () => {
    const drafted = (await run("draft", { section: section() })).section;
    expect(await tool("install").check!(admin, { section: drafted })).toBeNull();
    expect(agentPreviewSchema.safeParse(await tool("install").preview!(admin, { section: drafted })).success).toBe(true);
    expect(await row()).toBeNull();

    expect(await run("install", { section: drafted })).toMatchObject({
      id: "events",
      version: "1.0.0",
      adminPages: ["/admin/ext/events", "/admin/ext/events/sign-up"],
      publicAddresses: ["/events", "/events/:slug", "/events/sign-up"],
    });
    const stored = await row();
    expect(stored).toMatchObject({ source: "site", enabled: 1, stylesheet: null, scripts_approval: null });
    expect((await run("get", {})).sections).toMatchObject([{ id: "events", editable: true, version: "1.0.0" }]);
    expect((await run("get", { id: "events" })).section).toEqual(drafted);
  });

  it("the approved run checks everything again and cannot carry anything extra", async () => {
    for (const extra of [{ scripts: [] }, { migrations: ["DROP TABLE users"] }, { on: {} }, { stylesheet: "*{}" }]) {
      expect(await tool("install").check!(admin, { section: { ...section(), ...extra } })).toContain("is not available");
      await expect(run("install", { section: { ...section(), ...extra } })).rejects.toThrow("is not available");
    }
    expect(await row()).toBeNull();
  });

  it("only a full admin", async () => {
    const editor = { ...admin, user: { ...admin.user, role: "editor" } } as AgentToolCtx;
    const custom = { ...admin, user: { ...admin.user, staffRole: { id: "r", name: "Shop" } } } as AgentToolCtx;
    for (const ctx of [editor, custom]) {
      expect(await tool("install").check!(ctx, { section: section() })).toContain("Only a site admin");
      await expect(run("install", { section: section() }, ctx)).rejects.toThrow("Only a site admin");
    }
    expect(await row()).toBeNull();
  });
});

describe("ids and addresses already in use", () => {
  it("refuses an id of a plugin, of a compiled plugin, of a built-in one, and of left-over content", async () => {
    const check = () => tool("install").check!(admin, { section: section() });
    rt.all = [{ id: "events", name: "Events" }];
    expect(await check()).toContain("already used by a plugin");
    rt.all = [];
    await d1().prepare("INSERT INTO contents (id, type, data, created_at, updated_at) VALUES ('c', 'events.message', '{}', 1, 1)").run();
    expect(await check()).toContain("still stored");
    expect(await tool("install").check!(admin, { section: section({ id: "catalog" }) })).toContain("already used by a plugin");
  });

  it("an address another plugin has is a warning, and part of the preview", async () => {
    rt.enabled = [{ id: "cal", name: "Calendar", publicRoutes: [{ match: (s: string[]) => (s.join("/") === "events" ? {} : null) }] }];
    const out = await run("draft", { section: section() });
    expect(out.ok).toBe(true);
    expect((out.warnings as string[])[0]).toContain('/events is already used by "Calendar"');
    expect(JSON.stringify(await tool("install").preview!(admin, { section: section() }))).toContain('already used by \\"Calendar\\"');
  });
});

it("what a card rests on: another plugin taking the address after it was shown makes it a different thing", async () => {
  const versions = async () => (await tool("install").subject!(admin, { section: section() })).versions;
  const before = await versions();
  expect(await versions()).toEqual(before);
  rt.enabled = [{ id: "other", name: "Other", publicRoutes: [{ match: (s: string[]) => (s[0] === "events" && s.length === 1 ? {} : null) }] }];
  expect(await versions()).not.toEqual(before);
});

describe("changing a section", () => {
  beforeEach(() => run("install", { section: section() }));

  it("adds a field, keeps the previous version for going back", async () => {
    const args = { section: withPrice(), baseVersion: "1.0.0" };
    expect(await tool("update").check!(admin, args)).toBeNull();
    expect(JSON.stringify(await tool("update").preview!(admin, args))).toContain("Price — number");
    expect(await run("update", args)).toMatchObject({ version: "1.1.0" });
    expect(await row()).toMatchObject({ version: "1.1.0", source: "site" });

    // 擴充功能頁的「回到上一版」照舊能用。
    const back = await POST(
      new Request("https://cms.test/api/registry/install", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "events", rollback: true }),
      }),
    );
    expect(back.status).toBe(200);
    expect(await row()).toMatchObject({ version: "1.0.0", source: "site" });
  });

  it("refuses what would lose content, a stale base, no change, and a section that is turned off", async () => {
    const check = (next: unknown, baseVersion = "1.0.0") => tool("update").check!(admin, { section: next, baseVersion });
    const lossy = section();
    lossy.contentTypes[0].fields.pop();
    expect(await check(lossy)).toContain('field "date" must stay');
    await expect(run("update", { section: lossy, baseVersion: "1.0.0" })).rejects.toThrow('field "date" must stay');
    expect(await check(withPrice(), "0.9.0")).toContain("now at version 1.0.0");
    expect(await check(section())).toContain("nothing changes");
    expect(await check(section({ id: "news" }))).toContain('no section "news"');
    await d1().prepare("UPDATE declarative_extensions SET enabled = 0").run();
    expect(await check(withPrice())).toContain("turned off");
    expect((await row())?.version).toBe("1.0.0");
  });

  it("installing over it again is refused", async () => {
    expect(await tool("install").check!(admin, { section: section() })).toContain("core.section.update");
  });

  it("a section someone edited by hand is left alone", async () => {
    const stored = JSON.parse((await row())!.manifest) as Record<string, unknown>;
    stored.settings = [{ key: "note", label: "Note", type: "text", default: "" }];
    await d1().prepare("UPDATE declarative_extensions SET manifest = ?").bind(JSON.stringify(stored)).run();
    expect(await tool("update").check!(admin, { section: withPrice(), baseVersion: "1.0.0" })).toContain("changed outside the assistant");
  });
});

describe("site-made and installed plugins never replace each other quietly", () => {
  const install = (body: Record<string, unknown>) =>
    POST(
      new Request("https://cms.test/api/registry/install", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const other = { kind: "declarative", id: "events", name: "Other events", version: "9.0.0", coreApi: ">=2.0.0" };

  it("an install over a section stops and asks", async () => {
    await run("install", { section: section() });
    const res = await install({ id: "events", manifest: other });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "source_changed", installedSource: "site" });
    expect(await row()).toMatchObject({ version: "1.0.0", source: "site" });
    // 商店裡同 id 的項目是別人的東西,不是它的更新。
    expect(listingVerdict({ source: "site" }, { source: "https://registry.example.com/plugins" })).toMatchObject({ ok: false, error: "source_changed" });
  });

  it("a section never replaces an installed plugin", async () => {
    for (const source of [null, "https://registry.example.com/plugins", "builtin"]) {
      await d1().prepare("DELETE FROM declarative_extensions").run();
      await d1()
        .prepare("INSERT INTO declarative_extensions (id, manifest, version, enabled, source, installed_at, updated_at) VALUES ('events', ?, '9.0.0', 1, ?, 1, 1)")
        .bind(JSON.stringify(other), source)
        .run();
      expect(await tool("install").check!(admin, { section: section() })).toContain("already used by a plugin");
      await expect(run("install", { section: section() })).rejects.toThrow("already used by a plugin");
      expect(await tool("update").check!(admin, { section: section(), baseVersion: "9.0.0" })).toContain("not a section made on this site");
      await expect(run("update", { section: section(), baseVersion: "9.0.0" })).rejects.toThrow("not a section made on this site");
      expect(await row()).toMatchObject({ version: "9.0.0", source });
    }
  });
});

describe("AI connections", () => {
  const registry = new AgentToolRegistryImpl();
  registry.registerAll(sectionAgentTools());

  it("can draft but are not offered the writes, even with write access", () => {
    expect(visibleTools(registry, true).map((t) => t.name)).toEqual(["core.section.draft", "core.section.get"]);
  });

  it("a direct call to a panel-only tool is refused and changes nothing", async () => {
    const message = {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "core-section-install", arguments: { section: section() } },
    };
    const outcome = await handleMcpBody(message, true, {
      canWrite: true, app: "App", locale: "en", siteTitle: "", serverVersion: "2.1.0",
      registry: async () => registry, toolCtx: async () => admin, guide: async () => "",
    } as unknown as Parameters<typeof handleMcpBody>[2]);
    expect(JSON.stringify(outcome)).toContain("approve it");
    expect(await row()).toBeNull();
  });
});

it("every write is marked live and panel-only", () => {
  for (const t of sectionAgentTools().filter((item) => item.kind === "write")) expect(t).toMatchObject({ risk: "live", panelOnly: true });
});
