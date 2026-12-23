import { getSetting } from "@/lib/settings";
import { getAI } from "@/lib/cf";
import {
  ANTHROPIC_DEFAULT_BASE_URL,
  ANTHROPIC_VERSION,
  GENERATE_TIMEOUT_MS,
  OPENAI_DEFAULT_BASE_URL,
  safeJsonParse,
  truncate,
  withTimeout,
} from "./ai-shared";

// ai:generate v1.2 —— tool calling(docs/spec-admin-agent.md §3)。
//
// 沿 v1.1 streaming 的前例:對 AiProvider **加一個選用方法**,既有 generate /
// generateStream 一個字都不動。型別在此宣告、由 ./ai.ts 原樣 re-export,所以對外
// 的 import 路徑仍是 "@/ext/providers/ai"(介面宣告處);實作放這裡純粹是因為
// ai.ts 已近 700 行,三種 mode 的 wire format 再塞進去會破 800 行上限。
//
// v1 非 streaming(spec §3 當時明定);v1.1(CORE_API 1.32.0)補上 —— 收益不在
// write 提案(那本來就要停下來等人),在**多步 read loop**:8 步的整段黑箱等待
// 換成邊查邊講。串流的實作住 ./ai-chat-stream.ts,本檔負責的是**兩條路共用的規則**
// (wire 名換名、messages 轉換、stopReason 正規化、tool arguments 解析),故那些
// 內部件由此 export —— 複製一份到串流那邊就是留一條「串流與非串流的結果會分岔」
// 的縫,而 spec 要求兩者對同一回應算出的 AiChatResult 完全一致。
//
// 共同慣例全沿用 generate():永不 throw(錯誤走 {ok:false, error})、60s 逾時、
// 上游錯誤摘要截 200 字、錯誤字串絕不含 apiKey、設定不全 → not_configured。
//
// v1.2.2(CORE_API 1.34.0):AiChatResult 多一個選填的 usage(token 數)。三家的
// 讀取器(openAiUsage / anthropicUsage / toUsage / mergeUsage)與上述那些轉換函式
// 一樣**由本檔 export、串流那邊 import** —— 同一條紀律,同一個理由。

/** 餵給 LLM 的 tool 宣告(spec §3)。inputSchema 是一個 JSON Schema object ——
 *  行動層(Phase A)由 tool 的 zod schema 轉出,這裡當作不透明物件原樣透傳,
 *  core 不再驗一次(驗 args 是執行端的事,見 spec §4 的 /execute)。 */
export interface AiToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** 對話內容塊。三種即涵蓋整個 agent loop:助理說話(text)、助理要求呼叫工具
 *  (tool_use)、把工具結果接回去(tool_result)。
 *
 *  形狀刻意貼近 Anthropic 原生 tool use(id / input / tool_use_id 的關係),因為
 *  那是三種 mode 裡資訊量最完整的一種 —— openai 的 tool_calls 與 workers-ai 都能
 *  由它單向降維推出來,反過來則會遺失資訊。 */
export type AiChatContentBlock =
  | {
      type: "text";
      text: string;
      /**
       * 只屬於這一次請求的字(例如「還剩幾步」):不進 transcript,下一次請求就不在了。
       * anthropic 的快取點因此要落在它**前面** —— 落在後面的話,每一次請求寫進快取的
       * 前綴都含著一段下次不會再出現的字,永遠讀不回來。其他 provider 當一般文字送。
       */
      transient?: boolean;
    }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | {
      type: "tool_result";
      /** 對應的 tool_use.id。 */
      toolUseId: string;
      /** 已序列化的結果字串(spec §4.5:tool_result 一律包成 JSON 字串再接回)。 */
      content: string;
      /** 工具執行失敗時標記;LLM 看得到失敗才會換路(spec §4.5)。 */
      isError?: boolean;
    };

/** transcript 的一則訊息。
 *
 *  role 刻意只有 user / assistant:system prompt 走 AiChatOptions.system 頂層欄位,
 *  不混進 messages —— (a) system 訊息永遠不會帶 tool_use/tool_result,放進同一個
 *  union 只會產生型別上合法、語意上無意義的組合;(b) anthropic 原生就是頂層
 *  system,openai 則由本檔在組 request 時前置成一則 system 訊息,兩邊都不必再做
 *  generate() 那種「從 messages 裡抽出 system」的還原手續。 */
export interface AiChatMessage {
  role: "user" | "assistant";
  content: AiChatContentBlock[];
}

export interface AiChatOptions {
  /** 對話 transcript(spec §4:由前端持有,server stateless)。 */
  messages: AiChatMessage[];
  /** 可為空陣列 —— 空的話不送 tools 欄位給上游(OpenAI 會拒絕空 tools 陣列)。 */
  tools: AiToolDef[];
  /** system prompt(spec §4.5:住 code、per-request 組裝)。 */
  system?: string;
  /** 省略 → 1024;上限 16000(CHAT_MAX_TOKENS_CAP)。 */
  maxTokens?: number;
  /** 這一次上游呼叫最多等多久(1.70.0)。省略 → 60 秒(GENERATE_TIMEOUT_MS)。 */
  timeoutMs?: number;
  /** 呼叫端要中止這一次呼叫(管理員按了停止)。中止時回 {ok:false, error:"aborted"}。 */
  signal?: AbortSignal;
}

/** 助理這一輪要求的一次工具呼叫。 */
export interface AiChatToolUse {
  /** 上游給的識別碼(workers-ai 不給,由本檔合成);tool_result 靠它接回。 */
  id: string;
  name: string;
  /** 未驗的參數 —— 由行動層的 zod schema 在執行端驗(spec §4)。 */
  input: unknown;
}

/** 正規化後的收尾原因。三家各自的字串收斂成這四個值,呼叫端不必認識上游詞彙。 */
export type AiChatStopReason = "end_turn" | "tool_use" | "max_tokens" | "other";

/** 上游回報的這一次呼叫的 token 用量(1.34.0)。
 *
 *  **兩個欄位都是選填,而且缺席與 0 是兩件不同的事**:0 是「上游說這次用了零個」,
 *  缺席是「上游沒說」。用 0 當缺席會讓事後的加總安靜地把「不知道」算成「沒花錢」
 *  —— 而點數制正是建立在那個總和上。所以三家 provider 一律「讀得到才填」,
 *  沒有任何一條路徑會補預設值。 */
export interface AiChatUsage {
  /** 整份 prompt 的 token 數,**含**從快取讀來與寫進快取的部分。Anthropic 開了快取之後
   *  回報的 input_tokens 只剩沒進快取的那一段,anthropicUsage 會把三個數字加回來。 */
  inputTokens?: number;
  outputTokens?: number;
  /** inputTokens 之中,從快取讀來的(計費約一成)。 */
  cacheReadTokens?: number;
  /** inputTokens 之中,這一次寫進快取的(只有 Anthropic 回報)。 */
  cacheWriteTokens?: number;
}

export interface AiChatResult {
  ok: boolean;
  /** ok=true 時必有(沒有文字時為空字串)。 */
  text?: string;
  /** ok=true 時必有(沒有工具呼叫時為空陣列)。 */
  toolUses?: AiChatToolUse[];
  /** ok=true 時必有。 */
  stopReason?: AiChatStopReason;
  /** "not_configured" | "timeout" | "tool_use_not_supported" | 上游錯誤摘要
   *  (截 200 字,絕不含 apiKey)。 */
  error?: string;
  /** 實際使用的 model(觀測用)。 */
  model?: string;
  /** 上游回報的 token 用量(1.34.0)。**上游沒回報時這個鍵不存在** —— 見
   *  AiChatUsage 的說明。ok=false 時通常也沒有(請求根本沒被受理)。 */
  usage?: AiChatUsage;
}

/** tool-calling streaming 的事件(1.32.0)。刻意只有兩種:
 *
 *  - `text_delta`:助理正在說的字,逐塊。**只給顯示用** —— transcript 的組裝一律
 *    走 result,把 delta 拼起來當真相會多出一份會與 result 分岔的內容。
 *  - `result`:**恆為最後一個事件**,且恆會出現(上游錯誤/逾時/斷流都收斂成
 *    `{ok:false, error}`)。呼叫端只要讀到它就結束,不必另外判斷 generator 有沒有
 *    正常收尾。
 *
 *  沒有 tool_use 的增量事件:tool 名與參數要等 arguments 串完才算數,半份 JSON
 *  對呼叫端沒有任何可用的意義,只會誘導出「先渲染再更正」的 UI。 */
export type AiChatStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "result"; result: AiChatResult };

/** 把一次 chat 結果還原成 assistant 訊息,供 loop 接回 transcript 續問
 *  (spec §4:tool_result 接回 messages 再跑下一步)。
 *
 *  刻意用函式而不是在 AiChatResult 裡多塞一個 message 欄位:同一份內容出現兩次
 *  就會有「哪個才算數」的問題,而還原規則(text 在前、tool_use 依序在後)是固定的。 */
export function toAssistantMessage(result: AiChatResult): AiChatMessage {
  const content: AiChatContentBlock[] = [];
  if (result.text) content.push({ type: "text", text: result.text });
  for (const use of result.toolUses ?? []) {
    content.push({
      type: "tool_use",
      id: use.id,
      name: use.name,
      input: use.input,
    });
  }
  return { role: "assistant", content };
}

function textOf(blocks: AiChatContentBlock[]): string {
  return blocks
    .filter((b): b is Extract<AiChatContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("");
}

function toolUsesOf(
  blocks: AiChatContentBlock[],
): Extract<AiChatContentBlock, { type: "tool_use" }>[] {
  return blocks.filter(
    (b): b is Extract<AiChatContentBlock, { type: "tool_use" }> =>
      b.type === "tool_use",
  );
}

/** 有 tool_use 就一律以 "tool_use" 收尾 —— 不完全信任上游的 finish/stop reason
 *  字串(OpenAI-compatible 代理常在帶 tool_calls 時仍回 "stop")。有實際的工具
 *  呼叫是比一個字串更硬的事實。
 *
 *  例外(1.69.1):上游明說到了輸出上限。那時手上的工具呼叫可能只寫到一半(參數是
 *  半份 JSON),不能當成一個完整的呼叫交給 loop。 */
export function normalizeStopReason(
  raw: string | undefined,
  hasToolUse: boolean,
  maxTokensValues: readonly string[],
  endTurnValues: readonly string[],
): AiChatStopReason {
  if (raw && maxTokensValues.includes(raw)) return "max_tokens";
  if (hasToolUse) return "tool_use";
  if (raw && endTurnValues.includes(raw)) return "end_turn";
  return "other";
}

// ---------------------------------------------------------------------------
// usage(1.34.0)
// ---------------------------------------------------------------------------

// 本段的四支函式**同時服務非串流(本檔)與串流(./ai-chat-stream.ts)**,理由與
// normalizeStopReason / parseToolArguments 完全相同:spec 要求兩條路對同一個上游
// 回應算出一致的 AiChatResult,usage 也在那個「同一個」裡面。各抄一份的結局是
// 某一天串流少讀了一個欄位,而少讀的那條路正好是實際在跑的那條。

/**
 * 上游的 token 數字 → 可信的計數,否則 undefined(= 沒回報)。
 *
 * 只認「有限的非負 number」:字串型數字、null、NaN、負數一律當作沒回報而不是
 * 硬轉成 0 —— 收下一個看起來合法的假數字,比留白危險得多(留白事後看得出來是
 * 空的,假的 0 看起來像事實)。小數截整:token 本來就是整數,收到小數代表上游
 * 或代理算了別的東西。
 */
function tokenCount(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return undefined;
  }
  return Math.trunc(raw);
}

/** 兩個原始值 → AiChatUsage。**兩邊都讀不到就回 undefined**,不回一個空物件:
 *  `{}` 與「沒有 usage」在語意上同義,但會讓每個下游多一層「有物件但兩欄都空」
 *  的判斷。 */
export function toUsage(
  input: unknown,
  output: unknown,
  cacheRead?: unknown,
  cacheWrite?: unknown,
): AiChatUsage | undefined {
  return compactUsage({
    inputTokens: tokenCount(input),
    outputTokens: tokenCount(output),
    cacheReadTokens: tokenCount(cacheRead),
    cacheWriteTokens: tokenCount(cacheWrite),
  });
}

/** 沒有值的欄位整個拿掉;四個都沒有就是 undefined。 */
export function compactUsage(usage: { [K in keyof AiChatUsage]: number | undefined }): AiChatUsage | undefined {
  const known = Object.entries(usage).filter(([, value]) => value !== undefined);
  return known.length === 0 ? undefined : (Object.fromEntries(known) as AiChatUsage);
}

/** OpenAI 家的 usage 形狀:`{ prompt_tokens, completion_tokens }`。非串流在 body
 *  頂層;串流在**最後一個 chunk**(需 `stream_options.include_usage`,見
 *  ai-chat-stream.ts)。workers-ai 也照這組名字回(見 chatWorkersAi)。 */
export function openAiUsage(raw: unknown): AiChatUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown } | null;
  };
  // prompt_tokens 已經含 cached_tokens(後者是它的子集),不必再加。
  return toUsage(u.prompt_tokens, u.completion_tokens, u.prompt_tokens_details?.cached_tokens);
}

/** Anthropic 的 usage 形狀:`{ input_tokens, output_tokens }`。非串流在 body 頂層;
 *  串流分兩處到達(message_start 的 input、message_delta 的累積 output),由
 *  mergeUsage 合併。 */
export function anthropicUsage(raw: unknown): AiChatUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as {
    input_tokens?: unknown;
    output_tokens?: unknown;
    cache_read_input_tokens?: unknown;
    cache_creation_input_tokens?: unknown;
  };
  // input_tokens 只算沒進快取的那一段;整份 prompt 是三者相加。input_tokens 沒回報時不猜。
  const uncached = tokenCount(u.input_tokens);
  const read = tokenCount(u.cache_read_input_tokens);
  const written = tokenCount(u.cache_creation_input_tokens);
  return toUsage(
    uncached === undefined ? undefined : uncached + (read ?? 0) + (written ?? 0),
    u.output_tokens,
    read,
    written,
  );
}

/**
 * 兩份 usage 合併,**後到的覆蓋先到的**(不是相加)。
 *
 * 這是為 anthropic 串流而存在的:同一次呼叫的 usage 分散在兩個事件裡,而
 * message_delta 的 output_tokens 是**累積值**(不是增量),所以最後一個才算數。
 * 相加會把中途的每一個中間值都算進去,一次 100 token 的回應會被記成好幾倍。
 *
 * 跨呼叫的「加總」是另一件事(語意是相加),住 agent-loop.ts 的 sumUsage。
 */
export function mergeUsage(
  base: AiChatUsage | undefined,
  next: AiChatUsage | undefined,
): AiChatUsage | undefined {
  if (!next) return base;
  if (!base) return next;
  return { ...base, ...next };
}

// ---------------------------------------------------------------------------
// wire-safe tool 名
// ---------------------------------------------------------------------------

// 三家上游對 tool/function name 的規則都是 ^[a-zA-Z0-9_-]{1,64}$ —— **不允許點**。
// 行動層的正名是點分文法(content.gallery_item.list,agent-tools.ts 的
// AGENT_TOOL_NAME_RE),原樣上線就是 400(2026-08-07 實機驗證,OpenAI-compatible
// 代理直接拒收)。取捨:正名不改 —— spec、audit、面板的 namespace/leaf 拆解、
// slash 選單全建立在點分文法上 —— 改在 wire 邊界雙向換:出去點換破折號,回來查表
// 還原。破折號在正名文法裡不合法,所以替換可逆、不需要 per-request 暫存;查表
// 而不是逆向字串替換,是為了超長名的雜湊尾碼(逆推不回來)與非行動層呼叫端
// 傳進來的任意名字(可能本來就含破折號)。

const WIRE_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const WIRE_TOOL_NAME_MAX = 64;

export function toWireToolName(name: string): string {
  if (WIRE_TOOL_NAME_RE.test(name)) return name;
  const dashed = name.replace(/[^a-zA-Z0-9_-]/g, "-");
  if (dashed.length <= WIRE_TOOL_NAME_MAX) return dashed;
  // 超長時穩定截斷:尾碼由全名雜湊(djb2)推導,同名跨回合永遠得到同一個 wire 名
  // —— transcript 重送時前後兩次請求的名字才對得上。
  let h = 5381;
  for (let i = 0; i < dashed.length; i++) {
    h = ((h * 33) ^ dashed.charCodeAt(i)) >>> 0;
  }
  const suffix = h.toString(36);
  return `${dashed.slice(0, WIRE_TOOL_NAME_MAX - suffix.length - 1)}-${suffix}`;
}

export interface WireChat {
  /** tools 與 messages 裡的 tool_use 名都已換成 wire 名的 opts。 */
  opts: AiChatOptions;
  /** 上游回的 wire 名 → 正名。查不到(模型自創的名字)原樣保留,讓呼叫端走
   *  既有的 unknown_tool 路徑 —— 這裡不猜。 */
  fromWire(name: string): string;
}

export function toWireChat(source: AiChatOptions): WireChat {
  const byWire = new Map<string, string>();
  for (const tool of source.tools) {
    byWire.set(toWireToolName(tool.name), tool.name);
  }
  return {
    opts: {
      ...source,
      tools: source.tools.map((t) => ({ ...t, name: toWireToolName(t.name) })),
      messages: source.messages.map((m) => ({
        ...m,
        content: m.content.map((b) =>
          b.type === "tool_use" ? { ...b, name: toWireToolName(b.name) } : b,
        ),
      })),
    },
    fromWire: (name) => byWire.get(name) ?? name,
  };
}

/** 一次上游呼叫的中止條件:逾時,或呼叫端要停。用完要 clear()。 */
export function requestDeadline(opts: AiChatOptions): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, opts.timeoutMs ?? GENERATE_TIMEOUT_MS);
  if (opts.signal?.aborted) abort();
  opts.signal?.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
    },
  };
}

/** fetch 丟出 AbortError 時,是人要停還是等太久。 */
export function abortReason(opts: AiChatOptions): "aborted" | "timeout" {
  return opts.signal?.aborted ? "aborted" : "timeout";
}

// ---------------------------------------------------------------------------
// openai mode —— function calling wire format
// ---------------------------------------------------------------------------

export interface OpenAiToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type OpenAiMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: OpenAiToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

/** OpenAI 的 tool_calls.function.arguments 是 **JSON 字串**(不是物件)。
 *  解析失敗時原樣保留字串而不是吞成 {}:下游用 tool 的 zod schema 驗參數,收到
 *  字串會報「expected object」,LLM 看得見自己送壞了、有機會改正;吞成 {} 反而
 *  變成看似「少帶必填欄位」的假訊息,查起來更遠。 */
export function parseToolArguments(raw: string | undefined): unknown {
  if (typeof raw !== "string" || raw.trim() === "") return {};
  const parsed = safeJsonParse<unknown>(raw);
  return parsed === null ? raw : parsed;
}

/**
 * 重送對話時工具呼叫的參數。參數讀不出來的那一次(模型寫壞的 JSON)留著原字串,但 Anthropic 只收
 * 物件、有些相容端點也是:原樣送,這段對話之後的每一句都會被退回。
 */
export function wireToolInput(input: unknown): Record<string, unknown> {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) return input as Record<string, unknown>;
  return input === undefined || input === null ? {} : { unreadable_arguments: input };
}

/** 有些代理不給工具呼叫的 id。少了 id 的那一個照樣要做,補一個就好(撞號由 agent-loop 換掉)。 */
export function toolCallId(id: unknown, index: number): string {
  return typeof id === "string" && id.length > 0 ? id : `call_${index}`;
}

export function toOpenAiMessages(opts: AiChatOptions): OpenAiMessage[] {
  const out: OpenAiMessage[] = [];
  if (opts.system) out.push({ role: "system", content: opts.system });
  for (const msg of opts.messages) {
    const text = textOf(msg.content);
    if (msg.role === "assistant") {
      const toolCalls: OpenAiToolCall[] = toolUsesOf(msg.content).map((b) => ({
        id: b.id,
        type: "function",
        function: { name: b.name, arguments: JSON.stringify(wireToolInput(b.input)) },
      }));
      // content 與 tool_calls 皆空的 assistant 訊息會被上游拒絕,直接略過。
      if (text.length === 0 && toolCalls.length === 0) continue;
      out.push({
        role: "assistant",
        content: text.length > 0 ? text : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }
    // user 側:tool_result 必須先於同一則訊息裡的文字送出 —— OpenAI 要求
    // role:"tool" 訊息緊接在帶 tool_calls 的 assistant 訊息之後,中間插一則
    // user 訊息就會被判為格式錯誤。
    for (const block of msg.content) {
      if (block.type === "tool_result") {
        out.push({
          role: "tool",
          tool_call_id: block.toolUseId,
          content: block.content,
        });
      }
    }
    if (text.length > 0) out.push({ role: "user", content: text });
  }
  return out;
}

export async function chatOpenAi(
  source: AiChatOptions,
  model: string,
  maxTokens: number,
): Promise<AiChatResult> {
  const wire = toWireChat(source);
  const opts = wire.opts;
  const apiKey = await getSetting<string>("core.ai.apiKey", "");
  if (!apiKey) return { ok: false, error: "not_configured" };
  const baseUrl =
    (await getSetting<string>("core.ai.baseUrl", "")) || OPENAI_DEFAULT_BASE_URL;

  const deadline = requestDeadline(source);
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: toOpenAiMessages(opts),
        max_tokens: maxTokens,
        // 空 tools 陣列會被 OpenAI 拒絕;沒有工具時就當一般對話送。
        // tool_choice 刻意不送:預設就是 auto,少送一個欄位少一分與
        // OpenAI-compatible 代理不相容的機會。
        ...(opts.tools.length > 0
          ? {
              tools: opts.tools.map((t) => ({
                type: "function",
                function: {
                  name: t.name,
                  description: t.description,
                  parameters: t.inputSchema,
                },
              })),
            }
          : {}),
      }),
      signal: deadline.signal,
    });

    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      return {
        ok: false,
        error: truncate(
          `openai ${res.status}${body?.error?.message ? `: ${body.error.message}` : ""}`,
        ),
      };
    }

    const body = (await res.json().catch(() => null)) as {
      choices?: {
        message?: { content?: string | null; tool_calls?: OpenAiToolCall[] };
        finish_reason?: string;
      }[];
      usage?: unknown;
    } | null;
    const choice = body?.choices?.[0];
    if (!choice?.message) {
      return { ok: false, error: "openai: unexpected response shape" };
    }
    const toolUses: AiChatToolUse[] = (
      Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls : []
    )
      .filter((c) => typeof c?.function?.name === "string")
      .map((c, index) => ({
        id: toolCallId(c.id, index),
        name: wire.fromWire(c.function.name),
        input: parseToolArguments(c.function.arguments),
      }));
    // 非串流的 usage 在 body 頂層、不必額外要求(串流則要 stream_options,見
    // ai-chat-stream.ts)。上游沒給就沒有這個鍵。
    const usage = openAiUsage(body?.usage);
    return {
      ok: true,
      text: typeof choice.message.content === "string" ? choice.message.content : "",
      toolUses,
      stopReason: normalizeStopReason(
        choice.finish_reason,
        toolUses.length > 0,
        ["length"],
        ["stop"],
      ),
      model,
      ...(usage ? { usage } : {}),
    };
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      return { ok: false, error: abortReason(source) };
    }
    return {
      ok: false,
      error: truncate(
        `openai network_error${e instanceof Error ? `: ${e.message}` : ""}`,
      ),
    };
  } finally {
    deadline.clear();
  }
}

// ---------------------------------------------------------------------------
// anthropic mode —— 原生 tool use
// ---------------------------------------------------------------------------

export interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string;
  is_error?: boolean;
  cache_control?: { type: "ephemeral" };
}

/** Anthropic 的 id 只收這些字。對話裡可能有別家給的 id(例如 `functions.x:0`,站長中途換了上游)。 */
const anthropicId = (id: string): string => id.replace(/[^a-zA-Z0-9_-]/g, "_");

export function toAnthropicBlock(block: AiChatContentBlock): AnthropicBlock {
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.type === "tool_use") {
    return {
      type: "tool_use",
      id: anthropicId(block.id),
      name: block.name,
      input: wireToolInput(block.input),
    };
  }
  return {
    type: "tool_result",
    tool_use_id: anthropicId(block.toolUseId),
    content: block.content,
    ...(block.isError ? { is_error: true } : {}),
  };
}

const CACHE_POINT = { cache_control: { type: "ephemeral" as const } };

/** 在這則訊息最後一個「下次還在」的區塊放快取點(transient 與空字串不行)。 */
function withCachePoint(message: AiChatMessage): AnthropicBlock[] {
  const at = message.content.findLastIndex((b) => b.type !== "text" || (!b.transient && b.text.length > 0));
  return message.content.map((b, i) => (i === at ? { ...toAnthropicBlock(b), ...CACHE_POINT } : toAnthropicBlock(b)));
}

/**
 * /v1/messages 的 request body。串流與非串流共用。
 *
 * ── 快取點 ──────────────────────────────────────────────────────────────────
 * 助理做一件事要來回很多步,每一步都重送同一份 tools、system 與越來越長的對話。快取
 * 比的是**從頭開始一字不差的前綴**(順序是 tools → system → messages),所以點放在三個
 * 穩定段落的結尾(上限是四個):
 *   · 最後一個 tool —— system 變了(換語言、站長改了說明)tools 仍然讀得到
 *   · system
 *   · 最後兩則 user 訊息 —— 這一步寫到最後一則,下一步從倒數第二則讀回來
 * `cache: false` 是給不認得 cache_control 的相容代理的退路,見 sendAnthropic。
 */
function anthropicBody(
  opts: AiChatOptions,
  model: string,
  maxTokens: number,
  extra: { stream: boolean; cache: boolean },
): Record<string, unknown> {
  // 空 content 的訊息會被上游拒絕(同 openai 的空 assistant 訊息)。
  const messages = opts.messages.filter((m) => m.content.length > 0);
  const cached = new Set(
    extra.cache
      ? messages.flatMap((m, i) => (m.role === "user" ? [i] : [])).slice(-2)
      : [],
  );
  return {
    model,
    max_tokens: maxTokens,
    ...(extra.stream ? { stream: true } : {}),
    messages: messages.map((m, i) => ({
      role: m.role,
      content: cached.has(i) ? withCachePoint(m) : m.content.map(toAnthropicBlock),
    })),
    ...(opts.system
      ? { system: extra.cache ? [{ type: "text", text: opts.system, ...CACHE_POINT }] : opts.system }
      : {}),
    ...(opts.tools.length > 0
      ? {
          tools: opts.tools.map((t, i) => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema,
            ...(extra.cache && i === opts.tools.length - 1 ? CACHE_POINT : {}),
          })),
        }
      : {}),
  };
}

/**
 * 送出一次 /v1/messages。接的是**別人的相容端點**(baseUrl 改過)而且回 400/422 時,
 * 拿掉快取點重送一次:有些代理不收 cache_control 或陣列形式的 system。快取是省錢,對話是
 * 本分(同 ai-chat-stream.ts 對 stream_options 的取捨)。官方端點不重送 —— 那裡的 400
 * 是別的問題。
 */
export async function sendAnthropic(
  opts: AiChatOptions,
  model: string,
  maxTokens: number,
  call: { stream: boolean; apiKey: string; signal: AbortSignal },
): Promise<Response> {
  const baseUrl =
    (await getSetting<string>("core.ai.baseUrl", "")) || ANTHROPIC_DEFAULT_BASE_URL;
  const send = (cache: boolean): Promise<Response> =>
    fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "x-api-key": call.apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(anthropicBody(opts, model, maxTokens, { stream: call.stream, cache })),
      signal: call.signal,
    });
  const res = await send(true);
  const retry = baseUrl !== ANTHROPIC_DEFAULT_BASE_URL && (res.status === 400 || res.status === 422);
  return retry ? send(false) : res;
}

export async function chatAnthropic(
  source: AiChatOptions,
  model: string,
  maxTokens: number,
): Promise<AiChatResult> {
  const wire = toWireChat(source);
  const opts = wire.opts;
  const apiKey = await getSetting<string>("core.ai.apiKey", "");
  if (!apiKey) return { ok: false, error: "not_configured" };

  const deadline = requestDeadline(source);
  try {
    const res = await sendAnthropic(opts, model, maxTokens, {
      stream: false,
      apiKey,
      signal: deadline.signal,
    });

    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      return {
        ok: false,
        error: truncate(
          `anthropic ${res.status}${body?.error?.message ? `: ${body.error.message}` : ""}`,
        ),
      };
    }

    const body = (await res.json().catch(() => null)) as {
      content?: AnthropicBlock[];
      stop_reason?: string;
      usage?: unknown;
    } | null;
    if (!body || !Array.isArray(body.content)) {
      return { ok: false, error: "anthropic: unexpected response shape" };
    }
    const text = body.content
      .filter((c) => c?.type === "text" && typeof c.text === "string")
      .map((c) => c.text ?? "")
      .join("");
    const toolUses: AiChatToolUse[] = body.content
      .filter(
        (c) =>
          c?.type === "tool_use" &&
          typeof c.name === "string",
      )
      .map((c, index) => ({
        id: toolCallId(c.id, index),
        name: wire.fromWire(c.name as string),
        input: c.input ?? {},
      }));
    const usage = anthropicUsage(body.usage);
    return {
      ok: true,
      text,
      toolUses,
      stopReason: normalizeStopReason(
        body.stop_reason,
        toolUses.length > 0,
        ["max_tokens"],
        ["end_turn", "stop_sequence"],
      ),
      model,
      ...(usage ? { usage } : {}),
    };
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      return { ok: false, error: abortReason(source) };
    }
    return {
      ok: false,
      error: truncate(
        `anthropic network_error${e instanceof Error ? `: ${e.message}` : ""}`,
      ),
    };
  } finally {
    deadline.clear();
  }
}

// ---------------------------------------------------------------------------
// workers-ai mode —— 僅部分模型支援(spec §3)
// ---------------------------------------------------------------------------

/**
 * Workers AI 的對話用 OpenAI chat-completions 的格式送(1.69.0):工具帶 type:"function",
 * 助理的工具呼叫帶 id,工具結果用 tool_call_id 接回。舊的平鋪寫法({ name, arguments }、
 * 工具結果靠 name 對回)現在只有第一輪過得去 —— 工具結果送回去的那一輪,每個模型都回
 * 8007 validation error,助理一用工具就壞。
 *
 * 跟 openai mode 唯一的差別:助理那一則沒有文字時 content 給空字串。llama、qwen、gpt-oss
 * 的輸入 schema 不收 null(「Type mismatch … not in 'string'」);其餘模型兩種都收。
 */
function toWorkersAiMessages(opts: AiChatOptions): OpenAiMessage[] {
  return toOpenAiMessages(opts).map((message) =>
    message.role === "assistant" && message.content === null ? { ...message, content: "" } : message,
  );
}

/** 回應裡的一個工具呼叫:新格式(function.name / function.arguments 是 JSON 字串)或舊格式。 */
function workersAiToolUse(call: unknown, index: number, fromWire: (name: string) => string): AiChatToolUse | null {
  if (typeof call !== "object" || call === null) return null;
  const c = call as { id?: unknown; name?: unknown; arguments?: unknown; function?: { name?: unknown; arguments?: unknown } };
  if (typeof c.function?.name === "string") {
    return {
      id: typeof c.id === "string" && c.id ? c.id : `wai_${index}_${c.function.name}`,
      name: fromWire(c.function.name),
      input: typeof c.function.arguments === "string" ? parseToolArguments(c.function.arguments) : (c.function.arguments ?? {}),
    };
  }
  if (typeof c.name === "string") {
    // 舊格式不回 id,合成一個穩定的識別碼供工具結果接回。
    return { id: `wai_${index}_${c.name}`, name: fromWire(c.name), input: c.arguments ?? {} };
  }
  return null;
}

/** spec §3:workers-ai 僅部分模型支援 tool use。判定刻意從簡 —— 不維護模型白名單
 *  (Cloudflare 的模型目錄變動比這個 repo 快,白名單只會變成過期的謊言),試打
 *  失敗就退 tool_use_not_supported。
 *
 *  逾時是例外,仍回 "timeout":60s 預算是三種 mode 的共同慣例(spec §3),把它
 *  併進 tool_use_not_supported 會讓「網路慢」看起來像「模型不支援」。
 *
 *  另一個刻意的判斷:模型完全無視 tools、只回一段文字,視為**合法的文字回覆**
 *  (ok:true、toolUses 空)而不是不支援 —— 具備工具能力的模型本來就可以選擇直接
 *  回答,把它判成不支援會產生假陰性。真正不認得的是「回應形狀完全對不上」。 */
export async function chatWorkersAi(
  source: AiChatOptions,
  model: string,
  maxTokens: number,
): Promise<AiChatResult> {
  const wire = toWireChat(source);
  const opts = wire.opts;
  const ai = getAI();
  if (!ai) return { ok: false, error: "not_configured" };
  try {
    const result = await withTimeout(
      ai.run(model, {
        messages: toWorkersAiMessages(opts),
        max_tokens: maxTokens,
        ...(opts.tools.length > 0
          ? {
              tools: opts.tools.map((t) => ({
                type: "function",
                function: { name: t.name, description: t.description, parameters: t.inputSchema },
              })),
            }
          : {}),
      }),
      source.timeoutMs ?? GENERATE_TIMEOUT_MS,
    );
    // 回應有兩種形狀:OpenAI 的 choices[0].message(每個模型都有),以及舊的頂層
    // response / tool_calls(只有一部分模型還帶)。先讀前者,沒有才讀後者。
    const body = result as {
      choices?: { message?: { content?: unknown; tool_calls?: unknown }; finish_reason?: unknown }[];
      response?: unknown;
      tool_calls?: unknown;
      usage?: unknown;
    } | null;
    const message = body?.choices?.[0]?.message;
    const rawCalls = message
      ? Array.isArray(message.tool_calls) ? message.tool_calls : []
      : Array.isArray(body?.tool_calls) ? body.tool_calls : [];
    const toolUses: AiChatToolUse[] = rawCalls.flatMap((call, i) => {
      const use = workersAiToolUse(call, i, wire.fromWire);
      return use ? [use] : [];
    });
    const rawText = message ? message.content : body?.response;
    const text = typeof rawText === "string" ? rawText : "";
    if (!message && toolUses.length === 0 && typeof body?.response !== "string") {
      return { ok: false, error: "tool_use_not_supported" };
    }
    // 盡力而為(1.34.0):Workers AI 的回應形狀不保證有 usage —— 模型目錄與回應
    // 慣例都由 Cloudflare 決定,而這個 mode 的整條路本來就是「試打看看」(見上)。
    // 目前文件上的形狀與 OpenAI 同名(prompt_tokens / completion_tokens),故直接
    // 沿用同一支讀取器;**讀不到就留白,不換算、不從別的欄位推**。
    const usage = openAiUsage(body?.usage);
    return {
      ok: true,
      text,
      toolUses,
      // 到輸出上限時 finish_reason 是 "length"(工具呼叫寫到一半的話,content 是空的、
      // tool_calls 也沒有)。舊格式的回應沒有這個欄位,照舊當作正常收尾。
      stopReason:
        body?.choices?.[0]?.finish_reason === "length" ? "max_tokens" : toolUses.length > 0 ? "tool_use" : "end_turn",
      model,
      ...(usage ? { usage } : {}),
    };
  } catch (e) {
    if (e instanceof Error && e.message === "timeout") {
      return { ok: false, error: "timeout" };
    }
    // 管理員看到的是「不支援工具呼叫」;真正的原因(模型名打錯、上游改了格式)留在 log。
    console.error("[ai] workers-ai chat failed", model, e);
    return { ok: false, error: "tool_use_not_supported" };
  }
}
