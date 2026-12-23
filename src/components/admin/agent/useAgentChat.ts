"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n/I18nProvider";
import type { AgentMode } from "@/ext/agent-loop";
import type { AgentChangeDecision } from "@/ext/agent-runs";
import { executeChanges, postChat, requestStop, TransportFailure } from "./chat-client";
import type { ChatPlace, TransportError } from "./chat-client";
import { readStoredTranscript, writeStoredTranscript } from "./persist";
import { applyLoopEvent, emptyStreaming } from "./stream";
import type { StreamingState } from "./stream";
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
} from "./transcript";
import type { AskAnswer, AskDecision, ChangesDecision, CodeDecision, TranscriptState } from "./transcript";

// docs/spec-admin-agent.md §5:一段對話的進行 —— 什麼時候打 /chat、卡片決定之後接著做什麼、
// 怎麼停。畫面在 AgentPanel / Conversation;對話的規則在 transcript.ts;連線在 chat-client.ts。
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
// ── localStorage:重整不再把整段對話丟掉 ────────────────────────────────────
// 規則全住 ./persist.ts(純函式、有測試);這裡只有兩個接點:初始 state 從那裡讀、
// state 一變就寫回去。**讀回來的東西一定是合法的**(persist 的契約:不合法就回 null),
// 所以這裡不必、也不該再補一層「修一修」——修出來的 transcript 沒有人驗得動。
//
// 還原之後帶著 pendingChanges / pendingAsk 是**正常狀態**,卡片會跟著回來、照樣可以決定:
// 變更的內容存在 server,這裡送出去的只有那一組的編號與每一項的決定。放太久 server 已經
// 清掉的那一組會回 404,卡片標成過期,助理會知道什麼都沒執行。

export function useAgentChat(storageKey: string, place: ChatPlace) {
  const t = useT();
  // 還原:initializer 只在第一次 render 跑一次,所以不會每次 render 都去解一份 JSON。
  const [state, setState] = useState<TranscriptState>(
    () => readStoredTranscript(storageKey) ?? emptyTranscript(),
  );
  const [busy, setBusy] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [transport, setTransport] = useState<TransportError | null>(null);
  const [streaming, setStreaming] = useState<StreamingState | null>(null);
  const [stopping, setStopping] = useState(false);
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
  /** 送出的那一刻人在哪一頁(一件長工作會送好幾次,每次都讀最新的)。 */
  const placeRef = useRef(place);

  useEffect(() => {
    stateRef.current = state;
    placeRef.current = place;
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

  /** /chat 或 /execute 進行中。 */
  const working = busy || executing;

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
        const outcome = await postChat(current, {
          resume: again,
          place: placeRef.current,
          signal: controller.signal,
          onEvent: (event) => {
            // 一開始就記下來:停止鈕要用,斷線之後也才接得回同一次執行。
            if (event.type === "run" && event.id !== current.runId) commit({ ...current, runId: event.id });
            setStreaming((prev) => (prev ? applyLoopEvent(prev, event) : prev));
          },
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

  return {
    state,
    /** 進行中的那一輪;沒有在跑是 null。 */
    streaming,
    transport,
    busy,
    executing,
    working,
    stopping,
    onSend,
    onContinue,
    onStop,
    onDecide,
    onModeChange,
    onAskAnswer,
    onAskDismiss: () => onAskResolve({ kind: "dismissed" }),
    onCodeDecline,
  };
}

export type AgentChat = ReturnType<typeof useAgentChat>;
