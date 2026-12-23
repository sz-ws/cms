import type { JSONContent } from "@tiptap/core";
import { originOf } from "@/lib/site-origins";
import { getPlainSetting } from "@/lib/settings";
import type { DeclarativeField } from "./manifest";
import {
  markdownToRichtext,
  richtextBlocksToMarkdown,
  richtextToMarkdown,
} from "./fields/richtext-markdown";
import { toDoc } from "./fields/richtext-schema";

// 一筆內容的 data ↔ AI 工具看到的樣子:每個 richtext 欄位(含 group / repeater / blocks 裡的)
// 在 Markdown 與 Tiptap JSON 之間換。轉換規則在 fields/richtext-markdown.ts。

type FieldLike = Pick<DeclarativeField, "key" | "type" | "fields" | "blocks">;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 走過每一個有值的葉欄位(含巢狀的)。path 像 `body`、`rows[2].text`。 */
export function eachLeaf(
  fields: readonly FieldLike[],
  data: Record<string, unknown>,
  visit: (field: FieldLike, value: unknown, path: string) => void,
  prefix = "",
): void {
  for (const field of fields) {
    const value = data[field.key];
    if (value === undefined || value === null) continue;
    const path = `${prefix}${field.key}`;
    if (field.type === "group") {
      if (isRecord(value)) eachLeaf(field.fields ?? [], value, visit, `${path}.`);
    } else if (field.type === "repeater" || field.type === "blocks") {
      if (!Array.isArray(value)) continue;
      value.forEach((item, i) => {
        if (isRecord(item)) eachLeaf(itemFields(field, item), item, visit, `${path}[${i}].`);
      });
    } else {
      visit(field, value, path);
    }
  }
}

function itemFields(field: FieldLike, item: Record<string, unknown>): readonly FieldLike[] {
  if (field.type === "repeater") return field.fields ?? [];
  return (field.blocks ?? []).find((block) => block.name === item.block)?.fields ?? [];
}

/** 換掉每一個 richtext 的值;其他的原樣。回新物件,不改傳入的。 */
function mapRichtext(
  fields: readonly FieldLike[],
  data: Record<string, unknown>,
  convert: (value: unknown, path: string) => unknown,
  prefix = "",
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...data };
  for (const field of fields) {
    const value = data[field.key];
    if (value === undefined || value === null) continue;
    const path = `${prefix}${field.key}`;
    if (field.type === "richtext") {
      out[field.key] = convert(value, path);
    } else if (field.type === "group" && isRecord(value)) {
      out[field.key] = mapRichtext(field.fields ?? [], value, convert, `${path}.`);
    } else if ((field.type === "repeater" || field.type === "blocks") && Array.isArray(value)) {
      out[field.key] = value.map((item, i) =>
        isRecord(item) ? mapRichtext(itemFields(field, item), item, convert, `${path}[${i}].`) : item,
      );
    }
  }
  return out;
}

/** 存起來的 data → 給模型看的:richtext 是 Markdown。 */
export function dataWithMarkdown(
  fields: readonly FieldLike[],
  data: Record<string, unknown>,
): Record<string, unknown> {
  return mapRichtext(fields, data, richtextToMarkdown);
}

export interface DroppedLink {
  /** 哪個欄位(見 eachLeaf 的 path)。 */
  field: string;
  href: string;
}

/**
 * 模型寫的 data → 存得進去的:richtext 的字串當 Markdown 讀,Tiptap 文件原樣。
 * 空字串留著(= 清空這個欄位)。
 */
export function dataFromMarkdown(
  fields: readonly FieldLike[],
  data: Record<string, unknown>,
  origin: string | null,
): { data: Record<string, unknown>; droppedLinks: DroppedLink[] } {
  const droppedLinks: DroppedLink[] = [];
  const out = mapRichtext(fields, data, (value, field) => {
    if (typeof value !== "string") return value;
    const parsed = markdownToRichtext(value, { origin });
    droppedLinks.push(...parsed.droppedLinks.map((href) => ({ field, href })));
    return (parsed.doc.content ?? []).length > 0 ? parsed.doc : "";
  });
  return { data: out, droppedLinks };
}

/** 站內路徑的連結補成完整網址時用的 origin;沒設網站網址是 null。 */
export async function linkOrigin(): Promise<string | null> {
  return originOf(await getPlainSetting<unknown>("core.siteUrl", "")) || null;
}

/** 一次最多回幾個字的內文:後台助理的工具結果有長度上限,超過會從中間切斷。 */
const RANGE_MAX_CHARS = 3_000;
export const RANGE_DEFAULT_COUNT = 40;

export interface RichtextRange {
  field: string;
  totalBlocks: number;
  /** index 就是 edit_text 認得的那個位置。 */
  blocks: { index: number; markdown?: string; node?: JSONContent }[];
  /** 還有沒讀到的:下一次的 from。沒有了是 null。 */
  next: number | null;
}

/** 一個 richtext 欄位的一段區塊(從第 from 塊起,最多 count 塊;總長有上限,至少回一塊)。 */
export function richtextRange(
  field: string,
  value: unknown,
  range: { from: number; count?: number },
  format: "markdown" | "json",
): RichtextRange {
  const nodes = toDoc(value).content ?? [];
  const markdown = format === "markdown" ? richtextBlocksToMarkdown(value) : [];
  const blocks: RichtextRange["blocks"] = [];
  const end = Math.min(nodes.length, range.from + (range.count ?? RANGE_DEFAULT_COUNT));
  let used = 0;
  let index = range.from;
  for (; index < end; index++) {
    const block = format === "markdown" ? { index, markdown: markdown[index]! } : { index, node: nodes[index]! };
    const size = JSON.stringify(block).length;
    if (blocks.length > 0 && used + size > RANGE_MAX_CHARS) break;
    blocks.push(block);
    used += size;
  }
  return { field, totalBlocks: nodes.length, blocks, next: index < nodes.length ? index : null };
}
