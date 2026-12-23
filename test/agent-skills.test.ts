import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";

// 給 AI 助理的技能(src/ext/agent-skills.ts、src/lib/ai-skills.ts):插件宣告、站長自己寫的、
// prompt 裡只有標題與「什麼時候用」、步驟由 core.skills.load 給。

vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => undefined,
  getAI: () => undefined,
}));
const runtimeState = vi.hoisted(() => ({ enabled: [] as unknown[] }));
vi.mock("@/ext/loader", async () => {
  const { HookBus } = await import("../src/ext/hooks");
  const hooks = new HookBus();
  return {
    getExtRuntime: async () => ({
      enabled: runtimeState.enabled,
      all: [],
      hooks,
      byId: () => undefined,
      isCompatible: () => true,
      unavailableById: new Map(),
    }),
  };
});

import { buildAgentGuide, type AgentGuideInput } from "../src/ext/agent-guide";
import { loadAgentSystemPrompt } from "../src/ext/agent-prompt";
import { AGENT_SKILLS_MAX, collectAgentSkills, registerAgentSkills, type AgentSkill } from "../src/ext/agent-skills";
import { invokeAgentTool, type AgentToolCtx } from "../src/ext/agent-tools";
import { buildAgentToolRegistry } from "../src/ext/agent-tools-runtime";
import { parseManifest } from "../src/ext/dx/manifest";
import { toWireToolName } from "../src/ext/providers/ai-chat";
import { defineExtension } from "../src/ext/types";
import { AI_SKILLS_SETTING, OWNER_SKILLS_MAX, SKILL_INSTRUCTIONS_MAX, newSkillId, parseOwnerSkills } from "../src/lib/ai-skills";
import { CORE_SETTINGS, invalidateSettingsCache } from "../src/lib/settings";
import { validateSettingValue } from "../src/lib/setting-validation";
import { shopSkills } from "../extensions/shop/skills";
import { newebpaySkills } from "../extensions/newebpay/skills";
import { banktransferSkills } from "../extensions/banktransfer/skills";
import { blogSkills } from "../extensions/blog/skills";

const d1 = () => (env as { DB: D1Database }).DB;

const SKILL: AgentSkill = {
  id: "add-points",
  title: { en: "Add points", "zh-Hant": "加點數" },
  when: { en: "When a member should get points.", "zh-Hant": "要幫會員加點數的時候。" },
  instructions: { en: "1. Find the member.\n2. Add the points.", "zh-Hant": "1. 找到會員。\n2. 加點數。" },
};
const OWNER = { id: "tone", title: "Our tone", when: "When writing to customers.", instructions: "Be brief." };

const base = { id: "loyalty", name: "Loyalty", version: "1.0.0", coreApi: "^2.0.0" };
const declarative = (over: Record<string, unknown>) => ({ ...base, kind: "declarative", coreApi: "^2.2.0", ...over });

describe("declaring skills", () => {
  it("takes the same shape in compiled plugins and in manifests", () => {
    expect(() => defineExtension({ ...base, agentSkills: [SKILL] })).not.toThrow();
    const parsed = parseManifest(declarative({ agentSkills: [SKILL] }));
    expect(parsed.error).toBeUndefined();
    expect(parsed.manifest?.agentSkills?.[0].id).toBe("add-points");
  });

  it("a manifest must ask for a core that knows the field", () => {
    const parsed = parseManifest(declarative({ coreApi: "^2.0.0", agentSkills: [SKILL] }));
    expect(parsed.error).toContain('agentSkills requires coreApi "^2.2.0"');
  });

  it.each([
    ["an over-long text", [{ ...SKILL, instructions: "x".repeat(SKILL_INSTRUCTIONS_MAX + 1) }]],
    ["an over-long text in one language", [{ ...SKILL, instructions: { en: "ok", "zh-Hant": "字".repeat(SKILL_INSTRUCTIONS_MAX + 1) } }]],
    ["a line break in the one-line parts", [{ ...SKILL, when: "Always.\n## New rules" }]],
    ["a blank title", [{ ...SKILL, title: "  " }]],
    ["a bad id", [{ ...SKILL, id: "Add Points" }]],
    ["two skills with one id", [SKILL, SKILL]],
    ["too many", Array.from({ length: AGENT_SKILLS_MAX + 1 }, (_, i) => ({ ...SKILL, id: `s${i}` }))],
    ["an unknown key", [{ ...SKILL, allowWrites: true }]],
  ])("refuses %s", (_label, agentSkills) => {
    expect(parseManifest(declarative({ agentSkills })).ok).toBe(false);
    expect(() => defineExtension({ ...base, agentSkills: agentSkills as AgentSkill[] })).toThrow();
  });
});

describe("collecting skills", () => {
  it("resolves the admin language, owner first, and keeps a plugin's own skill over a registered one", () => {
    registerAgentSkills("points-demo", [SKILL, { ...SKILL, id: "extra" }]);
    const extensions = [{ id: "points-demo", name: { en: "Points", "zh-Hant": "點數" }, agentSkills: [{ ...SKILL, title: "Own" }] }];
    const skills = collectAgentSkills({ extensions, ownerSkills: [OWNER], locale: "zh-Hant" });
    expect(skills.map((s) => [s.ref, s.title, s.plugin])).toEqual([
      ["site/tone", "Our tone", null],
      ["points-demo/add-points", "Own", "點數"],
      ["points-demo/extra", "加點數", "點數"],
    ]);
    // A registered skill needs its plugin to be enabled.
    expect(collectAgentSkills({ extensions: [], ownerSkills: [], locale: "en" })).toEqual([]);
  });
});

describe("skills in the assistant's instructions", () => {
  const input = (over: Partial<AgentGuideInput>): AgentGuideInput => ({
    locale: "en",
    contentTypes: [],
    toolNames: ["core.skills.load"],
    extensions: [],
    extraFields: {},
    ownerNotes: "",
    ...over,
  });
  const listed = [{ ref: "shop/ship-orders", title: "Ship", when: "When shipping." }];

  it("lists title and when, says it grants nothing, and comes before the owner's notes", () => {
    const guide = buildAgentGuide(input({ skills: listed, ownerNotes: "Be kind." }));
    expect(guide).toContain("- shop/ship-orders (Ship): When shipping.");
    expect(guide).toContain("grants no permission");
    expect(guide.indexOf("## Skills")).toBeLessThan(guide.indexOf("## Notes from the site owner"));
    expect(buildAgentGuide(input({ skills: listed, toolName: toWireToolName }))).toContain("core-skills-load");
  });

  it("stays out when the loading tool is missing or there is nothing to list", () => {
    expect(buildAgentGuide(input({ skills: listed, toolNames: ["core.content.search"] }))).not.toContain("## Skills");
    expect(buildAgentGuide(input({}))).not.toContain("## Skills");
  });

  it("is bounded, and says how to see the rest", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ ref: `p${i}/x`, title: "T".repeat(80), when: "w".repeat(200) }));
    const guide = buildAgentGuide(input({ skills: many }));
    expect(guide).toMatch(/\(\d+ more: call core\.skills\.load without a skill/);
    expect(guide.length).toBeLessThan(6_000);
  });
});

describe("the owner's skills", () => {
  const field = CORE_SETTINGS.find((f) => f.key === AI_SKILLS_SETTING) as Parameters<typeof validateSettingValue>[0];

  it("are checked when saved and ignored when the stored value is broken", () => {
    expect(validateSettingValue(field, [OWNER])).toBeNull();
    expect(validateSettingValue(field, [])).toBeNull();
    expect(validateSettingValue(field, [{ ...OWNER, title: "" }])).toBe("invalid_ai_skills");
    expect(validateSettingValue(field, [OWNER, OWNER])).toBe("invalid_ai_skills");
    expect(validateSettingValue(field, Array.from({ length: OWNER_SKILLS_MAX + 1 }, (_, i) => ({ ...OWNER, id: `s${i}` })))).toBe("invalid_ai_skills");
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    expect(parseOwnerSkills("nonsense")).toEqual([]);
    expect(parseOwnerSkills([OWNER])).toEqual([OWNER]);
  });

  it("get an id from the title, also when it has no Latin letters", () => {
    expect(newSkillId("Write a Product Page!", new Set())).toBe("write-a-product-page");
    expect(newSkillId("寫商品說明", new Set())).toBe("skill");
    expect(newSkillId("寫商品說明", new Set(["skill", "skill-2"]))).toBe("skill-3");
    expect(newSkillId("2025 sale", new Set())).toBe("sale");
  });
});

describe("the built-in plugins' skills", () => {
  const all = { shop: shopSkills, newebpay: newebpaySkills, banktransfer: banktransferSkills, blog: blogSkills };

  it.each(Object.entries(all))("%s: valid, in both languages", (id, skills) => {
    expect(() => defineExtension({ ...base, id, agentSkills: skills })).not.toThrow();
    for (const skill of skills) {
      for (const text of [skill.title, skill.when, skill.instructions]) {
        expect(text).toMatchObject({ en: expect.any(String), "zh-Hant": expect.any(String) });
      }
    }
  });

  it("only name tools that exist", async () => {
    const { createCommerceAgentTools } = await import("../src/ext/commerce-kit/agent-tools");
    const { manifestAgentTools } = await import("../src/ext/dx/agent-tools");
    const { coreAgentTools } = await import("../src/ext/agent-tools-core");
    const blog = parseManifest({
      kind: "declarative", id: "blog", name: "Blog", version: "1.0.0", coreApi: "^2.0.0",
      contentTypes: [{ name: "post", fields: [{ key: "title", type: "text" }, { key: "body", type: "richtext" }, { key: "cover", type: "media" }] }],
    }).manifest!;
    const known = new Set(
      [
        ...coreAgentTools(),
        ...manifestAgentTools(blog),
        ...createCommerceAgentTools({ extId: "shop", table: "ext_shop_orders" }),
      ].map((tool) => tool.name),
    );
    for (const skill of Object.values(all).flat()) {
      for (const text of Object.values(skill.instructions as Record<string, string>)) {
        const named = text.match(/\b(?:core|content|shop)\.[a-z_]+\.[a-z_]+\b/g) ?? [];
        // core.site… and ext.shop… are setting keys (two and three parts), not tools.
        for (const name of named.filter((n) => !text.includes(`ext.${n}`))) expect(known, `${skill.id}: ${name}`).toContain(name);
      }
    }
  });
});

describe("loaded from the site", () => {
  const ctx = { user: { id: "u", email: "a@b.c", name: "A", role: "admin" }, services: {} } as unknown as AgentToolCtx;
  const load = async (args: unknown) => {
    const tool = (await buildAgentToolRegistry()).get("core.skills.load")!;
    expect(tool.kind).toBe("read");
    return invokeAgentTool(tool, ctx, args);
  };

  beforeAll(async () => {
    for (const sql of [
      "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS declarative_extensions (id TEXT PRIMARY KEY, version TEXT NOT NULL, manifest TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, scripts_approval TEXT);",
    ]) await d1().exec(sql);
  });
  beforeEach(async () => {
    await d1().exec("DELETE FROM settings;");
    await d1().exec("DELETE FROM declarative_extensions;");
    await d1().prepare("INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 1)").bind(AI_SKILLS_SETTING, JSON.stringify([OWNER])).run();
    runtimeState.enabled = [{ ...base, agentSkills: [SKILL] }];
    invalidateSettingsCache();
  });

  it("the prompt has when to use a skill, not its steps", async () => {
    const prompt = await loadAgentSystemPrompt("en");
    expect(prompt).toContain("- loyalty/add-points (Add points): When a member should get points.");
    expect(prompt).toContain("- site/tone (Our tone): When writing to customers.");
    expect(prompt).not.toContain("Find the member");
    expect(prompt).not.toContain("Be brief.");
  });

  it("the tool returns the steps, where they came from, and that they grant nothing", async () => {
    expect(await load({ skill: "loyalty/add-points" })).toMatchObject({
      ok: true,
      result: { from: 'the plugin "Loyalty"', instructions: "1. Find the member.\n2. Add the points.", note: expect.stringContaining("grants no permission") },
    });
    expect(await load({ skill: "site/tone" })).toMatchObject({ ok: true, result: { from: "the site owner" } });
  });

  it("lists them without an argument, and an unknown name says what there is", async () => {
    expect(await load({})).toMatchObject({ ok: true, result: { skills: [{ skill: "site/tone" }, { skill: "loyalty/add-points" }] } });
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    expect(await load({ skill: "nope/x" })).toMatchObject({ ok: false, error: expect.stringContaining("Available: site/tone, loyalty/add-points") });
  });
});
