import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// 設定頁的「AI 技能」卡(AiSkillsManager)與它在設定面板裡的位置。

vi.mock("next/navigation", () => ({
  useRouter: () => ({ prefetch: () => {}, refresh: () => {}, push: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages } from "@/lib/i18n/index";
import { AiSkillsManager } from "@/components/admin/AiSkillsManager";
import { SettingsWorkspace } from "@/components/admin/SettingsWorkspace";

const inAdmin = (child: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: "zh-Hant", messages: getMessages("zh-Hant") }, child));

describe("AiSkillsManager", () => {
  it("shows each saved skill with labelled inputs, and no button submits the settings form", () => {
    const html = inAdmin(
      createElement(AiSkillsManager, {
        initialSkills: [{ id: "tone", title: "寫商品說明", when: "要寫說明的時候", instructions: "80 字以內。" }],
      }),
    );
    expect(html).toContain('value="寫商品說明"');
    expect(html).toContain('value="要寫說明的時候"');
    expect(html).toContain("80 字以內。");
    expect(html).toContain('for="ai-skill-tone-instructions"');
    expect(html).toContain('aria-label="移除「寫商品說明」"');
    expect(html).toContain("要改動內容時一樣會先問你");
    expect(html).not.toMatch(/<button(?![^>]*type="button")[^>]*>/);
  });

  it("has an empty state", () => {
    expect(inAdmin(createElement(AiSkillsManager, { initialSkills: [] }))).toContain("還沒有技能");
  });

  it("sits right after the AI settings", () => {
    const html = inAdmin(
      createElement(SettingsWorkspace, {
        sections: [
          { id: "core-ai", title: "AI", keyPrefix: "", fields: [{ key: "core.ai.notes", label: "說明", type: "text", default: "" }] },
        ],
        values: {},
        aiSkillsSection: createElement("p", null, "ai-skills-card"),
        aiConnectSection: createElement("p", null, "ai-connect-card"),
      }),
    );
    expect(html).toContain('id="section-ai-skills"');
    expect(html.indexOf("ai-skills-card")).toBeLessThan(html.indexOf("ai-connect-card"));
  });
});
