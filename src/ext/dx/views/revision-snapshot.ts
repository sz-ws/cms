import type { DeclarativeField } from "../manifest";
import { isMediaKey } from "../media-key";
import type { Locale } from "@/lib/i18n/index";
import { displayValue } from "./field-utils";

// 版本預覽(RevisionHistory)怎麼把一版的 data 畫成人看得懂的樣子。純函式。

/** 值預覽的長度上限:面板是「看一眼確認是不是這版」,不是完整的內容檢視器。 */
const PREVIEW_MAX = 240;

/** 圖片與相簿欄:這一版用的是哪幾張。 */
export function snapshotImages(field: DeclarativeField, value: unknown): string[] {
  if (field.type !== "media" && field.type !== "gallery") return [];
  return (Array.isArray(value) ? value : [value]).filter((key): key is string => typeof key === "string" && isMediaKey(key));
}

/** 任意快照值 → 一行可讀預覽(物件/陣列走 JSON,過長截斷)。 */
function preview(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text: string;
  if (typeof value === "string") text = value;
  else if (typeof value === "number" || typeof value === "boolean")
    text = String(value);
  else {
    try {
      text = JSON.stringify(value);
    } catch {
      return "";
    }
  }
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > PREVIEW_MAX
    ? `${collapsed.slice(0, PREVIEW_MAX)}…`
    : collapsed;
}

/**
 * 一個版本要列出的值。狀態不列(不是內容,還原不會動它,列表那一欄已經寫了);
 * 額外欄位(data.extra)攤開成 `extra.<key>`,跟其他欄位一樣一行一個。
 */
export function snapshotEntries(data: Record<string, unknown>, fields: readonly DeclarativeField[]): [string, unknown][] {
  return Object.entries(data).flatMap(([key, value]): [string, unknown][] => {
    if (key === "status" && !fields.some((f) => f.key === key)) return [];
    if (key === "extra" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      return Object.entries(value).map(([name, inner]) => [`extra.${name}`, inner]);
    }
    return [[key, value]];
  });
}

/** 有欄位定義就照欄位的樣子顯示(內文是文字、日期是日期);結構欄位與已移除的欄位退回原始值。 */
const STRUCTURAL = new Set<DeclarativeField["type"]>(["group", "repeater", "blocks", "relation"]);

export function snapshotText(field: DeclarativeField | undefined, value: unknown, timeZone: string, locale: Locale): string {
  return preview(field && !STRUCTURAL.has(field.type) ? displayValue(field, value, timeZone, locale) : value);
}
