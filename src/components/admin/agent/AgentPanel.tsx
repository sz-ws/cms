"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowUp, Check } from "lucide-react";
import { ThinkingOrb } from "thinking-orbs";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n/I18nProvider";
import { usePrefersReducedMotion } from "@/lib/dotmatrix-hooks";
import { RingDot } from "@/components/admin/dashboard/RingDot";
import type { AgentChatOutcome, AgentLoopEvent, AgentMode, AgentToolCallLog } from "@/ext/agent-loop";
import type { AgentPage } from "@/ext/agent-page-request";
import type { AgentChangeDecision, AgentChangeResult } from "@/ext/agent-runs";
import { AskCard } from "./AskCard";
import { CodeCard } from "./CodeCard";
import { Composer } from "./Composer";
import { DisplayCards } from "./DisplayCard";
import { MessageBubble } from "./MessageBubble";
import { PageChips } from "./PageChips";
import { readSelection, storeSelection } from "./page-handoff";
import { PlanCard } from "./PlanCard";
import { OpenLink, ProposalCard, UndoLink, UnsavedNote } from "./ProposalCard";
import { ToolCallsSection } from "./ToolCallsSection";
import type { AgentToolSummary } from "./tools";
import {
  appendUserMessage,
  applyAskResolution,
  applyChangesProgress,
  applyChangesResolution,
  applyChatOutcome,
  applyCodeResolution,
  applyStopped,
  canContinue,
  canSend,
  emptyTranscript,
  joinToolCalls,
} from "./transcript";
import type {
  AskAnswer,
  AskDecision,
  ChangesDecision,
  CodeDecision,
  TranscriptState,
} from "./transcript";
import { applyLoopEvent, emptyStreaming, splitSseFrames } from "./stream";
import type { StreamingState } from "./stream";
import {
  readStoredTranscript,
  transcriptStorageKey,
  writeStoredTranscript,
} from "./persist";

// docs/spec-admin-agent.md §5:/admin/agent 對話面板的本體。
//
// 這個元件只做三件事:接線 /chat、/execute 與 /stop、把 transcript.ts 的純函式串起來、
// 渲染。**所有關於「對話應該長什麼樣」的規則都不在這裡** —— 尤其是「卡片的
// 每一條出口都要補 tool_result」那一條,它住在 transcript.ts 並且有測試釘住。這裡若
// 自己拼一則訊息,那條規則就多了一個沒被測到的實作。
//
// server 是 stateless(spec §4):transcript 由本元件持有,每次 /chat 送完整份。
//
// **「開新對話」不在這個檔案裡**:那顆按鈕住 AgentPanelLoader,做法是換掉本元件的
// key 讓整個 panel remount。理由是「要清哪些 state」這個問題本身就不該存在 ——
// busy / executing / transport / streaming / abortRef 之外未來還會再長出東西,而
// 一個忘了清的 state 在畫面上會表現成「新對話一開始就卡住」。remount 之後這些
// state 一律回到初值,連下面那個 unmount effect 都會順手中止進行中的 /chat。
// 本元件對外只負責**回報狀態**(onStatusChange),讓那顆按鈕知道自己該不該出現。
//
// 核可卡處置之後會**自動再打一次 /chat**:tool_result 接回去了,模型還沒看過它。
// 少了這一步,admin 按下核可之後會看到一個結果卡然後沒有下文。反問卡(§4.6)的
// 回答與關閉走同一條路 —— 它只是換一種 tool_result 內容。例外是提早停下來時送出的卡:
// 人按過停止、或上限到了,處理完就停在那裡,等人按「繼續」。
//
// ── 長工作 ─────────────────────────────────────────────────────────────────
// 一個請求只跑幾步;server 回 `paused` 時面板自己帶著 runId 接著送(runChat 的迴圈)。
// 上限記在 server 的 run 上,`resume:true` 只表示「這不是人叫的」,所以面板多送幾次也不會
// 多出額度。停止分兩段:第一下請 server 做完手上這一步就停(做完的都接得回來),第二下
// 直接斷線。沒做完就停下來的每一種情況,transcript.ts 都會放一行說明,下面再給一顆「繼續」。
//
// ── §4.7:JS 沙盒 ───────────────────────────────────────────────────────────
// 第三張會讓對話停下來的卡,而它是**唯一一張不等人**的:outcome 帶著程式碼進來,
// 下面那個 effect 立刻把它丟進 ./code-sandbox(worker + QuickJS,惰性載入),跑完
// 補 tool_result、續跑 /chat。admin 唯一的介入是「不要執行」,而那條路照樣補一則
// tool_result(見 transcript.ts 檔頭的鐵律)。
//
// 執行那一層是 dynamic import 的:沙盒會拉進約 600 KB 的 QuickJS/WASM,而絕大多數
// 對話一次都不會用到它。這一層與 AgentPanel 自己的 next/dynamic 界線是兩件獨立的
// 事,兩道都要 —— 面板那道讓它不進全站 bundle,這一道讓它不進面板的 chunk。
//
// ── 1.32.0:串流 ────────────────────────────────────────────────────────────
// 送出改帶 `Accept: text/event-stream`,回應逐事件到達(SSE 的切割與顯示狀態都是
// ./stream.ts 的純函式)。**但 transcript 的來源沒有變**:串流出來的字只進
// `streaming` 這個暫態 state,transcript 一律等最後那個 outcome 事件、走
// applyChatOutcome 組裝 —— 收到 outcome 的當下就把暫態整段丟掉換成正式條目。
//
// 降級是自然的:回應的 content-type 不是 event-stream(舊 core、中間有代理把它
// 緩衝掉)就退回讀一次 JSON,兩條路最後都是同一個 AgentChatOutcome。
//
// ── 1.33.0:結果卡 ──────────────────────────────────────────────────────────
// 帶 `display` 的工具呼叫會在摺疊的工具清單**上方**多渲染一張圖表卡(DisplayCard)。
// 那張卡的每一個數字都來自 tool 自己的 run() 結果,不經過模型(見 ext/agent-display.ts)
// —— 所以它可以被當成事實讀,而卡片上方那段助理文字不行。這件事在這個檔案裡沒有
// 任何決策空間:display 隨 outcome 進來,這裡只負責畫。
//
// ── localStorage:重整不再把整段對話丟掉 ────────────────────────────────────
// 規則全住 ./persist.ts(純函式、有測試);這裡只有兩個接點:初始 state 從那裡讀、
// state 一變就寫回去。**讀回來的東西一定是合法的**(persist 的契約:不合法就回 null),
// 所以這裡不必、也不該再補一層「修一修」——修出來的 transcript 沒有人驗得動。
//
// 還原之後帶著 pendingChanges / pendingAsk 是**正常狀態**,卡片會跟著回來、照樣可以決定:
// 變更的內容存在 server,這裡送出去的只有那一組的編號與每一項的決定。放太久 server 已經
// 清掉的那一組會回 404,卡片標成過期,助理會知道什麼都沒執行。

/** AI 設定在設定頁的那一區(?section= 是那一區的 id,見 components/admin/settings-nav.ts)。 */
const AI_SETTINGS_HREF = "/admin/settings?section=core-ai";

/** 面板目前的狀態摘要,回報給持有「開新對話」按鈕的那一層。 */
export interface AgentPanelStatus {
  /** 有東西可以清嗎(沒有內容時那顆按鈕不該出現)。 */
  hasContent: boolean;
  /** 正在跑 /chat 或 /execute。中途 remount 會中止進行中的請求,所以按鈕要禁用。 */
  busy: boolean;
}

interface AgentPanelProps {
  /** server component 在 server 端從 buildAgentToolRegistry() 取出後傳下來。 */
  tools: AgentToolSummary[];
  /** 目前登入者的 id(page.tsx 的 requireAuth 拿到後傳下來)。localStorage 的 key
   *  綁它 —— 同一台機器換人登入不能撿到別人的對話(見 ./persist.ts)。 */
  userId: string;
  /** 從哪一頁打開的(server 認過的);null = 沒有,或人拿掉了。 */
  page: AgentPage | null;
  onPageRemove: () => void;
  /** 空面板上的建議。按下去就送出。 */
  suggestions: AgentSuggestions;
  /** 狀態回報。**呼叫端必須給一個穩定的 callback**(見下面 effect 的說明)。 */
  onStatusChange?: (status: AgentPanelStatus) => void;
}

/** 站上現有的東西算出來的建議(ext/dx/agent-suggestions.ts)。page 是跟打開的那一頁有關的。 */
export interface AgentSuggestions {
  page: readonly string[];
  site: readonly string[];
}

/** 傳輸層(而非 loop 層)的失敗。loop 的失敗走 transcript 的 notice entry。 */
type TransportError = "rate_limited" | "network" | "forbidden" | "unknown";

export function AgentPanel({ tools, userId, page, onPageRemove, suggestions, onStatusChange }: AgentPanelProps) {
  const t = useT();
  const storageKey = transcriptStorageKey(userId);
  // 還原:initializer 只在第一次 render 跑一次,所以不會每次 render 都去解一份
  // JSON。ssr:false 讓這個元件本來就只在瀏覽器裡跑,typeof window 的 guard 仍留在
  // persist 那一側 —— 它是一個純模組的契約,不該依賴「誰在用它」。
  const [state, setState] = useState<TranscriptState>(
    () => readStoredTranscript(storageKey) ?? emptyTranscript(),
  );
  /** 人在那一頁選取的字。 */
  const [selection, setSelection] = useState<string | null>(() => (page ? readSelection(page.path) : null));
  const [busy, setBusy] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [transport, setTransport] = useState<TransportError | null>(null);
  const [streaming, setStreaming] = useState<StreamingState | null>(null);
  const [stopping, setStopping] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  /** 等核可的那一張卡;沒有時是 null。 */
  const pendingCardRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  /** 進行中的那一次 /chat。開新對話、重新送出、unmount 都要中止它 —— 不中止的話
   *  一個離開了的畫面仍在 server 上跑 8 步的 loop。 */
  const abortRef = useRef<AbortController | null>(null);
  /** 進行中的那一次沙盒執行(§4.7)。unmount 與「不要執行」都要中止它,否則一個
   *  離開了的畫面仍留著一個在跑無窮迴圈的 worker。 */
  const codeAbortRef = useRef<AbortController | null>(null);
  /** 已經開跑過的沙盒卡 toolUseId。下面那個 effect 每次 state 變動都會重跑,靠它
   *  保證同一張卡只跑一次 —— 跑兩次會補出兩則同 id 的 tool_result。 */
  const codeStartedRef = useRef<string | null>(null);
  /**
   * 已經補過結果的沙盒卡 toolUseId。
   *
   * 這是「一張卡只補一則 tool_result」的**真正**守門,而且非它不可:沙盒跑完那一刻
   * 是在一個 microtask 裡 setState,而 React 要等一次排程過的 render 才會把新的
   * state 交出來 —— 在那之間 admin 按下的「不要執行」讀到的仍是舊的 state,於是同
   * 一個 toolUseId 會被補上第二則 tool_result,而那份 transcript 下一句話就送不出去。
   * 用 ref **同步**佔位就沒有這個縫。
   */
  const codeSettledRef = useRef<string | null>(null);
  /** 這一次執行裡按過停止了嗎(同步讀得到的那一份;畫面用 stopping)。 */
  const stopRef = useRef(false);
  /** 最新的 state。沙盒是非同步的,補結果時要接在**當下**那份 transcript 後面。 */
  const stateRef = useRef(state);

  useEffect(() => {
    stateRef.current = state;
  });

  useEffect(
    () => () => {
      abortRef.current?.abort();
      codeAbortRef.current?.abort();
    },
    [],
  );

  // 落地。deps 只有 state 與 key —— 串流中變動的是 streaming 那個暫態,不是這裡,
  // 所以逐字到達的過程不會觸發任何一次序列化(transcript 一輪只在 outcome 到達時
  // 換一次)。
  useEffect(() => {
    writeStoredTranscript(storageKey, state);
  }, [storageKey, state]);

  const hasContent = state.entries.length > 0;
  /** /chat 或 /execute 進行中。對外收成**一個**布林:上一層要的是「那顆按鈕能不能
   *  按」,不是我們內部怎麼分工。 */
  const working = busy || executing;

  // 狀態回報。callback 先收進 ref 再呼叫,是為了讓真正的 effect deps 只有那兩個
  // 布林 —— 把 onStatusChange 直接放進 deps 的話,呼叫端只要在 render 裡現做一個
  // 箭頭函式(最自然的寫法),每次 render 都會重跑 effect → 上層 setState →
  // 再 render,那就是一個 render 迴圈。ref 讓「呼叫誰」與「何時呼叫」分開。
  const statusRef = useRef(onStatusChange);
  useEffect(() => {
    statusRef.current = onStatusChange;
  });
  useEffect(() => {
    statusRef.current?.({ hasContent, busy: working });
  }, [hasContent, working]);

  // 新內容進來就捲到底;核可卡比畫面高時停在卡片開頭,第一項才看得到。串流中把 behavior 換成 auto:smooth 的動畫時間長於兩個
  // token 的間隔,連續呼叫會互相打斷,結果是捲不到底。
  useEffect(() => {
    const card = pendingCardRef.current;
    const view = logRef.current;
    const tall = card !== null && view !== null && card.offsetHeight > view.clientHeight;
    (tall ? card : bottomRef.current)?.scrollIntoView({
      block: tall ? "start" : "end",
      behavior: streaming ? "auto" : "smooth",
    });
  }, [state.entries.length, busy, streaming]);

  /** 送一次 /chat。讀不到 outcome、或 HTTP 沒有接受,都以 TransportFailure 丟出去。 */
  async function requestChat(
    current: TranscriptState,
    resume: boolean,
    signal: AbortSignal,
    onRun: (id: string) => void,
  ): Promise<AgentChatOutcome> {
    const res = await fetch("/api/admin/agent/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // 這一個 header 就是「請串流」。server 沒帶它時的行為與 1.31.0 相同。
        accept: "text/event-stream",
      },
      body: JSON.stringify({
        messages: current.messages,
        mode: current.mode,
        ...(current.runId ? { runId: current.runId } : {}),
        resume,
        ...(page || selection ? { page: { ...(page ? { path: page.path } : {}), ...(selection ? { selection } : {}) } } : {}),
      }),
      signal,
    });
    if (!res.ok) throw new TransportFailure(transportCode(res.status));
    const outcome = await readChatResponse(res, (event) => {
      if (event.type === "run") onRun(event.id);
      setStreaming((prev) => (prev ? applyLoopEvent(prev, event) : prev));
    });
    // 串流結束卻沒有 outcome —— 對 transcript 而言什麼都沒發生(server 那邊
    // 可能已經做了事,但我們接不回來)。當傳輸層失敗處理,不亂接一段內容。
    if (!outcome) throw new TransportFailure("unknown");
    return outcome;
  }

  /**
   * 送出 transcript,把回應接上去;server 說還沒做完(paused)就接著送。永不 throw。
   * `resume`:這是面板自己接下去的,不是人叫的 —— 上限不重新算。
   */
  async function runChat(next: TranscriptState, resume: boolean): Promise<void> {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    stopRef.current = false;

    // 跑的期間這一份就是真相:其他會改 state 的操作(送出、決定、換工作方式)都鎖著。
    let current = next;
    const commit = (state: TranscriptState): void => {
      current = state;
      setState(state);
    };

    commit(next);
    setBusy(true);
    setStopping(false);
    setTransport(null);
    try {
      for (let again = resume; ; again = true) {
        setStreaming(emptyStreaming());
        const outcome = await requestChat(current, again, controller.signal, (runId) => {
          // 一開始就記下來:停止鈕要用,斷線之後也才接得回同一次執行。
          if (runId !== current.runId) commit({ ...current, runId });
        });
        commit(applyChatOutcome(current, outcome));
        if (outcome.status !== "paused") return;
      }
    } catch (e) {
      if (controller.signal.aborted) {
        // 自己中止的不是錯誤。人按了停止就說一聲;離開頁面或被下一次取代就安靜結束。
        if (stopRef.current && abortRef.current === controller) commit(applyStopped(current));
      } else {
        setTransport(e instanceof TransportFailure ? e.code : "network");
      }
    } finally {
      // 只有「還是當前這一次」才收尾。被後來的一次取代時,busy/streaming 屬於
      // 那一次,清掉會讓新的請求看起來已經結束。
      if (abortRef.current === controller) {
        abortRef.current = null;
        setStreaming(null);
        setBusy(false);
      }
    }
  }

  function onSend(text: string): void {
    if (working || !canSend(state)) return;
    void runChat(appendUserMessage(state, text), false);
  }

  /** 接著做沒做完的。最後一則已經是使用者那一側的(工具結果、沒送成的話)就原樣再送。 */
  function onContinue(): void {
    if (working || !canContinue(state)) return;
    const waiting = state.messages.at(-1)?.role === "user";
    void runChat(waiting ? state : appendUserMessage(state, t("agent.continue")), false);
  }

  /** 第一下:請 server 做完這一步就停。第二下(或還沒有執行可以停):直接斷線。 */
  function onStop(): void {
    const { runId } = stateRef.current;
    const first = !stopRef.current;
    stopRef.current = true;
    if (first && runId) {
      setStopping(true);
      void requestStop(runId).then((ok) => {
        if (!ok) abortRef.current?.abort();
      });
      return;
    }
    // 正在執行變更時沒有東西可以斷:做到一半的那一項停不下來,其餘的 server 不會再開始。
    abortRef.current?.abort();
  }

  /** 核可卡的唯一出口:把決定送去 /execute,做完之後把結果接回對話。 */
  async function onDecide(decision: AgentChangeDecision): Promise<void> {
    const pending = state.pendingChanges;
    if (!pending || working) return;
    setExecuting(true);
    setStopping(false);
    setTransport(null);
    stopRef.current = false;
    let resolved: ChangesDecision | null = null;
    try {
      resolved = await executeChanges(pending.set.id, decision, (results) =>
        setState((prev) => applyChangesProgress(prev, results)),
      );
    } catch (e) {
      // 結果不明:卡片留著,再按一次就好。每一項只會執行一次,重送是安全的。
      setTransport(e instanceof TransportFailure ? e.code : "network");
    }
    setExecuting(false);
    if (!resolved) return;
    const next = applyChangesResolution(state, resolved);
    if (stopRef.current) setState(applyStopped(next));
    else if (pending.stopped) setState(next);
    else await runChat(next, true);
  }

  function onSelectionRemove(): void {
    if (page) storeSelection(page.path, "");
    setSelection(null);
  }

  function onModeChange(mode: AgentMode): void {
    if (!working) setState((prev) => ({ ...prev, mode }));
  }

  /**
   * 反問卡的兩個出口(spec §4.6)。沒有 /execute 這一步 —— 答案本身就是結果 ——
   * 所以直接補 tool_result 然後續跑 /chat:模型還沒看過這個答案,少了這一步
   * admin 會看到自己按了一個選項然後沒有下文。**關閉走同一條路**,只是內容不同。
   */
  function onAskResolve(decision: AskDecision): void {
    if (!state.pendingAsk || working) return;
    // 人回答了 = 人叫的:步數重新算。
    void runChat(applyAskResolution(state, decision), false);
  }

  function onAskAnswer(answer: AskAnswer): void {
    onAskResolve({ kind: "answered", answer });
  }

  /**
   * 沙盒卡的**唯一**出口(spec §4.7):跑完、丟例外、逾時、被按掉,四條路都走這裡,
   * 而這裡保證同一張卡只補一則 tool_result。
   *
   * 先佔位再做事的順序是重點,理由見 codeSettledRef —— 佔位必須是同步的,因為與它
   * 競爭的是一次滑鼠點擊,而 React 的 state 那時候還沒更新。
   */
  function settleCode(decision: CodeDecision): void {
    const pending = stateRef.current.pendingCode;
    if (!pending || codeSettledRef.current === pending.toolUseId) return;
    codeSettledRef.current = pending.toolUseId;
    // 跑完那條路上 worker 早就自己收掉了;被按掉那條路上這一行才是真的在殺它。
    codeAbortRef.current?.abort();
    codeAbortRef.current = null;
    void runChat(applyCodeResolution(stateRef.current, decision), true);
  }

  /**
   * 沙盒卡:自己跑起來(spec §4.7)。
   *
   * 這是三張卡裡唯一不等人按的一張,所以它需要一個 effect 而不是一個事件處理器。
   * 三道守門缺一不可:
   *   · `codeStartedRef` —— 這個 effect 的 deps 有 state,而 state 每次都會換物件;
   *     少了它,同一張卡會在每一次 render 之後再跑一次;
   *   · `busy || executing` —— 上一輪 /chat 還在跑時不要插隊;
   *   · `signal.aborted` —— admin 已經按掉了,那條路自己補了結果。
   *
   * **從 localStorage 還原出來的待執行卡也走這裡**,而且那是對的:重跑一段沒有副
   * 作用的計算與跑第一次是同一件事(persist.ts 的 isRestorableState 有完整說明)。
   */
  useEffect(() => {
    const pendingCode = state.pendingCode;
    if (!pendingCode || busy || executing) return;
    if (codeStartedRef.current === pendingCode.toolUseId) return;
    codeStartedRef.current = pendingCode.toolUseId;

    const controller = new AbortController();
    codeAbortRef.current = controller;
    void (async () => {
      // 惰性載入(見檔頭):QuickJS 那一整包在這一行之前不會被抓下來。
      const { runCodeInSandbox } = await import("./code-sandbox");
      const run = await runCodeInSandbox(pendingCode.code.code, controller.signal);
      if (controller.signal.aborted) return;
      // 成功、丟例外、逾時三條路在這裡是同一條 —— 差別全在 run.ok / run.error。
      settleCode({ kind: "ran", run });
    })();
    // deps 刻意不含 runChat / settleCode:它們是每次 render 重新建立的函式,而這裡
    // 只在上面那個 async 裡呼叫一次。放進去只會讓 effect 每次 render 都重跑,然後
    // 全部撞在 codeStartedRef 上 —— 靠守門擋住的空轉,不如一開始就不要發生。
    // 而「呼叫到的是哪一版」在這裡沒有意義:settleCode 自己讀 stateRef.current。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, busy, executing]);

  /** 「不要執行」:殺掉 worker,補一則「admin 沒有執行」的 tool_result,續跑。 */
  function onCodeDecline(): void {
    settleCode({ kind: "declined" });
  }

  // 三種卡都鎖住 composer(一次只處理一張)。文案分開:被鎖住的人要知道自己該
  // 做的是「決定變更」、「回答問題」,還是「等它算完」。
  const lockedNote = state.pendingChanges
    ? t("agent.lockedByProposal")
    : state.pendingAsk
      ? t("agent.lockedByAsk")
      : state.pendingCode
        ? t("agent.lockedByCode")
        : null;
  const plan = streaming?.plan ?? state.plan;

  return (
    // 高度的推導見 AgentPanelLoader(那裡同時要給載入中的佔位用同一個數字)。
    <div className="flex h-[calc(100dvh-9.75rem)] min-h-[26rem] flex-col gap-3">
      {/* 對話區不包卡:訊息直接坐在紙上,浮起來的是使用者的話與確認卡。
          role="log" + aria-live:新回覆對讀螢幕的人也要被念出來,而不是只有捲動。 */}
      <div
        ref={logRef}
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        aria-busy={busy || executing}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-5 pb-4">
          {!hasContent && <EmptyState suggestions={shownSuggestions(suggestions, page, selection, t)} onPick={onSend} />}

          {joinToolCalls(state.entries).map((entry) => {
            switch (entry.kind) {
              case "user":
                return (
                  <MessageBubble key={entry.id} variant="user">
                    {entry.text}
                  </MessageBubble>
                );
              case "assistant":
                return (
                  <MessageBubble
                    key={entry.id}
                    variant="assistant"
                    label={t("agent.assistant")}
                  >
                    {entry.text}
                  </MessageBubble>
                );
              case "toolCalls":
                // 卡片是答案,摺疊區是內幕:先畫這一輪所有帶 display 的結果卡,
                // 再接既有的「用了 N 個工具」摺疊列。順序不是排版偏好 —— 讀者要的
                // 是數字,佐證放在數字下面才不會擋路(spec §5.1)。
                // 草稿模式下它自己存的東西要看得見,不能只藏在摺疊區裡。
                return (
                  <div key={entry.id} className="flex flex-col gap-2.5">
                    <DraftsDone calls={entry.calls} userId={userId} />
                    <DisplayCards
                      displays={entry.calls.flatMap((call) =>
                        call.display ? [call.display] : [],
                      )}
                    />
                    {/* 更新任務清單不是「用了工具」:它就在輸入框上方。 */}
                    <ToolCallsSection
                      calls={entry.calls.filter((call) => call.toolName !== "core.plan.update")}
                    />
                  </div>
                );
              case "changes":
                return (
                  <div key={entry.id} ref={entry.resolution === "pending" ? pendingCardRef : undefined}>
                    <ProposalCard
                      userId={userId}
                      set={entry.set}
                      resolution={entry.resolution}
                      results={entry.results}
                      running={executing && entry.resolution === "pending"}
                      onDecide={(decision) => void onDecide(decision)}
                    />
                  </div>
                );
              case "ask":
                return (
                  <AskCard
                    key={entry.id}
                    ask={entry.ask}
                    resolution={entry.resolution}
                    answer={entry.answer}
                    running={busy && entry.resolution === "pending"}
                    onAnswer={onAskAnswer}
                    onDismiss={() => onAskResolve({ kind: "dismissed" })}
                  />
                );
              case "code":
                return (
                  <CodeCard
                    key={entry.id}
                    code={entry.code}
                    resolution={entry.resolution}
                    output={entry.output}
                    onDecline={onCodeDecline}
                  />
                );
              case "notice":
                return <Notice key={entry.id} tone={entry.tone} detail={entry.detail} />;
            }
          })}

          {/* 進行中的一輪。**暫態** —— outcome 一到就整段換成上面的正式條目
              (見檔頭與 stream.ts)。 */}
          {streaming && streaming.text.trim().length > 0 && (
            <MessageBubble variant="assistant" label={t("agent.assistant")} streaming>
              {streaming.text}
            </MessageBubble>
          )}
          {streaming?.status && <StreamStatus status={streaming.status} step={streaming.step} />}

          {transport && <TransportNotice code={transport} />}
          {!working && canContinue(state) && (
            <button
              type="button"
              onClick={onContinue}
              className="inline-flex h-9 w-fit items-center rounded-[calc(8px*var(--admin-radius-scale,1))] bg-surface px-3.5 text-[13px] font-medium text-ink/75 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.07),0_1px_2px_-1px_rgba(20,18,22,0.06))] transition-[color,transform] duration-150 ease-out hover:text-ink active:scale-[0.96]"
            >
              {t("agent.continue")}
            </button>
          )}
          <div ref={bottomRef} />
        </div>
      </div>

      {/* composer 底下沒有東西了 —— 「開新對話」搬到了頁首那一行(見檔頭)。面板
          可視範圍本來就吃緊,一顆只有偶爾才按的按鈕不值得一整列。 */}
      <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-2">
        {plan.length > 0 && (working || plan.some((step) => step.status !== "done")) && (
          <PlanCard steps={plan} />
        )}
        <PageChips
          userId={userId}
          page={page}
          selection={selection}
          onRemovePage={onPageRemove}
          onRemoveSelection={onSelectionRemove}
        />
        <Composer
          tools={tools}
          disabled={lockedNote !== null || working}
          busy={busy}
          lockedNote={lockedNote}
          mode={state.mode}
          onModeChange={onModeChange}
          onSend={onSend}
          onStop={working ? onStop : null}
          stopping={stopping}
        />
      </div>
    </div>
  );
}

class TransportFailure extends Error {
  constructor(readonly code: TransportError) {
    super(code);
  }
}

function transportCode(status: number): TransportError {
  if (status === 429) return "rate_limited";
  return status === 401 || status === 403 ? "forbidden" : "unknown";
}

/** 請 server 停下這次執行。連不上、或它不認得這次執行 → false。 */
async function requestStop(runId: string): Promise<boolean> {
  try {
    const res = await fetch("/api/admin/agent/stop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 連不上時再試幾次、等別的請求做完時多久問一次。 */
const EXECUTE_TRIES = 3;
const EXECUTE_WAIT_MS = 1_000;

/**
 * 執行一組變更直到做完。同一份決定可以放心重送(server 只認第一次的決定、每一項只做一次),
 * 所以沒做完就再叫、斷線就重試。真的不行才丟 TransportFailure,卡片留在原地。
 */
async function executeChanges(
  changeSetId: string,
  decision: AgentChangeDecision,
  onProgress: (results: AgentChangeResult[]) => void,
): Promise<ChangesDecision> {
  const wait = () => new Promise((resolve) => setTimeout(resolve, EXECUTE_WAIT_MS));
  let failures = 0;
  for (;;) {
    const res = await fetch("/api/admin/agent/execute", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ changeSetId, ...decision }),
    }).catch(() => null);
    if (res?.status === 404) return { kind: "expired" };
    if (!res || res.status >= 500) {
      failures += 1;
      if (failures >= EXECUTE_TRIES) throw new TransportFailure(res ? "unknown" : "network");
      await wait();
      continue;
    }
    if (!res.ok) throw new TransportFailure(transportCode(res.status));
    const body = (await res.json()) as { done: boolean; items: AgentChangeResult[]; content?: string };
    if (body.done) return { kind: "decided", items: body.items, content: body.content ?? "" };
    onProgress(body.items);
    // 另一個分頁(或剛才斷掉的那一次)正在做其中一項:等一下再問。
    if (body.items.some((item) => item.state === "running")) await wait();
  }
}

/**
 * 讀一次 /chat 的回應,回傳 outcome(讀不到 outcome 時回 null)。
 *
 * 兩種形狀:
 *   · `text/event-stream` → 逐 frame 讀,過程事件交給 onEvent,`event: outcome`
 *     是最後一個。frame 邊界不保證對齊 chunk,所以 buffer 由 splitSseFrames 切
 *     (那支函式有測試釘住切點)。
 *   · 其他 → 讀一次 JSON。舊版 server、或中間有代理把串流整包緩衝掉時的自然降級。
 *
 * 刻意不用 EventSource:它只會 GET,而這個端點是帶 body 的 POST。
 */
async function readChatResponse(
  res: Response,
  onEvent: (event: AgentLoopEvent) => void,
): Promise<AgentChatOutcome | null> {
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream") || !res.body) {
    return (await res.json()) as AgentChatOutcome;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let outcome: AgentChatOutcome | null = null;

  const take = (chunk: string): void => {
    buffer += chunk;
    const { frames, rest } = splitSseFrames(buffer);
    buffer = rest;
    for (const frame of frames) {
      // 壞掉的一個 frame 不該中斷整條串流:跳過它,後面的照收。
      let data: unknown;
      try {
        data = JSON.parse(frame.data);
      } catch {
        continue;
      }
      if (frame.event === "outcome") {
        outcome = data as AgentChatOutcome;
        continue;
      }
      onEvent(data as AgentLoopEvent);
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      take(decoder.decode(value, { stream: true }));
    }
    take(decoder.decode());
  } finally {
    reader.releaseLock();
  }
  return outcome;
}

/**
 * 串流中的狀態行。
 *
 * 動效紅線(docs/admin-design-language.md)禁的是**閒置時還在動的裝飾** ——
 * pulsing 狀態點、呼吸光暈、閃爍游標。這顆 orb 不是那個:它只在模型真的在跑的
 * 那幾秒存在,`streaming.status` 一變回 null 就整行消失,而且它動的內容有意義
 * (`working` 在想、`searching` 在用工具)。所以規則是三條,不是「可以動」:
 *   · 只在 status 非 null 時掛載 —— 它不是常駐的裝飾;
 *   · 永遠不用 `breathing` 那個 state,那正是紅線本人;
 *   · prefers-reduced-motion 時 `paused` —— 定格成一顆靜態點陣球,與 RingDot 同義。
 *
 * theme 釘死 light:後台是白紙黑字,auto 會去讀 ancestor 的 dark class 而這一頁
 * 沒有,多一條會在別人加深色模式時默默改變的路徑。
 */
function StreamStatus({
  status,
  step,
}: {
  status: NonNullable<StreamingState["status"]>;
  step: number;
}) {
  const t = useT();
  const reducedMotion = usePrefersReducedMotion();
  const label =
    status.kind === "tool"
      ? t("agent.stream.usingTool", { name: status.label ?? status.name })
      : step > 1
        ? t("agent.stream.thinkingStep", { step })
        : t("agent.stream.thinking");
  return (
    <p className="flex items-center gap-2 text-[12.5px] text-ink/40">
      <ThinkingOrb
        aria-hidden
        size={20}
        state={status.kind === "tool" ? "searching" : "working"}
        theme="light"
        paused={reducedMotion}
        className="shrink-0"
      />
      <span className="truncate">{label}</span>
    </p>
  );
}

/** 草稿模式下已經自己存好的那幾筆:一筆一行,打得開。 */
function DraftsDone({ calls, userId }: { calls: readonly AgentToolCallLog[]; userId: string }) {
  const t = useT();
  const drafts = calls.flatMap((call) => (call.changes ?? []).filter((change) => change.state === "done"));
  if (drafts.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1.5">
      {drafts.map((draft, index) => (
        <li key={index} className="flex flex-wrap items-start gap-x-2 gap-y-1 text-[12.5px] leading-relaxed text-ink/60">
          <Check className="mt-1 size-3.5 shrink-0 text-emerald-700" aria-label={t("agent.draftDone")} />
          <span className="min-w-0 break-words">
            {draft.summary}
            {draft.title && <span className="text-ink/85"> · {draft.title}</span>}
          </span>
          {draft.adminUrl && (
            <span className="mt-px shrink-0">
              <OpenLink href={draft.adminUrl} />
            </span>
          )}
          <UnsavedNote userId={userId} entry={draft.entry} text="agent.unsaved.saved" />
        </li>
      ))}
      {drafts.some((draft) => draft.undo) && (
        <li className="pl-6">
          <UndoLink />
        </li>
      )}
    </ul>
  );
}

const SUGGESTIONS_MAX = 4;

/** 選取的字 → 那一頁 → 整個網站。拿掉標籤,跟它有關的建議也一起拿掉。 */
function shownSuggestions(
  suggestions: AgentSuggestions,
  page: AgentPage | null,
  selection: string | null,
  t: ReturnType<typeof useT>,
): string[] {
  const all = [
    ...(selection ? [t("agent.suggest.selection.improve"), t("agent.suggest.selection.shorten")] : []),
    ...(page ? suggestions.page : []),
    ...suggestions.site,
  ];
  return [...new Set(all)].slice(0, SUGGESTIONS_MAX);
}

/** 空狀態:一個安靜的 ring-dot 標記、一句話,與幾件現在就能請它做的事。 */
function EmptyState({ suggestions, onPick }: { suggestions: readonly string[]; onPick: (text: string) => void }) {
  const t = useT();
  return (
    <div className="flex flex-col items-start gap-2 pt-6">
      <RingDot accent />
      <p className="text-[17px] font-semibold tracking-[-0.01em] text-ink/90">
        {t("agent.emptyTitle")}
      </p>
      <p className="max-w-[32rem] text-[13px] leading-relaxed text-ink/40">
        {t("agent.emptyBody")}
      </p>
      {suggestions.length > 0 && (
        <ul aria-label={t("agent.suggest.label")} className="mt-3 flex w-full max-w-[34rem] flex-col gap-1.5">
          {suggestions.map((text) => (
            <li key={text}>
              <button
                type="button"
                onClick={() => onPick(text)}
                className="group flex min-h-10 w-full items-center justify-between gap-3 rounded-[calc(10px*var(--admin-radius-scale,1))] bg-surface px-3.5 py-2 text-left text-[13.5px] leading-snug text-ink/75 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.07),0_1px_2px_-1px_rgba(20,18,22,0.06))] transition-[color,transform] duration-150 ease-out hover:text-ink active:scale-[0.99]"
              >
                {text}
                <ArrowUp aria-hidden className="size-3.5 shrink-0 text-ink/25 transition-colors duration-150 group-hover:text-ink/60" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 沒做完就停下來的說明:哪一種上限、人按的停止、或上游錯誤。原因決定文案,不是一句通用錯誤(spec §4.5)。 */
function Notice({ tone, detail }: { tone: "limit" | "stopped" | "error"; detail?: string }) {
  const t = useT();

  if (tone !== "error") {
    const reason = detail === "tokens" || detail === "repeat" || detail === "length" ? detail : "steps";
    return (
      <p className="rounded-[calc(10px*var(--admin-radius-scale,1))] bg-ink/[0.03] px-3 py-2 text-[12.5px] text-ink/50">
        {tone === "stopped" ? t("agent.stopped") : t(`agent.limit.${reason}`)}
      </p>
    );
  }

  const notConfigured = detail === "not_configured";
  const body =
    detail === "tool_use_not_supported"
      ? t("agent.error.toolUseNotSupported")
      : notConfigured
        ? t("agent.error.notConfigured")
        : detail === "timeout"
          ? t("agent.error.timeout")
          : detail === "output_truncated"
            ? t("agent.error.outputTruncated")
            : detail === "empty_response"
              ? t("agent.error.emptyResponse")
              : detail === "run_unavailable"
                ? t("agent.error.runUnavailable")
                : t("agent.error.generic", { detail: detail ?? "" });

  return (
    <div
      className={cn(
        "flex max-w-[36rem] flex-col gap-2 rounded-[calc(10px*var(--admin-radius-scale,1))] bg-red-50 px-3 py-2.5",
        "shadow-[0_0_0_1px_rgba(220,38,38,0.15)]",
      )}
    >
      <p className="flex items-start gap-2 text-[12.5px] leading-relaxed text-red-700">
        <AlertTriangle className="mt-px size-3.5 shrink-0" />
        {body}
      </p>
      {notConfigured && (
        <Link
          href={AI_SETTINGS_HREF}
          className="w-fit rounded-[calc(8px*var(--admin-radius-scale,1))] bg-surface px-2.5 py-1 text-[12px] font-medium text-ink/75 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.07))] transition-colors duration-150 hover:text-ink"
        >
          {t("agent.error.notConfiguredCta")}
        </Link>
      )}
    </div>
  );
}

/** 傳輸層失敗(HTTP 沒有成功接受這個請求)。不進 transcript —— 什麼都沒發生。 */
function TransportNotice({ code }: { code: TransportError }) {
  const t = useT();
  const body =
    code === "rate_limited"
      ? t("agent.error.rateLimited")
      : code === "network"
        ? t("agent.error.network")
        : t("agent.error.generic", { detail: code });
  return (
    <p className="flex max-w-[36rem] items-start gap-2 rounded-[calc(10px*var(--admin-radius-scale,1))] bg-red-50 px-3 py-2.5 text-[12.5px] leading-relaxed text-red-700 shadow-[0_0_0_1px_rgba(220,38,38,0.15)]">
      <AlertTriangle className="mt-px size-3.5 shrink-0" />
      {body}
    </p>
  );
}
