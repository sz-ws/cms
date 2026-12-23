import { describe, expect, it } from "vitest";
import type { DeclarativeField } from "../src/ext/dx/manifest";
import { displayValue } from "../src/ext/dx/views/field-utils";
import { snapshotEntries, snapshotText } from "../src/ext/dx/views/revision-snapshot";

// 畫給人看的欄位值:是／否與數量跟著語言走;版本預覽顯示欄位的樣子,不是存進去的 JSON。

const f = (key: string, type: DeclarativeField["type"]): DeclarativeField => ({ key, type, label: key });

describe("displayValue", () => {
  it("是／否與數量用指定的語言;沒帶語言照舊是英文", () => {
    expect(displayValue(f("ok", "boolean"), true, undefined, "zh-Hant")).toBe("是");
    expect(displayValue(f("ok", "boolean"), false, undefined, "zh-Hant")).toBe("否");
    expect(displayValue(f("photos", "gallery"), ["a", "b"], undefined, "zh-Hant")).toBe("2 張圖片");
    expect(displayValue(f("ok", "boolean"), true)).toBe("yes");
  });
});

describe("版本預覽", () => {
  it("內文是文字、日期是站台時區的那一天、是非題是字", () => {
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "冬至限定" }] }] };
    expect(snapshotText(f("body", "richtext"), doc, "Asia/Taipei", "zh-Hant")).toBe("冬至限定");
    expect(snapshotText(f("day", "date"), Date.UTC(2026, 8, 17, 16), "Asia/Taipei", "zh-Hant")).toBe("2026-09-18");
    expect(snapshotText(f("ok", "boolean"), true, "Asia/Taipei", "zh-Hant")).toBe("是");
  });

  it("已經移除的欄位照舊看得到原始值", () => {
    expect(snapshotText(undefined, { a: 1 }, "Asia/Taipei", "zh-Hant")).toBe('{"a":1}');
  });

  it("狀態不列;額外欄位攤開成一行一個", () => {
    expect(snapshotEntries({ title: "甲", status: "draft", extra: { origin: "台中" } }, [f("title", "text")])).toEqual([
      ["title", "甲"],
      ["extra.origin", "台中"],
    ]);
    expect(snapshotEntries({ status: "售完" }, [f("status", "select")])).toEqual([["status", "售完"]]);
  });
});
