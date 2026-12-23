import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages } from "@/lib/i18n/index";
import { ProposalCard } from "../src/components/admin/agent/ProposalCard";
import type { AgentChangeItem } from "../src/ext/agent-loop";
import type { AgentChangeResult } from "../src/ext/agent-runs";

// 核可卡:一項時是「要不要做」,多項時逐項勾選;帶著預覽的畫「會改動的地方」,參數收在後面。

const BASE: AgentChangeItem = {
  toolName: "content.blog_post.edit_text",
  id: "c1",
  args: { id: "abc", field: "body", edits: [{ op: "insert", match: "參數裡的字" }] },
  summary: "修改一筆「文章」的內文(id: abc;新增 1 處)",
  risk: "live",
};

const render = (
  items: AgentChangeItem[],
  state: { resolution?: "pending" | "decided" | "expired"; results?: AgentChangeResult[]; running?: boolean } = {},
) =>
  renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale: "zh-Hant", messages: getMessages("zh-Hant") },
      createElement(ProposalCard, {
        set: { id: "set-1", items },
        resolution: "pending",
        running: false,
        ...state,
        onDecide: () => {},
      }),
    ),
  );

describe("ProposalCard", () => {
  it("沒有預覽 → 照舊是參數表", () => {
    const html = render([BASE]);
    expect(html).toContain("參數");
    expect(html).toContain("參數裡的字");
    expect(html).not.toContain("會改動的地方");
    expect(html).not.toContain("<details");
  });

  it("有預覽 → 畫出沒變、加入(含圖片)、移除、略過的段數;參數收進 details", () => {
    const html = render([{
      ...BASE,
      preview: {
        kind: "changes",
        lines: [
          { change: "kept", text: "第一段。" },
          { change: "added", text: "論壇現場", image: "/api/files/core/2026/10/abc.png" },
          { change: "removed", text: "要拿掉的一段。" },
          { change: "gap", count: 4 },
        ],
      },
    }]);
    expect(html).toContain("會改動的地方");
    expect(html).toContain("第一段。");
    expect(html).toContain('src="/api/files/core/2026/10/abc.png?w=640"');
    expect(html).toContain('alt="論壇現場"');
    expect(html).toContain('aria-label="加入"');
    expect(html).toContain('aria-label="移除"');
    expect(html).toContain("line-through");
    expect(html).toContain("4 段不變");
    // 參數還在,但在 details 裡。
    expect(html.indexOf("<details")).toBeGreaterThan(-1);
    expect(html.indexOf("參數裡的字")).toBeGreaterThan(html.indexOf("<details"));
    // 要與不要的兩顆按鈕照舊。
    expect(html).toContain("確認執行");
    expect(html).toContain("不要執行");
  });

  it("一項 → 沒有勾選框;多項 → 每項一個勾選框、各自的風險,按鈕寫著幾項", () => {
    expect(render([BASE])).not.toContain('role="checkbox"');
    const html = render([BASE, { ...BASE, id: "c2", risk: "draft" }, { ...BASE, id: "c3", risk: "sensitive" }]);
    expect(html.match(/role="checkbox"/g)).toHaveLength(3);
    expect(html).toContain("3 個變更等你核可");
    expect(html).toContain("核可 3 項");
    for (const label of ["訪客會看到", "草稿，不公開", "請仔細核對"]) expect(html).toContain(label);
  });

  it("決定之後每一項各自說下場;有一項沒成功,標題就不說「已執行」", () => {
    const items = [BASE, { ...BASE, id: "c2" }, { ...BASE, id: "c3" }, { ...BASE, id: "c4" }];
    const tool = BASE.toolName;
    const html = render(items, {
      resolution: "decided",
      results: [
        { id: "c1", toolName: tool, state: "done", adminUrl: "/admin/content/post/abc", undo: true },
        { id: "c2", toolName: tool, state: "failed", error: "disk full" },
        { id: "c3", toolName: tool, state: "rejected" },
        { id: "c4", toolName: tool, state: "stale" },
      ],
    });
    expect(html).toContain("執行了一部分");
    expect(html).toContain('href="/admin/content/post/abc"');
    expect(html).toContain("disk full");
    // 復原的入口整張卡一個就好。
    expect(html.match(/href="\/admin\/agent\/audit\?view=write"/g)).toHaveLength(1);
    expect(html).toContain("沒有執行：卡片出現之後，這筆資料變了");
    expect(html).not.toContain("確認執行");
    expect(html).not.toContain('role="checkbox"');
  });

  it("過期的卡沒有按鈕", () => {
    const html = render([BASE], { resolution: "expired" });
    expect(html).toContain("已經過期");
    expect(html).not.toContain("<button");
  });
});
