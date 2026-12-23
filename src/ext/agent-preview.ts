import { z } from "zod";

// 1.70.0:確認卡上的「會改動什麼」。
//
// 確認卡原本只有一句摘要與攤平的參數。對「改內文的第幾段」這種動作,參數(match、index、
// 一團節點)說不出 admin 真正要判斷的事:東西會加在哪裡、哪一段會不見。preview 讓 write
// tool 把這件事算好交給卡片:改動的地方照原本的順序排出來,前後各留一點沒變的內容當位置。
//
// 跟 display 同一套紀律:**由 tool 從站上的資料算出來,不是模型寫的**(卡片上的字都必須是
// server 推導的事實),形狀是封閉的一小組、有硬上限,驗不過就整份不畫,卡片退回參數表。
// tool 不帶畫面 —— 它只說「哪幾行、各是加入/移除/沒變」,怎麼畫是面板的事,所以換後台風格
// 或加一種 tool 都不必動對方。

export const AGENT_PREVIEW_MAX_LINES = 60;
/** 一行最多幾個字。一般的段落要放得下:卡片上看不到的字,人就沒有核可過。 */
export const AGENT_PREVIEW_MAX_TEXT = 2_000;
export const AGENT_PREVIEW_MAX_LABEL = 80;

// ── 一行的字怎麼寫 ──────────────────────────────────────────────────────────

/** 會讓後面的字倒過來排的控制字元:寫出來,不讓它改變卡片讀起來的樣子。 */
const BIDI_RE = /[\u202a-\u202e\u2066-\u2069]/g;
/** 看不見的字元。只有兩邊看起來一模一樣時才寫出來(emoji 與部分語言本來就會用到)。 */
const HIDDEN_RE = /[\p{Default_Ignorable_Code_Point}\p{Cc}]/gu;
/** 變動的地方前面留幾個沒變的字。 */
const CONTEXT_CHARS = 60;

const named = (char: string): string => `[U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`;
const flat = (text: string): string => text.replace(BIDI_RE, named).replace(/\s+/g, " ").trim();
/** 切在兩個碼元中間的字(emoji)整個拿掉。 */
const slice = (text: string, from: number, to: number): string =>
  text.slice(from, to).replace(/^[\udc00-\udfff]/, "").replace(/[\ud800-\udbff]$/, "");

/** 一段字 → 一行。放不下時寫明少了幾個字。 */
export function previewText(text: string): string {
  const line = flat(text);
  if (line.length <= AGENT_PREVIEW_MAX_TEXT) return line;
  const room = AGENT_PREVIEW_MAX_TEXT - 20;
  return `${slice(line, 0, room)}… (+${line.length - room})`;
}

/**
 * 同一格的前後兩段字 → 兩行。放不下時從第一個不同的地方開始給:兩邊都從頭截的話,改在後面的那一處
 * 會變成兩行一模一樣的字。變動的部分還是放不下就寫明少了幾個字;只是後面沒變的,省略號就好。
 */
export function previewPair(before: string, after: string): [before: string, after: string] {
  let a = flat(before);
  let b = flat(after);
  if (a === b && before !== after) {
    a = before.replace(/\n/g, "↵").replace(HIDDEN_RE, named);
    b = after.replace(/\n/g, "↵").replace(HIDDEN_RE, named);
  }
  if (a.length <= AGENT_PREVIEW_MAX_TEXT && b.length <= AGENT_PREVIEW_MAX_TEXT) return [a, b];
  const shortest = Math.min(a.length, b.length);
  let start = 0;
  while (start < shortest && a[start] === b[start]) start++;
  let end = 0;
  while (end < shortest - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const from = Math.max(0, start - CONTEXT_CHARS);
  const part = (text: string): string => {
    const lead = from > 0 ? "…" : "";
    if (text.length - from < AGENT_PREVIEW_MAX_TEXT) return `${lead}${slice(text, from, text.length)}`;
    const to = from + AGENT_PREVIEW_MAX_TEXT - 20;
    const hidden = text.length - end - to;
    return `${lead}${slice(text, from, to)}…${hidden > 0 ? ` (+${hidden})` : ""}`;
  };
  return [part(a), part(b)];
}

/** 一行:一段內容(沒變 / 加入 / 移除),或「中間 N 段沒變」。 */
export type AgentPreviewLine =
  | {
      change: "kept" | "added" | "removed";
      /** 這一段的字。圖片的話是它的替代文字(可以是空的)。 */
      text: string;
      /** 這一段是圖片:站內檔案的路徑(/api/files/<key>)。 */
      image?: string;
      /** 這一段是標題。 */
      heading?: boolean;
      /** 這一行屬於哪個欄位(後台語言的欄位名稱)。 */
      label?: string;
    }
  | { change: "gap"; count: number }
  /** 畫不下的:後面還有幾行改動。一定要說出來,不然畫出來的部分會被當成全部。 */
  | { change: "more"; count: number };

export interface AgentPreview {
  kind: "changes";
  lines: AgentPreviewLine[];
}

/** 只收站內檔案:預覽是 server 算的,但路徑來自內容,照 renderer 的規則再擋一次。 */
const imagePath = z
  .string()
  .max(300)
  .regex(/^\/api\/files\/[^\s"'<>]+$/)
  .refine((src) => !src.includes(".."));

const lineSchema = z.union([
  z
    .object({
      change: z.enum(["kept", "added", "removed"]),
      text: z.string().max(AGENT_PREVIEW_MAX_TEXT),
      image: imagePath.optional(),
      heading: z.boolean().optional(),
      label: z.string().max(AGENT_PREVIEW_MAX_LABEL).optional(),
    })
    .strict(),
  z.object({ change: z.enum(["gap", "more"]), count: z.number().int().min(1).max(100_000) }).strict(),
]);

export const agentPreviewSchema: z.ZodType<AgentPreview> = z
  .object({
    kind: z.literal("changes"),
    lines: z.array(lineSchema).min(1).max(AGENT_PREVIEW_MAX_LINES),
  })
  .strict();
