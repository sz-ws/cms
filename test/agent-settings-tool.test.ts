import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";

// core.settings.update:只改標了 agentEditable 的設定,改前改後都在預覽裡。

vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => (env as { STORAGE?: unknown }).STORAGE,
}));
vi.mock("@/lib/i18n/server", () => ({ getLocale: async () => "en" }));
const rt = vi.hoisted(() => ({ enabled: [] as unknown[] }));
vi.mock("@/ext/loader", () => ({
  getExtRuntime: async () => ({ all: [], enabled: rt.enabled, hooks: { doAction: async () => {} } }),
}));
vi.mock("@/lib/public-cache", () => ({ publicContentChanged: () => {} }));

import { agentPreviewSchema } from "../src/ext/agent-preview";
import { AgentToolRegistryImpl, invokeAgentTool, type AgentToolCtx } from "../src/ext/agent-tools";
import { settingsWriteTools } from "../src/ext/agent-tools-settings";
import { visibleTools } from "../src/ext/mcp-server";
import { defineExtension } from "../src/ext/types";
import { CORE_SETTINGS, getPlainSetting, invalidateSettingsCache, setSettings } from "../src/lib/settings";

const d1 = () => (env as unknown as { DB: D1Database }).DB;
const admin = { user: { id: "u", email: "a@example.com", name: "A", role: "admin", avatarKey: null }, services: {} } as unknown as AgentToolCtx;
const [tool] = settingsWriteTools();
const args = (...changes: [string, unknown][]) => ({ changes: changes.map(([key, value]) => ({ key, value })) });
const check = (input: unknown, ctx = admin) => tool.check!(ctx, input);

beforeAll(async () => {
  await d1().prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);").run();
});
beforeEach(async () => {
  await d1().prepare("DELETE FROM settings").run();
  invalidateSettingsCache();
  rt.enabled = [];
});

describe("which settings", () => {
  // 這份清單是刻意寫死的:多標一個設定,要有人在這裡看過。
  it("core marks exactly these", () => {
    expect(CORE_SETTINGS.filter((f) => f.agentEditable).map((f) => f.key)).toEqual([
      "core.siteTitle", "core.siteDescription", "core.locale", "core.timeZone", "core.adminAccent",
      "core.notice.enabled", "core.notice.text", "core.notice.href", "core.notice.startsOn", "core.notice.endsOn",
      "core.seo.robots", "core.seo.sitemap", "core.seo.rss",
    ]);
  });

  it("refuses every other core setting, and writes nothing", async () => {
    for (const field of CORE_SETTINGS.filter((f) => !f.agentEditable)) {
      expect(await check(args([field.key, "x"]))).toContain("by hand under Settings");
      expect((await invokeAgentTool(tool, admin, args(["core.siteTitle", "New"], [field.key, "x"]))).ok).toBe(false);
    }
    expect((await d1().prepare("SELECT count(*) AS n FROM settings").first<{ n: number }>())?.n).toBe(0);
  });

  it("a plugin's setting only when the plugin marks it, never a secret", async () => {
    const field = (key: string, over: object) => ({ key, label: key, type: "text", default: "", ...over });
    rt.enabled = [{ id: "demo", settings: [field("note", { agentEditable: true }), field("other", {}), field("token", { secret: true, agentEditable: true })] }];
    expect(await check(args(["ext.demo.note", "Hi"]))).toBeNull();
    expect(await check(args(["ext.demo.other", "Hi"]))).toContain("by hand");
    expect(await check(args(["ext.demo.token", "Hi"]))).toContain("by hand");
    expect(await check(args(["ext.demo.ghost", "Hi"]))).toContain("no such setting");
    const base = { id: "demo", name: "Demo", version: "1.0.0", coreApi: "^2.0.0" };
    expect(() => defineExtension({ ...base, settings: [field("token", { secret: true, agentEditable: true })] } as never)).toThrow("agentEditable");
  });
});

describe("a change", () => {
  it("shows before and after, writes on approval, and reports the old value", async () => {
    await setSettings({ "core.siteTitle": "Old" });
    const input = args(["core.siteTitle", "New"], ["core.seo.rss", false]);
    expect(await check(input)).toBeNull();
    const preview = await tool.preview!(admin, input);
    expect(agentPreviewSchema.parse(preview).lines.map((l) => ("text" in l ? `${l.change} ${l.text}` : ""))).toEqual([
      "kept Site title", "removed Old", "added New", "kept Publish RSS feed", "removed On", "added Off",
    ]);
    expect(await getPlainSetting("core.siteTitle")).toBe("Old");
    expect(await invokeAgentTool(tool, admin, input)).toEqual({
      ok: true,
      result: { changed: [{ key: "core.siteTitle", before: "Old", after: "New" }, { key: "core.seo.rss", before: true, after: false }] },
    });
    expect(await getPlainSetting("core.siteTitle")).toBe("New");
  });

  it("follows the settings page's rules and says what is wrong", async () => {
    expect(await check(args(["core.seo.rss", "no"]))).toContain("must be true or false");
    expect(await check(args(["core.seo.rss", ""]))).toContain("needs a value");
    expect(await check(args(["core.locale", "xx"]))).toMatch(/not one of the choices: .*zh-Hant/);
    expect(await check(args(["core.adminAccent", "red"]))).toContain("#1a2b3c");
    expect(await check(args(["core.notice.href", "javascript:alert(1)"]))).toContain("https://");
    expect(await check(args(["core.notice.text", "x".repeat(200)]))).toContain("at most 120");
    expect(await check(args(["core.siteTitle", "a\nb"]))).toContain("one line");
    expect(await check(args(["core.siteDescription", 5]))).toContain("must be text");
    expect(await check(args(["core.seo.rss", true]))).toContain("already has this value");
    expect(await check(args(["core.siteTitle", "a"], ["core.siteTitle", "b"]))).toContain("listed twice");
  });

  it("only a full admin", async () => {
    const custom = { ...admin, user: { ...admin.user, staffRole: { id: "r", name: "Shop" } } } as AgentToolCtx;
    expect(await check(args(["core.siteTitle", "New"]), custom)).toContain("Only a site admin");
    expect((await invokeAgentTool(tool, custom, args(["core.siteTitle", "New"]))).ok).toBe(false);
  });

  it("is not offered to AI connections", () => {
    const registry = new AgentToolRegistryImpl();
    registry.registerAll(settingsWriteTools());
    expect(visibleTools(registry, true)).toEqual([]);
    expect(tool).toMatchObject({ kind: "write", risk: "live", panelOnly: true });
  });
});
