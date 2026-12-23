import { describe, expect, it } from "vitest";
import { changedPart, changeExcerpt } from "../src/components/admin/agent/excerpt";
import type { AgentChangeItem } from "../src/ext/agent-loop";
import type { AgentPreviewLine } from "../src/ext/agent-preview";

// 核可卡每一項不打開也看得到的那幾行。

const item = (lines?: AgentPreviewLine[], args: unknown = {}): AgentChangeItem => ({
  id: "c1", toolName: "t", args, summary: "更新食譜", title: "家常菜", risk: "draft",
  ...(lines ? { preview: { kind: "changes", lines } } : {}),
});

describe("changedPart", () => {
  it("改既有的字 → 只留變了的那一段,前後各留幾個字", () => {
    expect(changedPart("這道菜用小火慢慢煮三十分鐘就可以上桌了,很適合平日晚上", "這道菜用小火慢慢煮四十五分鐘就可以上桌了,很適合平日晚上")).toEqual({
      lead: "這道菜用小火慢慢煮", before: "三十", after: "四十五", tail: "分鐘就可以上桌了,很適合平日…",
    });
  });

  it("英文不從字的中間切開", () => {
    expect(changedPart("Simmer for thirty minutes", "Simmer for thirteen minutes")).toEqual({
      lead: "Simmer for ", before: "thirty", after: "thirteen", tail: " minutes",
    });
  });

  it("只加、只減、整段換掉、很長的字", () => {
    expect(changedPart("", "新的")).toEqual({ after: "新的" });
    expect(changedPart("舊的", "")).toEqual({ before: "舊的" });
    expect(changedPart("甲", "乙")).toEqual({ before: "甲", after: "乙" });
    expect([...changedPart("", "字".repeat(500)).after!].length).toBeLessThan(200);
  });

  it("重複的字不會讓前後重疊", () => {
    expect(changedPart("哈哈", "哈哈哈")).toEqual({ lead: "哈哈", after: "哈" });
  });
});

describe("changeExcerpt", () => {
  it("一個欄位一格,帶欄位名稱;放不下的寫還有幾處", () => {
    expect(changeExcerpt(item([
      { change: "removed", text: "舊", label: "摘要" },
      { change: "added", text: "新", label: "摘要" },
      { change: "added", text: "晚餐", label: "分類" },
      { change: "added", text: "是", label: "精選" },
      { change: "more", count: 5 },
    ]))).toEqual({
      parts: [{ label: "摘要", before: "舊", after: "新" }, { label: "分類", after: "晚餐" }],
      more: 2,
    });
  });

  it("沒變的行不算;標題當底下那幾行的名字;圖片帶著", () => {
    expect(changeExcerpt(item([
      { change: "kept", text: "內文", heading: true },
      { change: "kept", text: "第一段" },
      { change: "gap", count: 3 },
      { change: "added", text: "合影", image: "/api/files/a.png" },
    ]))).toEqual({ parts: [{ label: "內文", after: "合影", image: "/api/files/a.png" }], more: 0 });
  });

  it("新增的那一筆:標題上面寫過了,摘錄從下一個欄位開始;只有標題就還是寫標題", () => {
    const title: AgentPreviewLine = { change: "added", text: "家常菜", label: "標題" };
    expect(changeExcerpt(item([title, { change: "added", text: "很下飯", label: "摘要" }])).parts).toEqual([{ label: "摘要", after: "很下飯" }]);
    expect(changeExcerpt(item([title])).parts).toEqual([{ label: "標題", after: "家常菜" }]);
  });

  it("沒有預覽 → 參數裡看得懂的前幾格,編號與型別代號不算", () => {
    expect(changeExcerpt(item(undefined, { id: "abc", type: "x.y", note: "你好", tags: ["a", "b"], deep: "z" }))).toEqual({
      parts: [{ label: "note", after: "你好" }, { label: "tags", after: "a, b" }],
      more: 1,
    });
    expect(changeExcerpt(item(undefined, {}))).toEqual({ parts: [], more: 0 });
  });
});
