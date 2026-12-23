import { z } from "zod";
import type { AgentTool } from "./agent-tools";

// loop 自己提供的四個工具(不在 registry、不碰站上資料)的參數形狀與給模型的說明。
// 與 agent-ask.ts / agent-code.ts 同一個位置:這裡是資料契約,「叫了之後發生什麼」在
// agent-loop.ts。

/** 任務清單。只是一份顯示與記憶用的清單,改它不會改到站上任何東西。 */
export const PLAN_DESCRIPTION = [
  "Keep a short task list for the work in front of you; the administrator watches it live.",
  "Use it when a request takes three or more steps, and skip it for quick questions.",
  "Every call replaces the whole list: send all steps with their current status, exactly one of them in_progress while you work.",
  "Mark a step done only when it has really happened. A change that is only staged is not done.",
  "Write the steps in the administrator's language, a few words each.",
].join(" ");

export const PLAN_MAX_STEPS = 20;

export const planArgsSchema = z
  .object({
    steps: z
      .array(
        z
          .object({
            text: z.string().trim().min(1).max(200),
            status: z.enum(["pending", "in_progress", "done"]),
          })
          .strict(),
      )
      .min(1)
      .max(PLAN_MAX_STEPS),
  })
  .strict();

/** 把準備好的變更交給管理員看。 */
export const REVIEW_DESCRIPTION = [
  "Show the administrator every change you have staged so far, on one card, and wait for their decision.",
  "The result says what happened to each item: done (with the tool's result), failed, rejected (sometimes with the administrator's reason) or not run.",
  "Call it when a later step needs the outcome of a staged change, for example the id of an entry that does not exist yet.",
  "You do not need it at the end: when you finish your answer, staged changes are shown for review automatically.",
].join(" ");

export const reviewArgsSchema = z.object({}).strict();

/** 讀一筆被截斷的結果的下一段。 */
export const MORE_DESCRIPTION =
  "Read the next part of a tool result that was cut off. The cut-off notice at the end of that result gives you the exact arguments. The read tool runs again, so the data is current.";

export const moreArgsSchema = z
  .object({
    /** 被截斷的那一次呼叫的 id。 */
    id: z.string().min(1).max(200),
    /** 從第幾個字元開始。 */
    from: z.number().int().min(0),
  })
  .strict();

export const findArgsSchema = z
  .object({ query: z.string().trim().min(1).max(200) })
  .strict();

/** tool 名去掉最後一段動詞:content.blog_post.get → content.blog_post。 */
export function toolGroup(name: string): string {
  return name.slice(0, name.lastIndexOf("."));
}

const FIND_GROUPS_MAX_CHARS = 3_000;

/** 說明裡直接列出有哪些群組:模型不必先猜關鍵字才知道站上有什麼。 */
export function findDescription(tools: readonly AgentTool[]): string {
  const counts = new Map<string, number>();
  for (const tool of tools) counts.set(toolGroup(tool.name), (counts.get(toolGroup(tool.name)) ?? 0) + 1);
  const groups = [...counts].map(([group, count]) => `${group} (${count})`).join(", ");
  const listed = groups.length > FIND_GROUPS_MAX_CHARS ? `${groups.slice(0, FIND_GROUPS_MAX_CHARS)}…` : groups;
  return (
    "This site has more tools than fit in your list. Find the ones you need by group name or keyword; " +
    "the matches are added to your tool list and you can call them from your next step on. " +
    `Tool groups not in your list: ${listed}.`
  );
}

const FIND_MAX_RESULTS = 12;

/** 關鍵字比對:群組或名字對上的排前面,其次是說明。中文不斷詞,所以整段比之外也比相鄰兩字。 */
export function findTools(tools: readonly AgentTool[], query: string): AgentTool[] {
  const words = query.toLowerCase().split(/[\s,./_-]+/).filter(Boolean);
  const terms = words.flatMap((word) =>
    /^[\x00-\x7f]+$/.test(word) || word.length <= 2
      ? [word]
      : [word, ...Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2))],
  );
  return tools
    .map((tool, index) => {
      const name = tool.name.toLowerCase();
      const description = tool.description.toLowerCase();
      const score = terms.reduce(
        (sum, term) => sum + (name.includes(term) ? 3 : 0) + (description.includes(term) ? 1 : 0),
        0,
      );
      return { tool, index, score };
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, FIND_MAX_RESULTS)
    .map((hit) => hit.tool);
}
