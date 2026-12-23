import { toCodeOutput } from "@/ext/agent-code";
import type { AiChatContentBlock, AiChatMessage } from "@/ext/providers/ai";
import type {
  AgentAsk,
  AgentChangeSet,
  AgentChatOutcome,
  AgentCode,
  AgentCodeOutput,
  AgentCodeRun,
  AgentLimitReason,
  AgentMode,
  AgentPlanStep,
  AgentStop,
  AgentToolCallLog,
} from "@/ext/agent-loop";
import type { AgentChangeResult } from "@/ext/agent-runs";

// docs/spec-admin-agent.md §5:面板的 transcript 維護,抽成純函式。
//
// ── 為什麼這件事值得一個獨立、無 React 的模組 ────────────────────────────────
// spec §4 把 transcript 放在前端(server stateless),於是「對話長什麼樣」變成前端
// 的責任。其中有一條規則錯了就會讓**下一次** /chat 被上游整份拒收:
//
//     一個 tool_use 必須有對應的 tool_result。
//
// 核可卡的出口(核可、全部不要、卡片過期)每一條都必須補上結果。少補
// 一條,錯誤不會在按下的當下出現,而是在使用者下一次送出訊息時,以一句看不懂的
// 上游錯誤現身。這種「延遲一拍才炸」的規則不能只靠事件處理器碰巧寫對,要有測試
// 釘住;所以它住在一個沒有 React、沒有 fetch、沒有 DOM 的檔案裡。
//
// 反問卡(spec §4.6)完全適用同一條規則,連出口的數量都一樣:**回答與關閉都要補
// tool_result**。差別只在內容 —— 拒答是合法的資料(admin 就是不想回答),不是錯誤,
// 所以那一則不帶 isError,與核可卡「一項都沒做」刻意標成 isError 的處置相反。
//
// JS 沙盒(spec §4.7)的出口比前兩張卡多,而規則一字不變:**跑完、逾時、丟例外、
// 被關掉,四條路都要補 tool_result**。四條裡有三條是「沒有答案」,所以特別容易在
// 實作時只接上成功那一條 —— 那正是這條規則住在一個有測試的純函式檔裡的理由。
//
// ── 兩份資料,一個真相 ──────────────────────────────────────────────────────
// state 同時帶 `messages`(送去 /chat 的線上形狀)與 `entries`(渲染用的條目)。
// 看起來像重複,但兩者承載的東西不同:messages 是上游要的、必須合法的;entries 帶
// 的是只有這一輪回應才知道、而 messages 裡表達不出來的東西(工具是否失敗、結果有
// 沒有被截斷、每一項變更做了沒有)。要嘛在渲染時反推(推不出來),要嘛留著 ——
// 留著,並且讓 entries 永遠由 messages 的同一次更新一起產生。
//
// 純度:不呼叫 randomUUID / Date.now。entry id 由 state 自帶的序號產生,同樣的
// 輸入永遠得到同樣的輸出 —— 測試因此可以直接比對整份 state。

/** tool_result 內文上限(字元)。/chat route 的單塊上限大得多,這裡取遠小於它
 *  的值:反問卡的答案與沙盒的輸出會原樣進下一輪脈絡,一筆大 result 撐爆的是模型的
 *  注意力,不是 HTTP body。(核可卡的結果由 server 組好,不經過這裡。) */
export const CLIENT_TOOL_RESULT_MAX_CHARS = 4_000;

/**
 * 核可卡的處置。
 *   pending = 還在等人按;
 *   decided = 人決定了,每一項的下場在 results;
 *   expired = server 已經不認得這一組(放太久、或舊版留下來的卡),沒有執行。
 */
export type ChangesResolution = "pending" | "decided" | "expired";

/** 反問卡的處置。pending = 卡片還在等人回答。 */
export type AskResolution = "pending" | "answered" | "dismissed";

/**
 * admin 給的答案。options 模式給 choice(allowFreeText 時可再帶 freeText),
 * fields 模式給 values。三個欄位都選填是刻意的:這個形狀同時是**回給模型的
 * tool_result 內容**與**卡片解決後要顯示的東西**,而模式由卡片自己決定。
 */
export interface AskAnswer {
  choice?: string;
  freeText?: string;
  values?: Record<string, string>;
}

/**
 * 沙盒卡的處置。
 *   pending  = 還在跑(或還沒開始跑)—— 這是**唯一**會自動離開的狀態;
 *   ran      = 跑完了,成功或失敗都算(答案在 output 裡);
 *   declined = admin 關掉了卡片,程式碼沒有跑。
 */
export type CodeResolution = "pending" | "ran" | "declined";

/** 渲染用的條目。UI 只認識這個 union,不必自己解析 content blocks。 */
export type TranscriptEntry =
  | { kind: "user"; id: string; text: string }
  | { kind: "assistant"; id: string; text: string }
  // calls 直接沿用 loop 的 log 形狀,所以 1.33.0 的 `display`(結果卡)是**免費**
  // 跟著進來的 —— 本模組一行都不用改。這是刻意的:條目與 log 若各自定義形狀,
  // 每加一個顯示用欄位就要在中間補一次搬運,而那條搬運線遲早會漏掉一個欄位。
  | { kind: "toolCalls"; id: string; calls: AgentToolCallLog[] }
  | {
      kind: "changes";
      id: string;
      set: AgentChangeSet;
      /** 對位用(同一份 transcript 裡可以有很多張卡)。 */
      toolUseId: string;
      resolution: ChangesResolution;
      /** 每一項的下場;執行到一半時是目前為止的進度。 */
      results?: AgentChangeResult[];
    }
  | {
      kind: "ask";
      id: string;
      ask: AgentAsk;
      /** 對位用(同一份 transcript 裡可以有很多張卡)。 */
      toolUseId: string;
      resolution: AskResolution;
      /** resolution:"answered" 時 admin 選了/填了什麼。 */
      answer?: AskAnswer;
    }
  | {
      kind: "code";
      id: string;
      code: AgentCode;
      /** 對位用(同一份 transcript 裡可以有很多張卡)。 */
      toolUseId: string;
      resolution: CodeResolution;
      /** resolution:"ran" 時沙盒回報了什麼(卡片據此顯示成功/失敗與 logs)。 */
      output?: AgentCodeOutput;
    }
  | {
      kind: "notice";
      id: string;
      /** 沒做完就停下來的三種情況。**停下來一定要說**:少了它,做到一半看起來就像做完了。 */
      tone: "limit" | "stopped" | "error";
      /** limit → AgentLimitReason;error → 錯誤碼(not_configured / 上游摘要 …)。 */
      detail?: string;
    };

/** 等人核可的一組變更。 */
export interface PendingChanges {
  set: AgentChangeSet;
  toolUseId: string;
  /** 這張卡是在執行提早停下來時送出來的:處理完之後不自己接著跑,等人按繼續。 */
  stopped: boolean;
}

/** 待回答的反問卡。 */
export interface PendingAsk {
  ask: AgentAsk;
  toolUseId: string;
}

/** 待執行的沙盒卡。 */
export interface PendingCode {
  code: AgentCode;
  toolUseId: string;
}

export interface TranscriptState {
  /** 送去 /chat 的完整 transcript。 */
  messages: AiChatMessage[];
  entries: TranscriptEntry[];
  /** 待核可的變更;非 null 時 composer 必須鎖住(一次只處理一張卡)。 */
  pendingChanges: PendingChanges | null;
  /** 待回答的反問卡;同樣鎖住 composer。與 pendingChanges 不可能同時非 null —— loop 一輪
   *  最多攔下一個 tool_use(agent-loop 的攔截段)。 */
  pendingAsk: PendingAsk | null;
  /** 待執行的沙盒卡;同樣鎖住 composer。與上面兩個同理,三者最多一個非 null。
   *  差別只在**誰去處理它**:前兩張等 admin 按,這一張等瀏覽器跑完。 */
  pendingCode: PendingCode | null;
  /** 接續哪一次執行。這段對話從頭到尾同一個,準備到一半的變更才接得回來。 */
  runId: string | null;
  /** 人選的工作方式。新對話一律從 "ask" 開始。 */
  mode: AgentMode;
  /** 目前的任務清單(server 給什麼就是什麼)。 */
  plan: AgentPlanStep[];
  /** 下一個 entry id 的序號(見檔頭的純度說明)。 */
  seq: number;
}

/** 核可卡的出口。decided 帶 /execute 做完之後的回應。 */
export type ChangesDecision =
  | { kind: "decided"; items: AgentChangeResult[]; content: string }
  | { kind: "expired" };

/** 反問卡的出口。兩條都會補一則 tool_result(見檔頭)。 */
export type AskDecision =
  | { kind: "answered"; answer: AskAnswer }
  | { kind: "dismissed" };

/**
 * 沙盒卡的出口。
 *
 * `ran` 涵蓋**所有真的跑過的結果** —— 成功、丟例外、逾時都是同一個 kind,差別在
 * AgentCodeRun 裡的 ok/error。刻意不為失敗另開一個 kind:那會讓「四條路都要補
 * tool_result」變成「五條路」,而每多一條就多一個會被忘記接上的出口。
 */
export type CodeDecision =
  | { kind: "ran"; run: AgentCodeRun }
  | { kind: "declined" };

export function emptyTranscript(): TranscriptState {
  return {
    messages: [],
    entries: [],
    pendingChanges: null,
    pendingAsk: null,
    pendingCode: null,
    runId: null,
    mode: "ask",
    plan: [],
    seq: 0,
  };
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function textOf(message: AiChatMessage): string {
  return message.content
    .filter((b): b is Extract<AiChatContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value ?? null) ?? "null";
  } catch {
    // 迴圈參照 / BigInt。丟掉內容也要留下形狀,模型看得到「有東西但讀不到」。
    return '"[unserializable result]"';
  }
}

/** 超限截斷並**標注**。標注不是禮貌:模型看不到自己收到的是半份資料時,會把它
 *  當成完整事實,然後基於那個事實決定下一步(同 agent-tool-results 的 boundedResult)。 */
function bounded(raw: string): string {
  if (raw.length <= CLIENT_TOOL_RESULT_MAX_CHARS) return raw;
  return `${raw.slice(0, CLIENT_TOOL_RESULT_MAX_CHARS)}\n…[truncated: showing ${CLIENT_TOOL_RESULT_MAX_CHARS} of ${raw.length} characters]`;
}

/**
 * transcript 裡沒有對應 tool_result 的 tool_use id。
 *
 * 這是「這份對話送得出去嗎」的判準,不是除錯輔助:懸空的 tool_use 會讓上游拒收
 * 整份請求。面板在送出前拿它當守門(見 canSend),測試拿它當斷言。
 */
export function findDanglingToolUseIds(messages: readonly AiChatMessage[]): string[] {
  const answered = new Set<string>();
  const used: string[] = [];
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_use") used.push(block.id);
      else if (block.type === "tool_result") answered.add(block.toolUseId);
    }
  }
  return used.filter((id) => !answered.has(id));
}

/** 可以送出下一則訊息嗎。有待處理的卡(核可 / 反問 / 沙盒)、或有懸空的 tool_use
 *  都不行。 */
export function canSend(state: TranscriptState): boolean {
  return (
    state.pendingChanges === null &&
    state.pendingAsk === null &&
    state.pendingCode === null &&
    findDanglingToolUseIds(state.messages).length === 0
  );
}

/**
 * 該不該有一顆「繼續」。沒有卡在等,而且話停在半路:最後一則是工具結果或使用者的話
 * (模型還沒接話 —— 停下來、斷線、重新整理都會這樣),或最後一個條目是「沒做完」的說明。
 */
export function canContinue(state: TranscriptState): boolean {
  if (!canSend(state)) return false;
  const last = state.entries.at(-1);
  if (last?.kind === "notice" && last.detail === "not_configured") return false;
  return state.messages.at(-1)?.role === "user" || last?.kind === "notice";
}

// ---------------------------------------------------------------------------
// entries 的組裝
// ---------------------------------------------------------------------------

interface EntryBuilder {
  entries: TranscriptEntry[];
  seq: number;
}

function pushEntry(
  builder: EntryBuilder,
  make: (id: string) => TranscriptEntry,
): EntryBuilder {
  return {
    entries: [...builder.entries, make(`e${builder.seq}`)],
    seq: builder.seq + 1,
  };
}

/**
 * 把這一輪新增的訊息(delta)攤成渲染條目。
 *
 * toolCalls 的歸位是精確的、不是猜的:loop 把一個 assistant 回合的所有 tool_result
 * 塞進緊接的**同一則** user 訊息(上游的格式要求;停下來的那一個自成一則、沒有結果),所以那一則訊息裡有幾個
 * tool_result,就對應 outcome.toolCalls 的接下來幾筆。依序消耗即可對齊。
 */
function foldAppended(
  builder: EntryBuilder,
  appended: readonly AiChatMessage[],
  toolCalls: readonly AgentToolCallLog[],
): EntryBuilder {
  let next = builder;
  let logIndex = 0;

  for (const message of appended) {
    if (message.role === "assistant") {
      const text = textOf(message);
      if (text) next = pushEntry(next, (id) => ({ kind: "assistant", id, text }));
      continue;
    }
    const resultCount = message.content.filter((b) => b.type === "tool_result").length;
    const calls = toolCalls.slice(logIndex, logIndex + resultCount);
    logIndex += resultCount;
    if (calls.length > 0) {
      next = pushEntry(next, (id) => ({ kind: "toolCalls", id, calls: [...calls] }));
    }
  }

  // 對不上的殘餘(理論上不會有:每一筆 log 都來自一個 tool_result)。寧可多渲染
  // 一段也不要靜默吞掉 —— 吞掉的話「agent 到底查了什麼」就不見了。
  const rest = toolCalls.slice(logIndex);
  if (rest.length > 0) {
    next = pushEntry(next, (id) => ({ kind: "toolCalls", id, calls: [...rest] }));
  }
  return next;
}

// ---------------------------------------------------------------------------
// 對外的 reducer
// ---------------------------------------------------------------------------

/** 使用者送出一則訊息。空白字串不進 transcript(上游會拒收空 content)。 */
export function appendUserMessage(
  state: TranscriptState,
  text: string,
): TranscriptState {
  const trimmed = text.trim();
  if (trimmed.length === 0) return state;
  const built = pushEntry(
    { entries: state.entries, seq: state.seq },
    (id) => ({ kind: "user", id, text: trimmed }),
  );
  return {
    ...state,
    // 上一件工作的清單做完了就收掉(server 那邊同一條規則);沒做完的留著,可能是要接著做。
    plan: state.plan.every((step) => step.status === "done") ? [] : state.plan,
    messages: [...state.messages, { role: "user", content: [{ type: "text", text: trimmed }] }],
    entries: built.entries,
    seq: built.seq,
  };
}

/** 沒做完就停下來 → 對話裡的那一行說明。 */
function pushStop(builder: EntryBuilder, stop: AgentStop): EntryBuilder {
  return pushEntry(builder, (id) =>
    stop.kind === "limit"
      ? { kind: "notice", id, tone: "limit", detail: stop.reason }
      : stop.kind === "error"
        ? { kind: "notice", id, tone: "error", detail: stop.error }
        : { kind: "notice", id, tone: "stopped" },
  );
}

/** 人按了停止,而這一次沒有(或等不到)server 的 outcome:照樣在對話裡說清楚。 */
export function applyStopped(state: TranscriptState): TranscriptState {
  return { ...state, ...pushStop({ entries: state.entries, seq: state.seq }, { kind: "stopped" }) };
}

/** 這個 outcome 沒做完嗎。「回答寫到長度上限」的外表是一則正常的文字,所以也在這裡認。 */
function stopOf(outcome: AgentChatOutcome): AgentStop | undefined {
  switch (outcome.status) {
    case "changes":
      return outcome.stop;
    case "limit":
      return { kind: "limit", reason: outcome.reason };
    case "stopped":
      return { kind: "stopped" };
    case "error":
      return { kind: "error", error: outcome.error };
    case "text":
      return outcome.stopReason === "max_tokens"
        ? { kind: "limit", reason: "length" satisfies AgentLimitReason }
        : undefined;
    default:
      return undefined;
  }
}

/**
 * 套用一次 /chat 的回應。
 *
 * `appended` 是 delta(agent-loop 檔頭明言),所以這裡是 concat 而不是取代。每一種
 * status 都會走到這裡:即使 status:"error",loop 已經跑完的那幾步仍是合法的
 * assistant/tool_result 配對,接上去才不會把使用者已經付出的等待丟掉。
 */
export function applyChatOutcome(
  state: TranscriptState,
  outcome: AgentChatOutcome,
): TranscriptState {
  let built = foldAppended(
    { entries: state.entries, seq: state.seq },
    outcome.appended,
    outcome.toolCalls,
  );
  let pendingChanges = state.pendingChanges;
  let pendingAsk = state.pendingAsk;
  let pendingCode = state.pendingCode;

  // 說明排在卡片前面:先知道「停在半路」,再決定要不要核可手上這幾項。
  const stop = stopOf(outcome);
  if (stop) built = pushStop(built, stop);

  if (outcome.status === "changes") {
    pendingChanges = {
      set: outcome.changeSet,
      toolUseId: outcome.toolUseId,
      stopped: stop !== undefined,
    };
    built = pushEntry(built, (id) => ({
      kind: "changes",
      id,
      set: outcome.changeSet,
      toolUseId: outcome.toolUseId,
      resolution: "pending",
    }));
  } else if (outcome.status === "ask") {
    pendingAsk = { ask: outcome.ask, toolUseId: outcome.toolUseId };
    built = pushEntry(built, (id) => ({
      kind: "ask",
      id,
      ask: outcome.ask,
      toolUseId: outcome.toolUseId,
      resolution: "pending",
    }));
  } else if (outcome.status === "code") {
    pendingCode = { code: outcome.code, toolUseId: outcome.toolUseId };
    built = pushEntry(built, (id) => ({
      kind: "code",
      id,
      code: outcome.code,
      toolUseId: outcome.toolUseId,
      resolution: "pending",
    }));
  }

  return {
    ...state,
    // 伺服器把較早的對話整理成摘要了(1.71.0):換成它給的那一份再接上這一輪。畫面上的紀錄(entries)不動。
    messages: [...(outcome.compacted ?? state.messages), ...outcome.appended],
    entries: built.entries,
    seq: built.seq,
    pendingChanges,
    pendingAsk,
    pendingCode,
    // 連執行都沒能開始時(沒有 runId)維持原樣。
    ...(outcome.runId ? { runId: outcome.runId, plan: outcome.plan ?? [] } : {}),
  };
}

const EXPIRED_CONTENT = jsonText({
  reviewed: false,
  reason:
    "This review card is no longer valid, so nothing was executed now. Look up the current state, then stage the changes again if they are still needed.",
});

/** 執行到一半的進度:只更新那張卡,不動 messages(還沒有結果可以接回)。 */
export function applyChangesProgress(
  state: TranscriptState,
  results: AgentChangeResult[],
): TranscriptState {
  const toolUseId = state.pendingChanges?.toolUseId;
  return {
    ...state,
    entries: state.entries.map((entry) =>
      entry.kind === "changes" && entry.toolUseId === toolUseId ? { ...entry, results } : entry,
    ),
  };
}

/**
 * 處置目前這張核可卡(決定做完了、或卡片已經過期)。
 *
 * **每一條路都會補一則 tool_result** —— 這是本模組存在的理由(見檔頭)。內文由 server 組好
 * (哪一項做了、哪一項沒做、人說了什麼理由),這裡原樣接上。沒有待處理的卡時原樣回傳:
 * 重複點擊不該產生第二則結果。
 */
export function applyChangesResolution(
  state: TranscriptState,
  decision: ChangesDecision,
): TranscriptState {
  const pending = state.pendingChanges;
  if (!pending) return state;

  const items = decision.kind === "decided" ? decision.items : [];
  // 一項都沒做就標成 isError:沒有它,模型很容易把一份「都不要」的結果讀成「做完了」,
  // 然後在下一句向 admin 回報一件從未發生的事。
  const isError = !items.some((item) => item.state === "done");
  return {
    ...state,
    messages: [
      ...state.messages,
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: pending.toolUseId,
            content: decision.kind === "decided" ? decision.content : EXPIRED_CONTENT,
            ...(isError ? { isError: true } : {}),
          },
        ],
      },
    ],
    // 用 toolUseId 對位而不是「最後一張卡」—— 對位錯誤在畫面上是「另一張卡變成已執行」,
    // 那比不更新更糟。
    entries: state.entries.map((entry) =>
      entry.kind === "changes" && entry.toolUseId === pending.toolUseId && entry.resolution === "pending"
        ? {
            ...entry,
            resolution: decision.kind,
            ...(decision.kind === "decided" ? { results: items } : {}),
          }
        : entry,
    ),
    pendingChanges: null,
  };
}

/** 決定 → 要接回 transcript 的 tool_result 內文(spec §4.6)。 */
function askResultContent(decision: AskDecision): string {
  if (decision.kind === "dismissed") {
    // **不帶 isError**:admin 不想回答是一個合法的答案,模型接著該做的是換個
    // 做法或直接說做不到,而不是把它當成一次失敗去重試。與核可卡「一項都沒做」
    // 刻意標成 isError 相反 —— 那邊要防的是模型把它讀成「做完了」。
    return jsonText({
      answered: false,
      reason: "dismissed by the administrator",
    });
  }
  const { choice, freeText, values } = decision.answer;
  return bounded(
    jsonText({
      answered: true,
      ...(choice === undefined ? {} : { choice }),
      ...(freeText === undefined ? {} : { freeText }),
      ...(values === undefined ? {} : { values }),
    }),
  );
}

/**
 * 處置目前這張反問卡(回答、或關閉)。
 *
 * 與 applyChangesResolution 是同一個形狀、同一條鐵律:**兩條路都補一則
 * tool_result**。沒有待處理的反問時原樣回傳(重複點擊、關閉與回答的競態)。
 */
export function applyAskResolution(
  state: TranscriptState,
  decision: AskDecision,
): TranscriptState {
  const pending = state.pendingAsk;
  if (!pending) return state;

  const resultMessage: AiChatMessage = {
    role: "user",
    content: [
      {
        type: "tool_result",
        toolUseId: pending.toolUseId,
        content: askResultContent(decision),
      },
    ],
  };

  const resolution: AskResolution =
    decision.kind === "dismissed" ? "dismissed" : "answered";

  let patched = false;
  const entries = state.entries.map((entry) => {
    if (patched || entry.kind !== "ask") return entry;
    if (entry.toolUseId !== pending.toolUseId) return entry;
    if (entry.resolution !== "pending") return entry;
    patched = true;
    return {
      ...entry,
      resolution,
      ...(decision.kind === "answered" ? { answer: decision.answer } : {}),
    };
  });

  return {
    ...state,
    messages: [...state.messages, resultMessage],
    entries,
    pendingAsk: null,
  };
}

/**
 * 決定 → 要接回 transcript 的 tool_result 內文 + 渲染用的結果(spec §4.7)。
 *
 * 收斂與截斷全在 @/ext/agent-code 的 toCodeOutput(純函式,server 與前端共用同
 * 一份);這裡只負責把它包成一則 tool_result。
 */
function codeResult(decision: CodeDecision): {
  content: string;
  output?: AgentCodeOutput;
} {
  if (decision.kind === "declined") {
    // **不帶 isError**,與反問卡的「跳過」同理:admin 不想讓它跑是一個合法的決定,
    // 不是一次失敗。模型接著該做的是換個做法(或直接說它算不出來),而不是把這
    // 當成一次錯誤去重試同一段程式碼。
    return {
      content: jsonText({
        ok: false,
        declined: true,
        reason:
          "The administrator did not run this code. Nothing was executed. Do not retry the same snippet.",
      }),
    };
  }
  const output = toCodeOutput(decision.run);
  return { content: bounded(jsonText(output)), output };
}

/**
 * 處置目前這張沙盒卡(跑完了、或被關掉)。
 *
 * 與另外兩支 apply*Resolution 是同一個形狀、同一條鐵律:**每一條出口都補一則
 * tool_result**。這裡的出口比較多(成功 / 例外 / 逾時 / 被關掉),但它們在型別上
 * 只有兩個 kind —— 前三種都是 `ran`,差別在 run.ok 與 run.error。少了哪一種都不會
 * 在當下出錯,而是在使用者下一次送出訊息時被上游拒收。
 *
 * 沒有待處理的沙盒卡時原樣回傳(重複回報、關閉與完成的競態)。
 */
export function applyCodeResolution(
  state: TranscriptState,
  decision: CodeDecision,
): TranscriptState {
  const pending = state.pendingCode;
  if (!pending) return state;

  const { content, output } = codeResult(decision);
  const resultMessage: AiChatMessage = {
    role: "user",
    content: [{ type: "tool_result", toolUseId: pending.toolUseId, content }],
  };

  const resolution: CodeResolution =
    decision.kind === "declined" ? "declined" : "ran";

  let patched = false;
  const entries = state.entries.map((entry) => {
    if (patched || entry.kind !== "code") return entry;
    if (entry.toolUseId !== pending.toolUseId) return entry;
    if (entry.resolution !== "pending") return entry;
    patched = true;
    return { ...entry, resolution, ...(output ? { output } : {}) };
  });

  return {
    ...state,
    messages: [...state.messages, resultMessage],
    entries,
    pendingCode: null,
  };
}

/**
 * 畫面用:相連的工具列併成一列。模型一步叫一個工具時,四十步就是四十行「用了 1 個工具」。
 * 只影響怎麼畫,存的仍是一步一筆。
 */
export function joinToolCalls(entries: readonly TranscriptEntry[]): TranscriptEntry[] {
  const joined: TranscriptEntry[] = [];
  for (const entry of entries) {
    const last = joined.at(-1);
    if (entry.kind === "toolCalls" && last?.kind === "toolCalls") {
      joined[joined.length - 1] = { ...last, calls: [...last.calls, ...entry.calls] };
    } else {
      joined.push(entry);
    }
  }
  return joined;
}
