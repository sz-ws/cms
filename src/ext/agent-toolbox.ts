import { z } from "zod";
import { ASK_DESCRIPTION, askArgsObjectSchema } from "./agent-ask";
import { CODE_DESCRIPTION, codeArgsSchema } from "./agent-code";
import {
  MORE_DESCRIPTION,
  PLAN_DESCRIPTION,
  REVIEW_DESCRIPTION,
  moreArgsSchema,
  planArgsSchema,
  reviewArgsSchema,
  shelvedNote,
  toolGroup,
} from "./agent-run-tools";
import type { AgentTool, AgentToolRegistry } from "./agent-tools";
import { toWireToolName } from "./providers/ai";
import type { AiToolDef } from "./providers/ai";

// 交給模型的工具清單:registry 的那一份、loop 自己附加的合成工具、以及工具太多時哪些先收
// 起來。「模型叫了之後發生什麼」在 agent-loop.ts。

/** 工具宣告(JSON)超過這麼多字元,就只留 core.*,其餘改成要用才找。 */
export const TOOLS_INLINE_MAX_CHARS = 48_000;

/** 不論多少都要用才載入的群組:宣告很長(做區塊的規格就有七千多字),而多數對話用不到。 */
const ON_DEMAND_GROUPS: ReadonlySet<string> = new Set(["core.section"]);

// ---------------------------------------------------------------------------
// tools → JSON Schema
// ---------------------------------------------------------------------------

/**
 * zod → JSON Schema。zod 4 內建 `z.toJSONSchema()`,Phase A 的所有 schema 都避開了
 * pipe/transform,故無需自訂轉換器。
 *
 * `io:"input"` 是刻意的:餵給 LLM 的是它要**送進來**的形狀。`unrepresentable:"any"`
 * 讓表達不出來的節點退成 `{}`(接受任意值)而不是整份轉換失敗 —— 少一個型別約束的
 * 代價是模型可能送壞,而那由執行端的 zod 擋下並回報;整份轉換失敗的代價是這個
 * tool 對 LLM 消失,而且沒有任何錯誤訊息。
 *
 * `$schema` 濾掉:三家上游都不需要它,而某些 OpenAI-compatible 代理對未知頂層鍵
 * 會直接拒絕整份請求。
 */
function toJsonSchema(
  name: string,
  schema: z.ZodType,
): Record<string, unknown> {
  try {
    const raw = z.toJSONSchema(schema, {
      io: "input",
      unrepresentable: "any",
    }) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(raw).filter(([key]) => key !== "$schema"),
    );
  } catch (e) {
    // 走到這裡代表某個 tool 的 schema 用了轉不出來的構造 —— 是 bug,要看得見。
    // 但不讓它連累整輪對話:退成「任意物件」,args 仍由執行端的 zod 把關。
    console.error(`[agent-loop] cannot convert schema of "${name}"`, e);
    return { type: "object", additionalProperties: true };
  }
}

/** registry 的 tools → 餵給 LLM 的宣告。read 與 write 都在內(見檔頭)。 */
export function toAiToolDefs(tools: readonly AgentTool[]): AiToolDef[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: toJsonSchema(tool.name, tool.schema),
  }));
}

// ---------------------------------------------------------------------------
// 合成工具
// ---------------------------------------------------------------------------

/**
 * 反問卡的 tool 名。**不註冊進 AgentToolRegistry**,由 loop 在組 tool defs 時
 * 合成附加。
 *
 * registry 的語意是「可執行的工具」:每一筆都有 kind、有 schema、有 execute,而 AI 連線
 * (MCP)與確認卡認得的就是那份清單。core.ui.ask 永遠不執行 —— 它不讀資料也不寫
 * 資料,它是一次對話。註冊進去等於在「可執行清單」裡放一個永遠不能執行的成員,
 * 然後在每一個消費者(MCP、slash 選單、面板的工具清單、audit)各補一條例外。
 * 合成附加則反過來:模型看得到它,而所有把 registry 當成「這個站有哪些動作」的
 * 地方自然不會列到它 —— **那是要的效果,不是漏掉的接線**。
 */
export const CORE_UI_ASK = "core.ui.ask";

/**
 * JS 沙盒的 tool 名(§4.7)。理由與 CORE_UI_ASK 逐字相同,而且**更強**:
 * core.code.run 若真的進了 registry,就會有一條路在 server 上執行模型寫的程式碼 ——
 * 那正是整個設計要避免的事。不進 registry 讓那條路在程式碼裡不存在,而不是靠某個 if 擋住。
 */
export const CORE_CODE_RUN = "core.code.run";

/** 把準備好的變更交給人看。模型可以叫它;loop 收尾時也會自己補上這一個。 */
export const CORE_CHANGES_REVIEW = "core.changes.review";
export const CORE_PLAN_UPDATE = "core.plan.update";
export const CORE_RESULTS_MORE = "core.results.more";
/** 註冊在 registry 裡的那個搜尋工具(agent-tool-search.ts);loop 看它找到什麼就載入什麼。 */
export const CORE_TOOLS_FIND = "core.tools.find";

interface SyntheticTool {
  name: string;
  description: string;
  schema: z.ZodType;
}

/** 恆在的合成工具(附在**尾端**,順序固定 —— 清單一變,快取就要重寫)。 */
const SYNTHETIC_TOOLS: readonly SyntheticTool[] = [
  { name: CORE_UI_ASK, description: ASK_DESCRIPTION, schema: askArgsObjectSchema },
  { name: CORE_CODE_RUN, description: CODE_DESCRIPTION, schema: codeArgsSchema },
  { name: CORE_PLAN_UPDATE, description: PLAN_DESCRIPTION, schema: planArgsSchema },
  { name: CORE_CHANGES_REVIEW, description: REVIEW_DESCRIPTION, schema: reviewArgsSchema },
  { name: CORE_RESULTS_MORE, description: MORE_DESCRIPTION, schema: moreArgsSchema },
];

/** 停下來等人(或等瀏覽器)的那三個。 */
export const HALTING_TOOLS: ReadonlySet<string> = new Set([CORE_UI_ASK, CORE_CODE_RUN, CORE_CHANGES_REVIEW]);

/**
 * 這次對話的工具清單。
 *
 * 撞名時合成的讓位給註冊的那一筆:它是可執行的,而合成那一筆只會讓模型呼叫到別的東西。
 *
 * 收起來的工具靠 core.tools.find 找回來,所以站上沒有它時什麼都不收;什麼都沒收時,它也不必
 * 佔位子。
 */
export class Toolbox {
  private readonly defs: AiToolDef[];
  private readonly synthetic: SyntheticTool[];
  private readonly byWire: Map<string, string>;
  /** 不在清單裡、要用才載入的工具。空的 = 全部都在清單裡。 */
  readonly shelved: AgentTool[];

  constructor(
    private readonly registry: AgentToolRegistry,
    private readonly loaded: string[],
  ) {
    const tools = registry.list();
    this.defs = toAiToolDefs(tools);
    const onDemand = tools.filter((tool) => ON_DEMAND_GROUPS.has(toolGroup(tool.name)));
    const usual = this.defs.filter((def) => !onDemand.some((tool) => tool.name === def.name));
    const tooMany = JSON.stringify(usual).length > TOOLS_INLINE_MAX_CHARS;
    this.shelved = registry.get(CORE_TOOLS_FIND)
      ? tools.filter((tool) => onDemand.includes(tool) || (tooMany && !tool.name.startsWith("core.")))
      : [];
    this.synthetic = SYNTHETIC_TOOLS.filter((tool) => {
      if (!registry.get(tool.name)) return true;
      console.error(
        `[agent-loop] a registered tool is named "${tool.name}"; the synthetic one stands down`,
      );
      return false;
    });
    this.byWire = new Map(
      [...tools, ...this.synthetic].map((tool) => [toWireToolName(tool.name), tool.name]),
    );
  }

  /** 送給模型的那一份。已載入的接在最後、照載入順序:前面的部分不動,快取才讀得回來。 */
  list(): AiToolDef[] {
    const shelved = new Set(this.shelved.map((tool) => tool.name));
    const byName = new Map(this.defs.map((def) => [def.name, def]));
    return [
      ...this.defs.flatMap((def) => {
        if (shelved.has(def.name)) return [];
        if (def.name !== CORE_TOOLS_FIND) return [def];
        return shelved.size > 0 ? [{ ...def, description: def.description + shelvedNote(this.shelved) }] : [];
      }),
      ...this.synthetic.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: toJsonSchema(tool.name, tool.schema),
      })),
      ...this.loaded.flatMap((name) => (shelved.has(name) ? (byName.get(name) ?? []) : [])),
    ];
  }

  /** 模型叫的名字 → 正名。清單外的工具上游還原不了破折號,這裡補查一次。 */
  resolve(name: string): string {
    return this.registry.get(name) ? name : (this.byWire.get(name) ?? name);
  }

  isSynthetic(name: string): boolean {
    return this.synthetic.some((tool) => tool.name === name);
  }

  load(names: readonly string[]): void {
    for (const name of names) {
      if (!this.loaded.includes(name) && this.shelved.some((tool) => tool.name === name)) {
        this.loaded.push(name);
      }
    }
  }
}
