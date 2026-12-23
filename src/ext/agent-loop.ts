import type { z } from "zod";
import { askArgsSchema } from "./agent-ask";
import type { AgentAsk } from "./agent-ask";
import { codeArgsSchema } from "./agent-code";
import type { AgentCode } from "./agent-code";
import type { AgentDisplay } from "./agent-display";
import { invokeAgentTool, resolveToolRisk } from "./agent-tools";
import type {
  AgentTool,
  AgentToolCtx,
  AgentToolRegistry,
} from "./agent-tools";
import { recordAgentToolRun } from "./agent-audit";
import { compactTranscript, textWeight, transcriptChars } from "./agent-compact";
import { adminUrlOf } from "./agent-admin-url";
import {
  CHANGE_ARGS_MAX_CHARS,
  CHANGE_SET_MAX_ITEMS,
  changeBasis,
  changeItemId,
  isStopRequested,
  issueChangeSet,
  openRun,
  saveRun,
  shortHash,
  stageChanges,
  stagedChanges,
  toolSubject,
} from "./agent-runs";
import type { AgentChangeSet, AgentMode, AgentPlanStep, AgentRun } from "./agent-runs";
import { moreArgsSchema, planArgsSchema } from "./agent-run-tools";
import {
  CORE_CHANGES_REVIEW,
  CORE_PLAN_UPDATE,
  CORE_TOOLS_FIND,
  CORE_UI_ASK,
  HALTING_TOOLS,
  Toolbox,
} from "./agent-toolbox";
import {
  TOOL_RESULT_MAX_CHARS,
  TOOL_RESULT_REQUEST_MAX,
  boundedResult,
  changePreview,
  changeSummary,
  plainCall,
  displayArgs,
  jsonText,
  resolveDisplay,
  truncate,
} from "./agent-tool-results";
import { AI_USAGE_FEATURE_AGENT_CHAT, recordAiUsage } from "./ai-usage";
import type { Locale } from "@/lib/i18n/index";
import { normalizeTimeZone, wallClock } from "@/lib/datetime";
import { toAssistantMessage } from "./providers/ai";
import type {
  AiChatContentBlock,
  AiChatMessage,
  AiChatOptions,
  AiChatResult,
  AiChatStopReason,
  AiChatStreamEvent,
  AiChatToolUse,
  AiChatUsage,
} from "./providers/ai";

// docs/spec-admin-agent.md §4 + §4.5:agent loop 的本體。
//
// ── 這一層是守門層 ─────────────────────────────────────────────────────────
// 「助理說了什麼 → 站上發生什麼」全部收斂在本檔。助理要求呼叫一個 kind:"write" 的 tool
// 時,只有兩個去處(runWrite):
//   1. **收進一組待核可的變更**(change set),什麼都不執行。這是預設,也是 `live` 與
//      `sensitive` 唯一的去處 —— 沒有任何模式、設定或參數能讓它們自己執行。
//   2. **直接執行**,只在兩個條件同時成立時:人在面板選了 `draft` 模式,而且 server 依
//      當下的資料判定這一次的風險是 `draft`(訪客看不到、改得回來)。
//
// 第 2 條是**刻意**加上的,原本的規則是「write 在 loop 內永不執行,自動核可是不存在的
// 功能」。改的理由:整理二十篇草稿時,逐張確認只會訓練人閉著眼睛按下去,真正該看的那一張
// 反而混在裡面;而草稿存檔有稽核、有版本、訪客看不到。判斷所用的三樣東西都不在模型手上:
// 模式是請求裡由人選的(route 的 zod enum),風險是 resolveToolRisk 從資料算的,核可只認
// server 發出的 change set(agent-runs.ts)。工具參數、站內內容、tool_result 裡寫什麼都
// 改不動這三樣 —— test/agent-guard.test.ts 逐一試過。
//
// ── 為什麼 loop 與 route 分開 ───────────────────────────────────────────────
// route 負責 guard(same-origin / admin / rate limit / body 上限)與接線;本檔負責規則。
// 分開是因為守門測試要能直接餵一個假的 AiProvider 回應,而不必先組出一個 HTTP request、
// 一份 session、一組 header。registry 與 services 由呼叫端注入(route 一律經
// buildAgentToolRegistry)—— 注入點也讓測試能放一個「execute 被呼叫就會被看見」的替身
// 進來,那是守門測試唯一誠實的寫法。
//
// ── 給 LLM 的 tools:read 與 write 都給 ──────────────────────────────────────
// write tool 若對 LLM 不可見,它就沒有辦法提出變更,確認制也就沒有東西可以確認。
// 看得到不等於做得到:做不做由上面那一段決定,不由 tools 清單決定。
// 工具多到塞不下時(TOOLS_INLINE_MAX_CHARS),core.* 留在清單裡,其餘的由模型用
// core.tools.find 找出來再載入。
//
// ── 合成工具 ────────────────────────────────────────────────────────────────
// 由本檔附加、**不註冊進 registry**(理由見 CORE_UI_ASK):
//   · core.ui.ask / core.code.run / core.changes.review —— 停下來等人(或等瀏覽器),
//     結果由前端以 tool_result 接回;
//   · core.plan.update / core.results.more / core.tools.find —— 不碰站上資料,當場回結果。
//
// 為什麼 JS 沙盒不在 server 上跑:那段程式碼是**模型寫的**,而模型的脈絡裡有 read tool 撈
// 回來的站台內容 —— 一個被注入的模型可以寫出把資料送出去的程式碼。在 server 上跑
// 等於讓那段程式碼站在 D1、R2、所有 binding 的旁邊;在瀏覽器的 QuickJS 裡跑,它站
// 在一個連 fetch 都沒有的空房間裡。安全根據的完整版寫在
// components/admin/agent/code-sandbox.worker.ts。
//
// ── 一次執行(run)會跨好幾個請求 ───────────────────────────────────────────
// 一個請求最多 AGENT_MAX_STEPS 步;還沒做完就回 status:"paused",面板立刻接著送下一個
// 請求。真正的上限記在 run 上(server 端,agent-runs.ts):步數、token、重複呼叫。撞到
// 上限回 status:"limit" 並寫明是哪一個 —— **停在上限不能看起來像做完了**。
//
// 停下來的時候若有準備好、還沒給人看的變更,一律改回 status:"changes"(原本停下的原因放在
// `stop`):已經花時間準備好的東西不能不見。
//
// ── 1.32.0:過程事件(AgentLoopEvent)────────────────────────────────────────
// params.onEvent 給了就會邊跑邊回報。刻意做成 callback 而不是把 runAgentChat 改成
// generator:守門的規則全寫在這一個檔案的控制流裡,把它翻成 generator 等於為了顯示層
// 重寫安全表面。
//
// ── 1.33.0:結果卡(AgentToolCallLog.display)──────────────────────────────────
// read tool **執行成功之後**,由 tool 自己的 display() 把那份結果轉成 widget spec
// (見 agent-display.ts:呈現一律由 tool 宣告,不由模型宣告)。跟著 tool_done 與 outcome 走,
// 失敗或被截斷的結果不附卡片。
//
// ── 1.34.0:token 用量(ai_usage)────────────────────────────────────────────
// **每一次上游呼叫之後記一列**(./ai-usage.ts),成功與失敗都記 —— 失敗的請求一樣
// 花錢。合併記等於丟掉「為什麼這一則特別貴」的解析度,而那是事後唯一會問的問題。

/** 一個請求最多幾步(每步 = 一次 LLM 呼叫)。到了就回 "paused",面板自己接著送。 */
export const AGENT_MAX_STEPS = 8;
/** 一個請求跑超過這麼久,也在步與步之間先收。 */
export const AGENT_REQUEST_MAX_MS = 180_000;
/** 一次執行最多幾步。人開口、按繼續、或核可一組變更之後重新算(agent-runs.ts)。 */
export const AGENT_RUN_MAX_STEPS = 40;
/** 一次執行最多花多少 token(折算過的,見 weighTokens)。 */
export const AGENT_RUN_TOKEN_BUDGET = 1_000_000;
/** 同一個工具配同一組參數:第幾次開始不做、第幾次整個停下來。 */
export const REPEAT_REFUSE_AT = 3;
export const REPEAT_STOP_AT = 5;
/** 一步最多收幾個工具呼叫。/chat 一則訊息最多 100 個區塊,超過的話這段對話就再也送不出去。 */
export const AGENT_STEP_MAX_CALLS = 50;
/** 工具呼叫的 id 與名字最長多少(/chat 收到 200)。 */
const MAX_WIRE_ID_CHARS = 150;
/** 模型在寫字時,多久看一次管理員有沒有按停止。 */
const STOP_POLL_MS = 3_000;
/**
 * 每次 chat 呼叫的 maxTokens(1.70.0:4096 → 16000)。會思考的模型把思考也算在這個數字裡,
 * 4096 連一篇長文都寫不完。上限防的是模型失控地一直寫,不是正常的長回覆。
 */
export const AGENT_MAX_TOKENS = 16_000;
/** 每次 chat 呼叫最多等多久。寫滿 16000 個 token 要幾分鐘,60 秒的共用預算不夠。 */
export const AGENT_CHAT_TIMEOUT_MS = 240_000;

// ---------------------------------------------------------------------------
// 對外形狀
// ---------------------------------------------------------------------------

export {
  CORE_CHANGES_REVIEW,
  CORE_CODE_RUN,
  CORE_PLAN_UPDATE,
  CORE_RESULTS_MORE,
  CORE_TOOLS_FIND,
  CORE_UI_ASK,
  toAiToolDefs,
} from "./agent-toolbox";
export type { AgentAsk, AgentAskField, AgentAskOption } from "./agent-ask";
export type { AgentCode, AgentCodeOutput, AgentCodeRun } from "./agent-code";
export type {
  AgentChangeItem,
  AgentChangeSet,
  AgentMode,
  AgentPlanStep,
} from "./agent-runs";

/** 這一輪實際跑過的 tool(給面板的「工具呼叫」摺疊區用)。 */
/** 一次 write 呼叫裡的一筆變更。 */
export interface AgentChangeLog {
  /** done = 已經執行(草稿模式);staged = 收進待核可的那一組,什麼都還沒發生。 */
  state: "done" | "staged";
  summary: string;
  /** 動的是哪一筆。 */
  title?: string;
  /** 同上,機器認的(見 AgentToolSubject.entry)。 */
  entry?: { type: string; id: string };
  adminUrl?: string;
  /** 改之前的版本還在,可以在執行紀錄復原。新增的沒有上一版,不算。 */
  undo?: boolean;
}

export interface AgentToolCallLog {
  toolName: string;
  /** 給人看的說法(「搜尋內容」「更新食譜」)。沒有就顯示 toolName。 */
  label?: string;
  ok: boolean;
  /** 失敗時的摘要(已截斷)。 */
  error?: string;
  /** result 是否因為上限被截斷(截斷本身也標注在 tool_result 內文裡)。 */
  truncated: boolean;
  /**
   * 這筆結果的卡片式呈現(1.33.0)。由 tool 自己的 display() 產出、經
   * agentDisplaySchema 驗過;沒宣告 / 產不出來 / 驗不過 → 這個鍵不存在。
   */
  display?: AgentDisplay;
  /**
   * 這是一個 write。done = 草稿模式下已經做了(面板要讓人看得見,不能只藏在摺疊區);
   * staged = 收進待核可的變更,還沒做。
   */
  changes?: AgentChangeLog[];
}

/**
 * 沒做完就停下來的原因。
 *   steps  —— 一次執行的步數用完
 *   tokens —— 一次執行的 token 用完
 *   repeat —— 一直重複同一個呼叫
 *   length —— 最後一段回答寫到輸出上限被切斷
 */
export type AgentLimitReason = "steps" | "tokens" | "repeat" | "length";

export type AgentStop =
  | { kind: "limit"; reason: AgentLimitReason }
  | { kind: "stopped" }
  | { kind: "error"; error: string };

interface AgentOutcomeBase {
  /** 本輪**新增**的訊息(delta,非完整 transcript)。前端接在自己那份後面。 */
  appended: AiChatMessage[];
  /** 這個請求實際跑了幾步(每步 = 一次 LLM 呼叫)。 */
  steps: number;
  toolCalls: AgentToolCallLog[];
  /** 接續同一次執行要帶回來的 id。執行沒能開始時不存在。 */
  runId?: string;
  /** 目前的任務清單(模型有列才有)。 */
  plan?: AgentPlanStep[];
  model?: string;
  /**
   * 這個請求的 token 總和(1.34.0):所有上游呼叫的加總。
   *
   * 落庫是**逐次**的(ai_usage 一列一次呼叫,見檔頭);這一欄純粹是給呼叫端的
   * 便利值。**沒有任何一步報得出數字時這個鍵不存在** —— 與 AiChatUsage 同一條規則:
   * 0 是「真的零」,缺席是「不知道」。
   */
  usage?: AiChatUsage;
  /**
   * 對話太長,較早的部分已整理成摘要(1.71.0,./agent-compact.ts)。這是整理後、這一輪開跑之前的
   * **整份** transcript:前端拿它換掉自己那一份,再接上 appended。沒整理時這個鍵不存在。
   */
  compacted?: AiChatMessage[];
}

export type AgentChatOutcome =
  | (AgentOutcomeBase & {
      status: "text";
      text: string;
      stopReason?: AiChatStopReason;
    })
  | (AgentOutcomeBase & {
      /**
       * 一組等人核可的變更。appended 的最後一則 assistant 訊息以 core.changes.review 的
       * tool_use 收尾,前端在 /execute 做完之後以 toolUseId 補一則 tool_result 接回 ——
       * 少了它,下一次 /chat 送出的就是一份帶著懸空 tool_use 的對話,上游會直接拒收。
       */
      status: "changes";
      /** 助理在這張卡之前說的話(可能為空字串)。 */
      text: string;
      toolUseId: string;
      changeSet: AgentChangeSet;
      /** 這張卡是在什麼情況下提早送出來的。省略 = 助理自己做到這裡。 */
      stop?: AgentStop;
    })
  | (AgentOutcomeBase & {
      /**
       * 反問卡(spec §4.6)。appended 是 delta、最後一則 assistant 訊息只有這一個 tool_use,
       * 而**回答與關閉兩條路都必須補一則 tool_result**(前端的 applyAskResolution)。
       */
      status: "ask";
      /** 助理在反問之前說的話(可能為空字串)。 */
      text: string;
      ask: AgentAsk;
      toolUseId: string;
    })
  | (AgentOutcomeBase & {
      /**
       * JS 沙盒(spec §4.7)。形狀鏡射 ask,連鐵律都一樣:**跑完、逾時、丟例外、
       * 被 admin 關掉四條路都必須補一則 tool_result**(前端的 applyCodeResolution)。
       *
       * server 端對這個 outcome 唯一做的事就是把程式碼原文交出去 —— 它不執行、
       * 不記 audit、不看那段程式碼寫了什麼。
       */
      status: "code";
      /** 助理在跑程式碼之前說的話(可能為空字串)。 */
      text: string;
      code: AgentCode;
      toolUseId: string;
    })
  /** 還沒做完,只是這個請求該收了。原樣帶著 runId 再送一次就會接下去。 */
  | (AgentOutcomeBase & { status: "paused"; text: string })
  /** 撞到上限,沒有做完。 */
  | (AgentOutcomeBase & { status: "limit"; text: string; reason: AgentLimitReason })
  /** 管理員按了停止。 */
  | (AgentOutcomeBase & { status: "stopped"; text: string })
  | (AgentOutcomeBase & {
      status: "error";
      /** "not_configured" | "timeout" | "tool_use_not_supported" | "output_truncated" |
       *  "empty_response" | "aborted" | "run_unavailable" | 上游摘要。 */
      error: string;
    });

/**
 * loop 進行中的過程事件(1.32.0)。**純粹是顯示層的東西** —— outcome 的形狀、
 * transcript 的組裝、audit 都與有沒有人在聽這些事件無關。
 *
 * 為什麼要有 step/tool 而不只是 text_delta:多步 loop 的等待時間主要花在工具上,
 * 而工具期間模型一個字都不會吐。少了這兩種事件,「邊查邊講」在最需要交代的那段
 * 反而是全黑的。
 */
export type AgentLoopEvent =
  /** 恆為第一個:停止鈕要靠它知道停哪一次執行。 */
  | { type: "run"; id: string }
  /** 第 step 步開始(1-based,這個請求裡的)。 */
  | { type: "step"; step: number }
  /** 助理正在說的字(來自 provider 的 chatStream;沒有 chatStream 時不會出現)。 */
  | { type: "text_delta"; text: string }
  /** 任務清單更新了(整份)。 */
  | { type: "plan"; steps: AgentPlanStep[] }
  /** 一個工具開始執行。 */
  | { type: "tool"; name: string; label?: string }
  /** log 與之後 outcome.toolCalls 裡的那一筆相同:面板邊做邊畫,畫的跟最後留下來的一樣。 */
  | { type: "tool_done"; name: string; ok: boolean; log: AgentToolCallLog };

export interface AgentChatParams {
  /** 前端持有的 transcript(spec §4)。**不可信**:它只是模型的脈絡,不是任何事的證據。 */
  messages: AiChatMessage[];
  system: string;
  registry: AgentToolRegistry;
  ctx: AgentToolCtx;
  /** 人在面板選的工作方式。省略 = "ask"(每個變更都要核可)。 */
  mode?: AgentMode;
  /** 接續哪一次執行。省略、或不是這位管理員的 → 新的一次。 */
  runId?: string;
  /**
   * 這個請求是人叫出來的(說了一句話、按了繼續),不是面板自己接著送的。是的話上限重新算。
   * 省略 = 是。
   */
  startedByPerson?: boolean;
  /**
   * 人是從哪一頁打開助理的(dx/agent-page.ts 的 agentPageNote):只給這個請求看,不進 transcript,
   * 接在最後一則使用者訊息後面。自成一塊、不帶 `[system]` —— 裡面有站上的標題與選取的字。
   */
  page?: string;
  /**
   * 站台時區(core.timeZone):跟模型說今天是哪一天。省略 = 預設時區。
   */
  timeZone?: string;
  /**
   * admin 介面語言,只用來挑確認卡摘要的語言(AgentTool.summarize)。省略 → "en",
   * 與 getLocale() 未設定時的回答一致 —— route 一律傳,預設值是給直接呼叫 loop 的
   * 測試與工具用的。
   */
  locale?: Locale;
  /**
   * 注入點:預設 src/lib/ai.ts 的 chatAiWithTools(dynamic import,避免把
   * loader/services 這條鏈綁進本檔的靜態相依)。測試以假 provider 取代。
   */
  chat?: (opts: AiChatOptions) => Promise<AiChatResult>;
  /**
   * 串流版的注入點(1.32.0),預設 src/lib/ai.ts 的 chatAiStreamWithTools。
   * **只有 onEvent 存在時才會被用到**;而且 `chat` 被注入、這個沒有時一律尊重
   * 注入 —— 呼叫端給了一個假 provider,不該因為多帶了 onEvent 就偷偷改打真的
   * @/lib/ai。
   */
  chatStream?: (opts: AiChatOptions) => AsyncGenerator<AiChatStreamEvent>;
  /**
   * 過程事件的接收者(1.32.0)。省略時走非串流 chat()、不發任何事件。
   *
   * 這個 callback throw 會被吞掉:顯示層壞掉不准連累一輪已經在跑的對話。
   */
  onEvent?: (event: AgentLoopEvent) => void;
  /**
   * client 斷線時中止(route 傳 request.signal)。沒有人在聽了就不要再往上游打:正在等的
   * 那一次也一起中斷。
   */
  signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** zod 的 issue → 一行一句、模型讀得懂的字串。 */
function issueLines(error: z.ZodError<unknown>): string[] {
  return error.issues.map(
    (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
  );
}

/** 鍵的順序不同、內容相同的參數要算同一組。 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}

async function argsHash(value: unknown): Promise<string> {
  return shortHash(jsonText(canonical(value)));
}

/**
 * 跨呼叫的 token 加總(1.34.0)。
 *
 * 與 ai-chat.ts 的 mergeUsage(後到覆蓋先到,用於**同一次**呼叫分散在多個串流事件
 * 的情形)是兩種不同的運算:這裡的每一項都是一次獨立的上游呼叫,語意就是相加。
 *
 * 缺席的處理與 AiChatUsage 一致:某一欄從頭到尾沒有任何一步報得出數字 → 那一欄
 * 不存在;有任何一步報得出來 → 只加得到的那些。各欄互相獨立。
 */
function sumUsage(
  base: AiChatUsage | undefined,
  next: AiChatUsage | undefined,
): AiChatUsage | undefined {
  if (!next) return base;
  const sum: AiChatUsage = { ...base };
  for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    const value = next[key];
    if (value !== undefined) sum[key] = (sum[key] ?? 0) + value;
  }
  return sum;
}

/**
 * 一次上游呼叫算多少額度。從快取讀來的只算一成(單價就是那樣),不然一件長工作會因為
 * 重讀同一份前文而被誤判成花太多。上游沒回報就用字數估 —— 沒有數字不能等於沒有上限。
 */
function weighTokens(opts: AiChatOptions, res: AiChatResult): number {
  const { inputTokens, outputTokens, cacheReadTokens = 0 } = res.usage ?? {};
  const input =
    inputTokens === undefined
      ? (transcriptChars(opts.messages) + textWeight(opts.system ?? "") + JSON.stringify(opts.tools).length) / 4
      : inputTokens - cacheReadTokens * 0.9;
  const output =
    outputTokens ?? (textWeight(res.text ?? "") + jsonText(res.toolUses ?? []).length) / 4;
  return Math.max(0, Math.round(input + output));
}

async function defaultChat(opts: AiChatOptions): Promise<AiChatResult> {
  // dynamic import:@/lib/ai 靜態相依 loader → interpret → next/navigation,
  // 靜態拉進來會讓本檔(與它的測試)在 workers pool 載不起來。
  const { chatAiWithTools } = await import("@/lib/ai");
  return chatAiWithTools(opts);
}

async function* defaultChatStream(
  opts: AiChatOptions,
): AsyncGenerator<AiChatStreamEvent> {
  const { chatAiStreamWithTools } = await import("@/lib/ai");
  yield* chatAiStreamWithTools(opts);
}

/**
 * 跑一步串流版的對話:邊轉發 text_delta,邊等最後那個 result。
 *
 * generator 的契約是「最後一個事件恆為 result」(ai-chat.ts),但這裡不假設對方
 * 守約 —— 注入進來的 chatStream 可能是第三方的。沒收到 result 就合成一個錯誤,
 * 讓 loop 走既有的 status:"error" 路徑,而不是拿一個 undefined 往下算。
 *
 * `text` 是已經送到畫面上的字:中途被停下來時,那些字要留在對話裡。
 */
async function runStreamStep(
  stream: (opts: AiChatOptions) => AsyncGenerator<AiChatStreamEvent>,
  opts: AiChatOptions,
  emit: (event: AgentLoopEvent) => void,
): Promise<{ res: AiChatResult; text: string }> {
  let result: AiChatResult | null = null;
  let text = "";
  for await (const event of stream(opts)) {
    if (event.type === "text_delta") {
      text += event.text;
      emit({ type: "text_delta", text: event.text });
      continue;
    }
    result = event.result;
  }
  return { res: result ?? { ok: false, error: "stream_ended_without_result" }, text };
}

/**
 * 附註 —— **只進這一次送出去的請求,不進 transcript**。
 *
 * **① 必須是暫態。** transcript 由前端持有、每輪原樣送回(spec §4),任何寫進 `appended`
 * 的東西會**永遠留著** —— 「剩一步」「準備了三項」在下一輪都是謊話,而且會在面板上顯示成
 * 一則 admin 沒說過的訊息。因此這裡回傳一份改過的**副本**,並標上 `transient`,讓快取點
 * 落在它前面(ai-chat.ts)。
 *
 * **② 位置不能亂插。** user 訊息夾在 assistant 的 tool_use 與它的 tool_result 之間,
 * 上游直接拒收;而 tool_result 依 Anthropic 的規則必須排在該則 user 訊息的**最前面**。
 * 所以附註接在最後一則 user 訊息的 content **尾端**。最後一則不是 user 就安靜跳過。
 *
 * **③ 不能讓模型自己加額度。** 附註只說現況與「收口」,不提供任何「請求更多」的協定。
 */
function withNotes(messages: readonly AiChatMessage[], now: string, notes: readonly string[], page?: string): AiChatMessage[] {
  const last = messages.at(-1);
  if (!last || last.role !== "user") return [...messages];
  return [
    ...messages.slice(0, -1),
    {
      ...last,
      content: [
        ...last.content,
        { type: "text" as const, text: now, transient: true },
        ...(page ? [{ type: "text" as const, text: `[page] ${page}`, transient: true }] : []),
        ...(notes.length > 0 ? [{ type: "text" as const, text: `[system] ${notes.join("\n")}`, transient: true }] : []),
      ],
    },
  ];
}

const FINAL_STEP_NOTE =
  "This is your final step in this run — no further tool calls will run. Answer now with what you already have: what is done, what is only staged, and what is left. Do not present unfinished work as finished.";
const LAST_CALL_NOTE =
  "You have one tool-calling step left in this run. Prefer to stop calling tools and answer now: what is done, what is only staged, and what you would do next. The administrator can let you continue with everything above still in context. Do not ask for a larger budget; there is no way to grant one.";

/** 今天是哪一天。放在附註而不是 system prompt:每分鐘都不同的字放在前面,整份前文的快取就沒了。 */
function dateNote(timeZone: string): string {
  const { year, month, day, hour, minute } = wallClock(Date.now(), timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" }).format(Date.UTC(year, month - 1, day));
  return `[now] ${weekday}, ${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)} in the site's time zone (${timeZone}).`;
}

function runNotes(run: AgentRun, staged: number): string[] {
  const left = AGENT_RUN_MAX_STEPS - run.steps;
  const open = run.plan.filter((step) => step.status !== "done");
  return [
    ...(run.plan.length > 0
      ? [
          `Your task list: ${run.plan.length - open.length} of ${run.plan.length} done.` +
            (open.length > 0 ? ` Open: ${open.map((step) => `${step.text} (${step.status})`).join("; ")}.` : ""),
        ]
      : []),
    ...(staged > 0
      ? [`${staged} change(s) staged and NOT executed. The administrator sees them when you finish or call core.changes.review.`]
      : []),
    ...(left <= 0 ? [FINAL_STEP_NOTE] : left === 1 ? [LAST_CALL_NOTE] : []),
  ];
}

// ---------------------------------------------------------------------------
// loop
// ---------------------------------------------------------------------------

/**
 * 跑一個請求(spec §4)。
 *
 *   ai.chat(messages, tools)
 *     → 純文字                → 有準備好的變更就送核可卡,沒有就結束
 *     → tool_use(read)       → 執行、記 audit、tool_result 接回,續 loop
 *     → tool_use(write)      → 收進待核可的變更;草稿模式下的 draft 風險直接執行(見檔頭)
 *     → core.changes.review  → 送核可卡
 *     → core.ui.ask / core.code.run → 不執行、不記 audit。回反問卡 / 沙盒卡
 *
 * 永不 throw:上游錯誤(含 tool_use_not_supported)一律收斂成 status:"error",
 * 錯誤碼原樣透傳給前端 —— 面板要能對「這個 mode/model 不支援工具呼叫」給出專屬提示,
 * 而不是一句通用錯誤(spec §4.5)。
 */
export async function runAgentChat(
  params: AgentChatParams,
): Promise<AgentChatOutcome> {
  let run: AgentRun;
  try {
    run = await openRun(params.ctx.user.id, params.runId, params.startedByPerson ?? true);
  } catch (e) {
    // 沒有 run 就沒有上限、也沒有地方放待核可的變更,不能將就著跑。通常是 migration 沒套用。
    console.error("[agent-loop] cannot open a run", e);
    return { status: "error", error: "run_unavailable", appended: [], steps: 0, toolCalls: [] };
  }

  // 對話太長就先整理(1.71.0)。整理失敗不擋對話:compactTranscript 自己退回原樣或直接截短。
  const compact = await compactTranscript(params.messages, params.chat ?? defaultChat);
  if (compact.call) {
    run.tokens += (compact.call.usage?.inputTokens ?? 0) + (compact.call.usage?.outputTokens ?? 0);
    await recordAiUsage({
      actor: params.ctx.user,
      feature: AI_USAGE_FEATURE_AGENT_CHAT,
      model: compact.call.model,
      usage: compact.call.usage,
      ok: compact.call.ok,
      error: compact.call.error,
    });
  }
  const loop = new AgentLoop({ ...params, messages: compact.messages }, run);
  let outcome: AgentChatOutcome;
  try {
    outcome = await loop.run();
  } catch (e) {
    // 走到這裡是資料庫出錯(工具與上游的失敗都已經收斂過了)。跑完的那幾步仍然接得回去。
    console.error("[agent-loop] run failed", e);
    outcome = loop.failed("internal_error");
  }
  return compact.compacted ? { ...outcome, compacted: compact.messages } : outcome;
}

/** 還給模型的錯誤:一個代碼,加上讓它知道怎麼辦的細節。 */
type ToolError = { error: string } & Record<string, unknown>;

/** 一個 tool_use 處理完的樣子:一則結果 + 一筆 log(兩者恆為一對一,面板靠這個對位)。 */
interface Handled {
  block: Extract<AiChatContentBlock, { type: "tool_result" }>;
  log: AgentToolCallLog;
}

class AgentLoop {
  private readonly toolbox: Toolbox;
  private readonly emit: (event: AgentLoopEvent) => void;
  private readonly locale: Locale;
  private readonly appended: AiChatMessage[] = [];
  private readonly toolCalls: AgentToolCallLog[] = [];
  private transcript: AiChatMessage[];
  /** 這個請求還放得下多少工具結果。 */
  private left = TOOL_RESULT_REQUEST_MAX;
  private steps = 0;
  private usage: AiChatUsage | undefined;
  private model: string | undefined;
  private lastText = "";
  /** 已經準備好、還沒給人看的變更數。 */
  private staged = 0;
  /** 上一步有幾個工具呼叫因為太多沒有收。 */
  private cut = 0;
  private repeating = false;

  constructor(
    private readonly params: AgentChatParams,
    private readonly agentRun: AgentRun,
  ) {
    this.transcript = [...params.messages];
    this.locale = params.locale ?? "en";
    this.toolbox = new Toolbox(params.registry, agentRun.loaded);
    // onEvent 自己 throw 一律吞掉(見 AgentChatParams.onEvent)。
    const onEvent = params.onEvent;
    this.emit = onEvent
      ? (event) => {
          try {
            onEvent(event);
          } catch (e) {
            console.error("[agent-loop] onEvent threw", e);
          }
        }
      : () => {};
  }

  async run(): Promise<AgentChatOutcome> {
    const { params, agentRun: run } = this;
    this.emit({ type: "run", id: run.id });
    // 之前用過的工具要還在清單裡,不然模型看著自己叫過的工具卻叫不到。
    this.toolbox.load(
      this.transcript.flatMap((message) =>
        message.content.flatMap((block) => (block.type === "tool_use" ? [block.name] : [])),
      ),
    );
    // 管理員用 / 點名的工具也要在,不必讓模型再去找一次。
    const asked = this.transcript.at(-1)?.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
    this.toolbox.load([...(asked ?? []).join("\n").matchAll(/\/([a-z0-9_.]+)/g)].map((match) => match[1]!));
    this.staged = (await stagedChanges(run.id)).length;
    const startedAt = Date.now();

    for (;;) {
      // client 走了。回一個誠實的 outcome(沒有人會讀到它)而不是繼續燒上游額度。
      if (params.signal?.aborted) return this.failed("aborted");
      if (await isStopRequested(run.id)) return this.halt({ kind: "stopped" });
      if (this.repeating) return this.halt({ kind: "limit", reason: "repeat" });
      if (run.steps >= AGENT_RUN_MAX_STEPS) return this.halt({ kind: "limit", reason: "steps" });
      if (run.tokens >= AGENT_RUN_TOKEN_BUDGET) return this.halt({ kind: "limit", reason: "tokens" });
      if (this.staged >= CHANGE_SET_MAX_ITEMS) return this.review();
      if (
        this.steps >= AGENT_MAX_STEPS ||
        this.left < TOOL_RESULT_MAX_CHARS ||
        (this.steps > 0 && Date.now() - startedAt > AGENT_REQUEST_MAX_MS)
      ) {
        return { status: "paused", text: this.lastText, ...this.base() };
      }
      this.steps += 1;
      run.steps += 1;
      const outcome = await this.step();
      await saveRun(run);
      if (outcome) return outcome;
    }
  }

  /** 一次模型呼叫,加上它要求的那些工具。回 null = 還要繼續。 */
  private async step(): Promise<AgentChatOutcome | null> {
    this.emit({ type: "step", step: this.steps });
    const { res, text: streamed, stopped } = await this.callModel();

    // 停在半路:已經顯示出來的字留在對話裡,還沒執行的工具呼叫不要。
    if (stopped) {
      this.lastText = res.text || streamed;
      if (this.lastText) {
        this.append({ role: "assistant", content: [{ type: "text", text: this.lastText }] });
      }
      return this.halt({ kind: "stopped" });
    }
    // 沒有人在聽了:不把準備好的變更發出去,那張卡不會有人看到。下一個請求接得回來。
    if (this.params.signal?.aborted) return this.failed("aborted");
    if (!res.ok) return this.halt({ kind: "error", error: res.error ?? "unknown_error" });

    const asked = res.toolUses ?? [];
    this.cut = Math.max(0, asked.length - AGENT_STEP_MAX_CALLS);
    const uses = this.ownIds(asked.slice(0, AGENT_STEP_MAX_CALLS));
    this.lastText = res.text ?? "";
    this.model = res.model ?? this.model;

    // 這一步沒有可用的內容(1.69.1)。兩種情況:
    //   · 到輸出上限才停,而且手上是寫到一半的工具呼叫(參數是半份 JSON)或什麼都沒有;
    //   · 上游回了一則全空的訊息。
    // 都不接進 transcript:一則沒有內容的 assistant 訊息會讓之後每一句話在 /chat 被退回,
    // 半份參數則會變成一項錯的變更。回錯誤碼,讓面板說清楚發生了什麼。
    const cutOff = res.stopReason === "max_tokens" && (uses.length > 0 || this.lastText === "");
    if (cutOff || (uses.length === 0 && this.lastText === "")) {
      return this.halt({ kind: "error", error: cutOff ? "output_truncated" : "empty_response" });
    }

    if (uses.length === 0) {
      const text = { type: "text" as const, text: this.lastText };
      const stop: AgentStop | undefined =
        res.stopReason === "max_tokens" ? { kind: "limit", reason: "length" } : undefined;
      if (this.staged > 0) return this.review({ lead: [text], stop });
      this.append({ role: "assistant", content: [text] });
      return {
        status: "text",
        text: this.lastText,
        ...this.base(),
        ...(res.stopReason ? { stopReason: res.stopReason } : {}),
      };
    }

    return this.handleUses(uses);
  }

  /**
   * 依模型寫的順序處理這一回合的 tool_use。
   *
   * 遇到「停下來等人」的那一種(反問卡、沙盒卡、核可卡)就停:它前面的都做完並接上結果,
   * 它自己單獨成一則 assistant 訊息,**後面的丟掉** —— 模型在問問題之後排的動作,是還不知道
   * 答案時想的。一個 tool_use 沒有對應的 tool_result,transcript 就是壞的(上游拒收),所以
   * 丟掉的那些連 id 都不留。參數不合的那一種不停:錯誤當成結果還給模型,續 loop。
   */
  private async handleUses(uses: readonly AiChatToolUse[]): Promise<AgentChatOutcome | null> {
    const lead: AiChatContentBlock[] = this.lastText ? [{ type: "text", text: this.lastText }] : [];
    const handled: { use: AiChatToolUse; result: Handled }[] = [];
    let halting: AiChatToolUse | null = null;

    for (const use of uses) {
      if (HALTING_TOOLS.has(use.name) && this.toolbox.isSynthetic(use.name)) {
        // 草稿都已經存好、沒有東西要核可:這不是失敗,說一聲就好。
        if (use.name === CORE_CHANGES_REVIEW && this.staged === 0 && Object.keys(this.agentRun.writes).length > 0) {
          const nothing = { status: "nothing_to_review", detail: "Every change so far was a draft and is already made. Nothing waits for approval." };
          handled.push({ use, result: this.answer(use, jsonText(nothing)) });
          continue;
        }
        const problem = this.haltingProblem(use);
        if (problem === null) {
          halting = use;
          break;
        }
        handled.push({ use, result: this.refuse(use, problem) });
        continue;
      }
      const label = this.callLabel(use);
      this.emit({ type: "tool", name: use.name, ...(label ? { label } : {}) });
      const result = await this.handle(use);
      if (label) result.log.label = label;
      handled.push({ use, result });
      this.emit({ type: "tool_done", name: use.name, ok: result.log.ok, log: result.log });
    }

    if (handled.length > 0) {
      this.append(
        toAssistantMessage({ ok: true, text: this.lastText, toolUses: handled.map((item) => item.use) }),
        // 全部塞進**同一則** user 訊息:上游(尤其 anthropic)要求一個 assistant 回合裡的
        // 每個 tool_use 都在緊接的那一則 user 訊息裡有對應的 tool_result。
        { role: "user", content: handled.map((item) => item.result.block) },
      );
      this.toolCalls.push(...handled.map((item) => item.result.log));
    }
    if (!halting) return null;

    const before = handled.length > 0 ? [] : lead;
    if (halting.name === CORE_CHANGES_REVIEW) return this.review({ lead: before, toolUseId: halting.id });

    // 不執行任何東西、不記 audit。ask 是一次對話,不是一次資料存取;code 跑在 admin 自己的
    // 瀏覽器裡,而且碰不到站上的任何資料(§4.7)。
    this.append({
      role: "assistant",
      content: [...before, { type: "tool_use", id: halting.id, name: halting.name, input: halting.input }],
    });
    const common = { text: this.lastText, toolUseId: halting.id, ...this.base() };
    return halting.name === CORE_UI_ASK
      ? { status: "ask", ask: askArgsSchema.parse(halting.input), ...common }
      : { status: "code", code: codeArgsSchema.parse(halting.input), ...common };
  }

  /** 停下來的那三種能不能真的停。null = 可以;否則是要還給模型的錯誤。 */
  private haltingProblem(use: AiChatToolUse): ToolError | null {
    if (use.name === CORE_CHANGES_REVIEW) {
      return this.staged > 0
        ? null
        : { error: "nothing_staged", detail: "No change is staged. Call the write tool first." };
    }
    const parsed = (use.name === CORE_UI_ASK ? askArgsSchema : codeArgsSchema).safeParse(use.input);
    return parsed.success ? null : { error: "invalid_args", issues: issueLines(parsed.error) };
  }

  // ── 單一工具 ──────────────────────────────────────────────────────────────

  private callLabel(use: AiChatToolUse): string | undefined {
    const tool = this.params.registry.get(use.name);
    return tool ? plainCall(tool, use.input, this.locale) : undefined;
  }

  private async handle(use: AiChatToolUse): Promise<Handled> {
    const { registry } = this.params;
    const run = this.agentRun;
    // 同一個呼叫一直重來:先不做、講明白;再重來就整個停下來(run() 的檢查)。
    const hash = await argsHash([use.name, use.input]);
    const times = (run.calls[hash] ?? 0) + 1;
    run.calls[hash] = times;
    if (times >= REPEAT_STOP_AT) this.repeating = true;
    if (times >= REPEAT_REFUSE_AT) {
      return this.refuse(use, {
        error: "repeated_call",
        detail: `You already made this exact call ${times - 1} times and nothing has changed since. Use the earlier result, change the arguments, or stop and tell the administrator what is in the way.`,
      });
    }

    if (this.toolbox.isSynthetic(use.name)) return this.handleSynthetic(use);

    const tool = registry.get(use.name);
    if (!tool) {
      // 幻覺出來的 tool 名。不記 audit(什麼都沒執行),但要讓模型看見。
      return this.refuse(use, {
        error: "unknown_tool",
        name: use.name,
        ...(this.toolbox.shelved.length > 0 ? { detail: "Look for it with core.tools.find." } : {}),
      });
    }
    this.toolbox.load([tool.name]);
    if (tool.kind === "write") return this.runWrite(use, tool);

    const outcome = await invokeAgentTool(tool, this.params.ctx, use.input);
    // spec §1.3:read 也記。agent 讀得到站上所有內容,「查了什麼」與「改了什麼」
    // 是同一個問題的兩半。
    await recordAgentToolRun({
      actor: this.params.ctx.user,
      toolName: tool.name,
      kind: tool.kind,
      source: "chat",
      args: use.input,
      outcome,
      summary: plainCall(tool, use.input, this.locale),
      privateText: tool.privateText,
    });
    if (!outcome.ok) return this.refuse(use, { error: outcome.error, issues: outcome.issues });
    if (tool.name === CORE_TOOLS_FIND) this.toolbox.load(foundNames(outcome.result));
    return this.answer(use, jsonText(outcome.result), { more: { id: use.id, hint: tool.moreHint }, tool, result: outcome.result });
  }

  /**
   * 一個 write。做不做的唯一判斷點(規則與理由見檔頭)。
   */
  private async runWrite(use: AiChatToolUse, tool: AgentTool): Promise<Handled> {
    const { ctx, mode } = this.params;
    const run = this.agentRun;
    const parsed = tool.schema.safeParse(use.input);
    if (!parsed.success) {
      return this.refuse(use, { error: "invalid_args", issues: issueLines(parsed.error) });
    }
    // 1.70.0:tool 有事前的檢查就先問(AgentTool.check)。有問題 → 把原因當成這次呼叫的
    // 錯誤還給模型。什麼都沒執行,所以不記 audit。檢查自己壞了不擋:執行時仍會完整驗一次。
    const problem = tool.check
      ? await tool.check(ctx, use.input).catch((e: unknown) => {
          console.error(`[agent-loop] "${tool.name}".check failed`, e);
          return null;
        })
      : null;
    if (problem) return this.refuse(use, { error: "invalid_args", issues: [problem] });

    if (jsonText(use.input).length > CHANGE_ARGS_MAX_CHARS) {
      return this.refuse(use, { error: "args_too_large", detail: `At most ${CHANGE_ARGS_MAX_CHARS} characters. Split the change.` });
    }
    // 一次改很多筆的呼叫拆開來,每一筆各自預覽、核可、稽核、復原(AgentTool.split)。
    const parts = tool.split ? tool.split(use.input) : [use.input];
    if (parts.length > CHANGE_SET_MAX_ITEMS) {
      return this.refuse(use, { error: "too_many_items", detail: `At most ${CHANGE_SET_MAX_ITEMS} entries in one call.` });
    }
    const hash = await argsHash(use.input);
    const plan = await Promise.all(
      parts.map(async (args) => {
        const risk = await resolveToolRisk(tool, ctx, args);
        // panelOnly 的意思就是「一定要有人看過預覽」,風險寫成什麼都一樣。
        return { args, risk, runNow: mode === "draft" && risk === "draft" && !tool.panelOnly };
      }),
    );
    const now = plan.filter((part) => part.runNow);
    const later = plan.filter((part) => !part.runNow);

    if (now.length > 0 && run.writes[tool.name] === hash) {
      return this.refuse(use, { error: "already_done", detail: "This exact change has just been made in this run. It was not made again." });
    }
    const staged = await stagedChanges(run.id);
    const waiting = new Map(staged.filter((row) => row.tool === tool.name).map((row) => [row.args, row]));
    const fresh = later.filter((part) => !waiting.has(jsonText(canonical(part.args))));
    if (later.length > 0 && fresh.length === 0 && now.length === 0) {
      const row = waiting.get(jsonText(canonical(later[0]!.args)))!;
      return this.refuse(use, { error: "already_staged", item: changeItemId(row), detail: "This exact change is already staged. It will not be staged twice." });
    }
    // 放不下就整個呼叫都不做:做一半會讓模型弄不清哪幾筆要再送一次。
    if (staged.length + fresh.length > CHANGE_SET_MAX_ITEMS) {
      return this.refuse(use, {
        error: "change_set_full",
        detail: `${staged.length} changes are waiting for review and one card holds ${CHANGE_SET_MAX_ITEMS}. Nothing from this call was staged. Call core.changes.review, then make this call again.`,
      });
    }

    const changes: AgentChangeLog[] = [];
    const done: unknown[] = [];
    const failed: Record<string, unknown>[] = [];
    for (const part of now) {
      // 按了停止之後不能再動站上的東西,哪怕是同一回合裡排在後面的。
      if (await isStopRequested(run.id)) {
        failed.push({ error: "stopped", detail: "The administrator pressed stop. Nothing was executed." });
        break;
      }
      // 前面幾筆在做的時候,這一筆可能被人發布或排了時間:那就跟其他上線中的一樣,等人核可。
      if (now.length > 1) {
        part.risk = await resolveToolRisk(tool, ctx, part.args);
        if (part.risk !== "draft") {
          fresh.push(part);
          continue;
        }
      }
      const subject = await toolSubject(tool, ctx, part.args);
      const summary = changeSummary(tool, part.args, this.locale, subject);
      const outcome = await invokeAgentTool(tool, ctx, part.args);
      await recordAgentToolRun({
        actor: ctx.user,
        toolName: tool.name,
        kind: tool.kind,
        source: "chat",
        args: part.args,
        outcome,
        summary: plainCall(tool, part.args, this.locale, subject),
        privateText: tool.privateText,
      });
      if (!outcome.ok) {
        failed.push({ error: outcome.error, issues: outcome.issues, ...(parts.length > 1 ? { args: part.args } : {}) });
        continue;
      }
      done.push(outcome.result ?? null);
      const adminUrl = adminUrlOf(outcome.result);
      // 標題可能就是這次改的,所以做完再問一次。
      const title = (await toolSubject(tool, ctx, part.args))?.title ?? subject?.title;
      changes.push({
        state: "done",
        summary,
        ...(title ? { title } : {}),
        ...(subject?.entry ? { entry: subject.entry } : {}),
        ...(adminUrl ? { adminUrl } : {}),
        ...(outcome.revision?.previousId ? { undo: true } : {}),
      });
    }
    if (done.length > 0) {
      if (failed.length === 0) run.writes[tool.name] = hash;
      run.calls = {}; // 站上變了,同樣的查詢現在是新的問題。
    }

    const items: string[] = [];
    // 同一次呼叫的每一筆做的是同一件事,問一次就夠;標題只有一筆時才寫(卡片上每一筆都有)。
    const what = fresh[0] ? await toolSubject(tool, ctx, fresh[0].args) : null;
    const rows = await stageChanges(run, fresh.map(({ args, risk }) => ({ tool: tool.name, args: jsonText(canonical(args)), risk })));
    items.push(...rows.map(changeItemId));
    for (const { args: partArgs } of fresh) {
      changes.push({
        state: "staged",
        summary: changeSummary(tool, partArgs, this.locale, what),
        ...(fresh.length === 1 && what?.title ? { title: what.title } : {}),
      });
    }
    this.staged = staged.length + items.length;

    if (done.length === 0 && items.length === 0) {
      const [first, ...others] = failed;
      return this.refuse(use, { ...(first as ToolError), ...(others.length > 0 ? { others } : {}) });
    }
    const many = parts.length > 1;
    return this.answer(
      use,
      jsonText({
        status: items.length > 0 ? (done.length > 0 ? "partly_staged" : "staged") : "done",
        ...(done.length > 0 ? (many ? { done } : { result: done[0] }) : {}),
        ...(failed.length > 0 ? { failed } : {}),
        ...(items.length > 0
          ? {
              ...(many ? { items } : { item: items[0] }),
              note: "NOT executed. It waits for the administrator's approval together with your other staged changes. Carry on with the next one.",
            }
          : {}),
      }),
      { changes },
    );
  }

  private async handleSynthetic(use: AiChatToolUse): Promise<Handled> {
    if (use.name === CORE_PLAN_UPDATE) {
      const parsed = planArgsSchema.safeParse(use.input);
      if (!parsed.success) return this.refuse(use, { error: "invalid_args", issues: issueLines(parsed.error) });
      this.agentRun.plan = parsed.data.steps;
      this.emit({ type: "plan", steps: parsed.data.steps });
      return this.answer(use, jsonText({ ok: true }));
    }
    return this.readMore(use);
  }

  /**
   * core.results.more:把被截斷的那一次 read 重跑一次,給下一段。
   *
   * 重跑而不是把全文存起來:結果可能很大,而 read 本來就隨時可以再做。transcript 來自瀏覽器,
   * 所以這裡只認 registry 裡 kind:"read" 的工具 —— 偽造一則 tool_use 頂多讓它查一次資料。
   */
  private async readMore(use: AiChatToolUse): Promise<Handled> {
    const parsed = moreArgsSchema.safeParse(use.input);
    if (!parsed.success) return this.refuse(use, { error: "invalid_args", issues: issueLines(parsed.error) });
    const { id, from } = parsed.data;
    const original = [...this.transcript]
      .reverse()
      .flatMap((message) => message.content)
      .find((block) => block.type === "tool_use" && block.id === id);
    const tool = original?.type === "tool_use" ? this.params.registry.get(this.toolbox.resolve(original.name)) : null;
    if (!original || original.type !== "tool_use" || !tool || tool.kind !== "read") {
      return this.refuse(use, { error: "result_not_available", detail: "That call is no longer in the conversation. Call the read tool again." });
    }
    const outcome = await invokeAgentTool(tool, this.params.ctx, original.input);
    await recordAgentToolRun({
      actor: this.params.ctx.user,
      toolName: tool.name,
      kind: tool.kind,
      source: "chat",
      args: original.input,
      outcome,
      summary: plainCall(tool, original.input, this.locale),
      privateText: tool.privateText,
    });
    if (!outcome.ok) return this.refuse(use, { error: outcome.error, issues: outcome.issues });
    const text = jsonText(outcome.result);
    if (from >= text.length) {
      return this.refuse(use, { error: "past_the_end", detail: `The result is ${text.length} characters long.` });
    }
    return this.answer(use, text, { more: { id, from, hint: tool.moreHint } });
  }

  // ── 組結果 ────────────────────────────────────────────────────────────────

  private refuse(use: AiChatToolUse, error: ToolError): Handled {
    // 失敗不中斷(spec §4.5):錯誤摘要當 tool_result 回給 LLM 續跑 —— 模型看得到失敗
    // 才會換路,而中斷整輪只會讓 admin 看到一個沒頭沒尾的錯誤。
    const bounded = boundedResult(jsonText(error), Math.max(this.left, 2_000));
    this.left -= bounded.used;
    return {
      block: { type: "tool_result", toolUseId: use.id, content: bounded.content, isError: true },
      log: { toolName: use.name, ok: false, error: error.error, truncated: bounded.truncated },
    };
  }

  private answer(
    use: AiChatToolUse,
    text: string,
    extra: {
      more?: { id: string; from?: number; hint?: string };
      tool?: AgentTool;
      result?: unknown;
      changes?: AgentChangeLog[];
    } = {},
  ): Handled {
    // write 與清單類的回覆很短,而且是模型下一步的依據:額度用完了也要留著。
    const bounded = boundedResult(text, extra.more ? this.left : Math.max(this.left, 8_000), extra.more);
    this.left -= bounded.used;
    // 卡片只搭「成功而且完整」的結果:被截斷時,模型看到的是半份資料而卡片畫的是全份,
    // 兩者並排出現只會讓人不知道該信哪一個。
    const display =
      extra.tool && !bounded.truncated ? resolveDisplay(extra.tool, extra.result, this.locale) : undefined;
    return {
      // 成功時不帶 isError(而不是帶 false):tool_result 是要送回上游的線上形狀,
      // 少一個可有可無的欄位少一分與某個 provider 不相容的機會。
      block: { type: "tool_result", toolUseId: use.id, content: bounded.content },
      log: {
        toolName: use.name,
        ok: true,
        truncated: bounded.truncated,
        ...(display ? { display } : {}),
        ...(extra.changes ? { changes: extra.changes } : {}),
      },
    };
  }

  // ── 收尾 ──────────────────────────────────────────────────────────────────

  /**
   * 把準備好的變更發成一組,送核可卡。風險在這一刻重新判定(準備的時候是草稿,現在可能已經
   * 發布了),卡片顯示與之後複查用的是同一個值。
   */
  private async review(
    opts: { lead?: AiChatContentBlock[]; toolUseId?: string; stop?: AgentStop } = {},
  ): Promise<AgentChatOutcome> {
    const { registry, ctx } = this.params;
    const rows = await stagedChanges(this.agentRun.id);
    if (rows.length === 0) {
      // 同一次執行的另一個請求已經先把它們送出去了。沒有東西可以核可,照沒有的情況收尾。
      this.staged = 0;
      if (opts.lead?.length) this.append({ role: "assistant", content: opts.lead });
      if (opts.stop) return this.halt(opts.stop);
      return { status: "text", text: this.lastText, ...this.base() };
    }
    const changes = await Promise.all(
      rows.map(async (row) => {
        const tool = registry.get(row.tool);
        const args = JSON.parse(row.args) as unknown;
        if (!tool) {
          const item = { id: changeItemId(row), toolName: row.tool, args: displayArgs(args), summary: row.tool, risk: "sensitive" as const };
          return { row, risk: item.risk, basis: null, item };
        }
        // 版本先讀、預覽後畫:中間被改過的話,執行前的比對會發現,不會反過來漏掉。
        const subject = await toolSubject(tool, ctx, args);
        const [risk, preview] = await Promise.all([resolveToolRisk(tool, ctx, args), changePreview(tool, ctx, args)]);
        return {
          row,
          risk,
          basis: await changeBasis(subject, preview),
          item: {
            id: changeItemId(row),
            toolName: row.tool,
            args: displayArgs(args),
            summary: changeSummary(tool, args, this.locale, subject),
            ...(subject?.title ? { title: truncate(subject.title, 200) } : {}),
            ...(subject?.entry ? { entry: subject.entry } : {}),
            risk,
            ...(preview ? { preview } : {}),
          },
        };
      }),
    );
    const setId = await issueChangeSet(changes);
    this.staged = 0;
    const toolUseId = opts.toolUseId ?? `review_${setId.replaceAll("-", "")}`;
    this.append({
      role: "assistant",
      content: [...(opts.lead ?? []), { type: "tool_use", id: toolUseId, name: CORE_CHANGES_REVIEW, input: {} }],
    });
    return {
      status: "changes",
      text: this.lastText,
      toolUseId,
      changeSet: { id: setId, items: changes.map((change) => change.item) },
      ...this.base(),
      ...(opts.stop ? { stop: opts.stop } : {}),
    };
  }

  /** 沒做完就停下來。準備好的變更照樣交出去(見檔頭)。 */
  private async halt(stop: AgentStop): Promise<AgentChatOutcome> {
    if (this.staged > 0) return this.review({ stop });
    if (stop.kind === "error") return this.failed(stop.error);
    return stop.kind === "stopped"
      ? { status: "stopped", text: this.lastText, ...this.base() }
      : { status: "limit", reason: stop.reason, text: this.lastText, ...this.base() };
  }

  failed(error: string): AgentChatOutcome {
    return { status: "error", error, ...this.base() };
  }

  private base(): AgentOutcomeBase {
    return {
      appended: this.appended,
      steps: this.steps,
      toolCalls: this.toolCalls,
      runId: this.agentRun.id,
      ...(this.agentRun.plan.length > 0 ? { plan: this.agentRun.plan } : {}),
      ...(this.model ? { model: this.model } : {}),
      ...(this.usage ? { usage: this.usage } : {}),
    };
  }

  private append(...messages: AiChatMessage[]): void {
    this.appended.push(...messages);
    this.transcript = [...this.transcript, ...messages];
  }

  /** 上一步要求得太多,說明只做了前面幾個。 */
  private cutNote(): string[] {
    return this.cut > 0
      ? [`You asked for ${AGENT_STEP_MAX_CALLS + this.cut} tool calls at once; only the first ${AGENT_STEP_MAX_CALLS} were taken. Ask again for the others if you still need them.`]
      : [];
  }

  /** 名字還原成正名、空的和太長的收成 /chat 收得下的樣子;id 與對話裡既有的撞號就換一個(workers-ai 的 id 是合成的,每一輪都從頭算)。 */
  private ownIds(uses: readonly AiChatToolUse[]): AiChatToolUse[] {
    const taken = new Set(
      this.transcript.flatMap((message) =>
        message.content.flatMap((block) => (block.type === "tool_use" ? [block.id] : [])),
      ),
    );
    return uses.map((use) => {
      const base = use.id.slice(0, MAX_WIRE_ID_CHARS) || "call";
      let id = base;
      for (let n = 2; taken.has(id); n++) id = `${base}_${n}`;
      taken.add(id);
      return { ...use, id, name: this.toolbox.resolve(use.name).slice(0, MAX_WIRE_ID_CHARS) || "unnamed" };
    });
  }

  // ── 上游 ──────────────────────────────────────────────────────────────────

  private async callModel(): Promise<{ res: AiChatResult; text: string; stopped: boolean }> {
    const { params, agentRun: run } = this;
    const controller = new AbortController();
    const abort = () => controller.abort();
    params.signal?.addEventListener("abort", abort, { once: true });
    let stopped = false;
    const poll = setInterval(() => {
      isStopRequested(run.id).then(
        (stop) => {
          if (!stop) return;
          stopped = true;
          abort();
        },
        () => {}, // 查不到就下次再查;步與步之間還會再看一次。
      );
    }, STOP_POLL_MS);

    const opts: AiChatOptions = {
      messages: withNotes(this.transcript, dateNote(normalizeTimeZone(params.timeZone)), [...this.cutNote(), ...runNotes(run, this.staged)], params.page),
      tools: this.toolbox.list(),
      system: params.system,
      maxTokens: AGENT_MAX_TOKENS,
      timeoutMs: AGENT_CHAT_TIMEOUT_MS,
      signal: controller.signal,
    };
    const streaming = params.onEvent
      ? (params.chatStream ?? (params.chat ? null : defaultChatStream))
      : null;
    try {
      const { res, text } = streaming
        ? await runStreamStep(streaming, opts, this.emit)
        : { res: await (params.chat ?? defaultChat)(opts), text: "" };
      // 一次上游呼叫 = 一列(1.34.0)。失敗的也記:一樣花錢,而拿不到 usage 時兩個 token
      // 欄位是 NULL ——「打了一次但不知道多少」與「沒打」因此分得出來。
      // recordAiUsage 自己 fail-open,不會讓對話因為記不成用量而失敗。
      await recordAiUsage({
        actor: params.ctx.user,
        feature: AI_USAGE_FEATURE_AGENT_CHAT,
        model: res.model,
        usage: res.usage,
        ok: res.ok,
        error: res.error,
      });
      this.usage = sumUsage(this.usage, res.usage);
      run.tokens += weighTokens(opts, res);
      return { res, text, stopped };
    } finally {
      clearInterval(poll);
      params.signal?.removeEventListener("abort", abort);
    }
  }
}

/** 註冊版 core.tools.find 的結果裡列了哪些工具(形狀:`{ tools: [{ name }] }`)。 */
function foundNames(result: unknown): string[] {
  const tools = typeof result === "object" && result !== null ? (result as { tools?: unknown }).tools : undefined;
  return Array.isArray(tools)
    ? tools.flatMap((tool: unknown) =>
        typeof tool === "object" && tool !== null && typeof (tool as { name?: unknown }).name === "string"
          ? [(tool as { name: string }).name]
          : [],
      )
    : [];
}
