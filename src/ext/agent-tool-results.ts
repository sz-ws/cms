import { textWeight } from "./agent-compact";
import { agentDisplaySchema } from "./agent-display";
import type { AgentDisplay } from "./agent-display";
import { agentPreviewSchema } from "./agent-preview";
import type { AgentPreview } from "./agent-preview";
import type { AgentTool, AgentToolCtx, AgentToolSubject } from "./agent-tools";
import type { Locale } from "@/lib/i18n/index";
import { resolveLocalizedString } from "@/lib/i18n/localized";

// 工具的輸出 → 模型讀的 tool_result、人看的卡片與摘要。agent-loop.ts 的控制流用到的
// 都是這裡的純轉換:截斷、標注、驗過才畫。

/**
 * 單筆 tool_result 上限(字元)。一篇長文連同欄位大約就是這個大小;4000 的時候,連讀完
 * 一篇文章都做不到,更不用說改它。
 */
export const TOOL_RESULT_MAX_CHARS = 24_000;
/**
 * 一個 /chat 請求裡所有 tool_result 加起來的上限(textWeight 的單位)。用到剩不下一筆的時候,
 * 這個請求就先收(status "paused"),面板接著送下一個 —— 下一個請求開頭會先整理對話。
 */
export const TOOL_RESULT_REQUEST_MAX = 96_000;
/** 確認卡摘要上限。 */
const SUMMARY_MAX_CHARS = 300;
/** 摘要裡的參數預覽上限。 */
const SUMMARY_ARGS_MAX_CHARS = 160;
/** 確認卡上一段文字參數最多顯示多少字元。 */
const DISPLAY_ARG_MAX_CHARS = 2_000;

export function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value ?? null) ?? "null";
  } catch {
    return '"[unserializable result]"';
  }
}

export function truncate(raw: string, max: number): string {
  return raw.length > max ? `${raw.slice(0, max)}…` : raw;
}

export interface BoundedText {
  content: string;
  truncated: boolean;
  /** 這一筆實際佔用的額度(textWeight 的單位)。 */
  used: number;
}

/**
 * 把一筆結果收進上限內。`from` 是從第幾個字元開始(讀下一段時用)。
 *
 * 標注是重點,不是禮貌:模型看不到自己收到的是半份資料時,會把「列表只有三筆」當成事實。
 * 標注裡寫的下一步必須**真的能用**:`more` 是讀得到下一段的那個呼叫的 id;沒有的話(結果
 * 不是 read tool 來的)就不提。`hint` 是工具自己說的更好的讀法(AgentTool.moreHint)。
 */
export function boundedResult(raw: string, remaining: number, more?: { id: string; from?: number; hint?: string }): BoundedText {
  const from = more?.from ?? 0;
  const rest = raw.slice(from);
  const next = (at: number): string =>
    more ? ` To read on, call core.results.more with ${JSON.stringify({ id: more.id, from: at })}.${more.hint ? ` ${more.hint}` : ""}` : "";
  if (remaining <= 0) {
    return {
      content: `[omitted: no room left for tool results in this step; ${rest.length} characters were not shown.${next(from)}]`,
      truncated: true,
      used: 0,
    };
  }
  const weight = textWeight(rest);
  const affordable = weight <= remaining ? rest.length : Math.floor((remaining * rest.length) / weight);
  const limit = Math.min(TOOL_RESULT_MAX_CHARS, affordable);
  if (rest.length <= limit) return { content: rest, truncated: false, used: weight };
  const shown = rest.slice(0, limit);
  return {
    content: `${shown}\n…[cut off: this is characters ${from}–${from + limit} of ${raw.length}.${next(from + limit)} The part you have is incomplete; do not treat it as the whole.]`,
    truncated: true,
    used: textWeight(shown),
  };
}

/**
 * 一筆結果的卡片宣告(1.33.0)。**只在 tool 執行成功之後才呼叫**。
 *
 * 兩道關口,順序不能顛倒:
 *   1. try/catch 保險絲。一個壞掉的 display() 不該讓已經跑完的查詢消失;沒有卡片的答案
 *      仍然是答案,炸掉的一輪不是。
 *   2. agentDisplaySchema.safeParse —— 驗不過就丟掉並 console.error。**不截斷、
 *      不修補**:一張少了一半段落或畫著 NaN 的卡,比沒有卡更容易讓人讀錯數字,
 *      而使用者沒有任何線索知道它是壞的。錯要讓寫 tool 的人看見,不要讓看板的人
 *      承擔。
 */
export function resolveDisplay(
  tool: AgentTool,
  result: unknown,
  locale: Locale,
): AgentDisplay | undefined {
  if (!tool.display) return undefined;
  let raw: unknown;
  try {
    raw = tool.display(result, locale);
  } catch (e) {
    console.error(`[agent-loop] "${tool.name}".display failed`, e);
    return undefined;
  }
  if (raw === undefined) return undefined;
  const parsed = agentDisplaySchema.safeParse(raw);
  if (!parsed.success) {
    console.error(
      `[agent-loop] "${tool.name}".display returned an invalid shape`,
      parsed.error.issues.map(
        (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      ),
    );
    return undefined;
  }
  return parsed.data;
}

/**
 * 一個變更的人話摘要(確認卡的標題、「已經做了」那一行)。
 *
 * 由 code 產出,不另外要 LLM 寫:再問一次模型要多一次呼叫與多一次幻覺的機會,
 * 而確認卡是整個系統唯一「admin 據以按下確認」的字。模型自己的說法不會消失 ——
 * 它在 outcome.text 裡,面板照樣渲染在卡片上方。
 *
 * 依序:
 *   0. subject.summary:tool 查過站上的資料才說得清楚的那一句。
 *   1. tool.summarize(1.31.0):作者寫的 admin 語言短句。這是**該走的**那條。
 *   2. 退回推導:description 第一句(作者寫給人看的、必定與 tool 實際做的事一致)
 *      + args 預覽(讓「動的是哪一筆」看得見)。英文,但總比沒有好。
 *
 * summarize throw 或回空白就走 (2):一個壞掉的摘要函式不該讓變更本身消失 ——
 * 沒有摘要的確認卡等於要 admin 對著一團 JSON 按確認。
 */
export function changeSummary(
  tool: AgentTool,
  input: unknown,
  locale: Locale,
  subject?: AgentToolSubject | null,
): string {
  const known = subject?.summary?.trim();
  if (known) return truncate(known, SUMMARY_MAX_CHARS);
  if (tool.summarize) {
    try {
      const written = tool.summarize(input, locale);
      // 回非字串也走這裡(.trim() 會 throw),與「回空字串」同樣退回推導版。
      const trimmed = written.trim();
      if (trimmed.length > 0) {
        return truncate(trimmed, SUMMARY_MAX_CHARS);
      }
    } catch (e) {
      console.error(`[agent-loop] "${tool.name}".summarize failed`, e);
    }
  }
  const firstSentence = tool.description.split(". ")[0] ?? tool.description;
  const preview = truncate(jsonText(input), SUMMARY_ARGS_MAX_CHARS);
  return truncate(
    `${firstSentence.trim()} — ${preview}`,
    SUMMARY_MAX_CHARS,
  );
}

/**
 * 一次呼叫在畫面上叫什麼(進度、用過的工具、執行紀錄)。tool 沒有寫人看的說法就沒有:推導出來的
 * 英文說明加一團參數,不如直接顯示 tool 名。
 */
export function plainCall(tool: AgentTool, input: unknown, locale: Locale, subject?: AgentToolSubject | null): string | undefined {
  if (tool.kind === "read") return resolveLocalizedString(tool.label, locale);
  if (!tool.summarize && !subject?.summary) return undefined;
  const summary = changeSummary(tool, input, locale, subject);
  return subject?.title && !tool.privateText ? `${summary} · ${truncate(subject.title, 200)}` : summary;
}

/**
 * 確認卡的預覽:問 tool、過 agentPreviewSchema。tool 沒有 preview、它 throw、或回的形狀
 * 不合 → undefined(卡片顯示參數表)。預覽壞掉不能擋住變更本身。
 */
export async function changePreview(
  tool: AgentTool,
  ctx: AgentToolCtx,
  input: unknown,
): Promise<AgentPreview | undefined> {
  if (!tool.preview) return undefined;
  try {
    const parsed = agentPreviewSchema.safeParse(await tool.preview(ctx, input));
    return parsed.success ? parsed.data : undefined;
  } catch (e) {
    console.error(`[agent-loop] "${tool.name}".preview failed`, e);
    return undefined;
  }
}

/** 卡片上看的參數:長字截短並寫明少了多少。執行用的是 server 存的完整那一份。 */
export function displayArgs(value: unknown): unknown {
  if (typeof value === "string" && value.length > DISPLAY_ARG_MAX_CHARS) {
    return `${value.slice(0, DISPLAY_ARG_MAX_CHARS)}… (+${value.length - DISPLAY_ARG_MAX_CHARS})`;
  }
  if (Array.isArray(value)) return value.map(displayArgs);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, displayArgs(item)]));
  }
  return value;
}
