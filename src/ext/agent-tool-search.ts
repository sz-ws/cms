import { z } from "zod";
import { defineAgentTool } from "./agent-tools";
import type { AgentTool, AgentToolKind } from "./agent-tools";

// 依名稱與說明找工具。站上插件多的時候工具會有上百個,全部放進 prompt 又貴又難挑;先給常用的,
// 其他的用找的。要不要、什麼時候這樣做由呼叫端決定(面板的 loop)—— 這裡只有搜尋本身
// (findAgentTools,純函式)與把它包成工具的 core.tools.find。

export interface FoundTool {
  name: string;
  kind: AgentToolKind;
  /** 說明的開頭,夠判斷要不要用。 */
  description: string;
}

export interface FindToolsOptions {
  limit?: number;
  kind?: AgentToolKind;
}

export const FIND_TOOLS_DEFAULT_LIMIT = 8;
export const FIND_TOOLS_MAX_LIMIT = 20;
const DESCRIPTION_MAX = 240;
/** 查詢只看前面這麼多個詞,一段貼進來的長文不會變成幾千次比對。 */
const MAX_TERMS = 24;

const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/g;
// 每一個 tool 的說明都有的字,拿來比對只會讓每個都中。
const STOP_WORDS = new Set(["a", "an", "and", "by", "for", "from", "in", "is", "it", "of", "on", "one", "or", "the", "this", "to", "with"]);

/** 去掉常見的字尾,讓 orders / order、publishing / publish 對得上。只求兩邊一致,不求是真的字根。 */
function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** 英數照詞切(點、底線、連字號都是分隔);中文沒有空白,切成相鄰兩字。 */
function terms(text: string): string[] {
  const lower = text.toLowerCase();
  const words = (lower.match(/[a-z0-9]+/g) ?? []).filter((word) => !STOP_WORDS.has(word)).map(stem);
  const cjk = (lower.match(CJK_RUN_RE) ?? []).flatMap((run) =>
    run.length === 1 ? [run] : Array.from({ length: run.length - 1 }, (_, i) => run.slice(i, i + 2)),
  );
  return [...words, ...cjk];
}

function shortDescription(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > DESCRIPTION_MAX ? `${flat.slice(0, DESCRIPTION_MAX - 1)}…` : flat;
}

/**
 * 依相關程度排序。名稱中的詞比說明中的重;少見的詞比到處都有的詞重(「content」幾十個工具都有,
 * 「transfer」只有兩個)。直接打出工具名(點分或破折號)一定排第一。一個詞都沒中的不回。
 */
export function findAgentTools(
  tools: readonly AgentTool[],
  query: string,
  options: FindToolsOptions = {},
): FoundTool[] {
  const wanted = [...new Set(terms(query))].slice(0, MAX_TERMS);
  if (wanted.length === 0) return [];
  const limit = Math.min(Math.max(1, options.limit ?? FIND_TOOLS_DEFAULT_LIMIT), FIND_TOOLS_MAX_LIMIT);
  const exact = query.trim().toLowerCase().replaceAll("-", ".");

  const candidates = tools
    .filter((tool) => options.kind === undefined || tool.kind === options.kind)
    .map((tool) => ({ tool, name: new Set(terms(tool.name)), text: new Set(terms(tool.description)) }));
  const weight = new Map(
    wanted.map((term) => {
      const seen = candidates.filter((c) => c.name.has(term) || c.text.has(term)).length;
      return [term, Math.log(1 + candidates.length / (1 + seen))] as const;
    }),
  );

  return candidates
    .map(({ tool, name, text }) => {
      let score = tool.name.toLowerCase().replaceAll("-", ".") === exact ? Number.MAX_SAFE_INTEGER : 0;
      for (const term of wanted) {
        const value = weight.get(term) ?? 0;
        if (name.has(term)) score += 3 * value;
        else if (text.has(term)) score += value;
      }
      return { tool, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || (a.tool.name < b.tool.name ? -1 : 1))
    .slice(0, limit)
    .map(({ tool }) => ({ name: tool.name, kind: tool.kind, description: shortDescription(tool.description) }));
}

/**
 * core.tools.find。`list` 在呼叫時才問:工具清單在登錄組好之後才完整(也包含這個工具自己,
 * 結果裡拿掉)。
 */
export function toolSearchTool(list: () => readonly AgentTool[]): AgentTool {
  const NAME = "core.tools.find";
  return defineAgentTool({
    name: NAME,
    label: { en: "Look for the right tool", "zh-Hant": "找合適的工具" },
    description:
      "Find tools by what they do. Describe the job in a few words, in English for the best match " +
      '(e.g. "ship an order", "upload image"). Returns matching tool names with whether they only read or make changes. ' +
      "Use it when none of the tools you already have fits.",
    kind: "read",
    schema: z
      .object({
        query: z.string().min(2).max(200),
        kind: z.enum(["read", "write"]).optional(),
        limit: z.number().int().min(1).max(FIND_TOOLS_MAX_LIMIT).optional(),
      })
      .strict(),
    run: async (_ctx, args) => {
      const all = list().filter((tool) => tool.name !== NAME);
      const tools = findAgentTools(all, args.query, { limit: args.limit, kind: args.kind });
      return tools.length > 0
        ? { tools }
        : { tools, note: `Nothing matched among ${all.length} tools. Try other words, or core.extensions.list to see what this site has.` };
    },
  });
}
