import type { AgentLoopEvent, AgentPlanStep, AgentToolCallLog } from "@/ext/agent-loop";
import type { TranscriptEntry } from "./transcript";

// docs/spec-admin-agent.md §5(1.32.0 streaming):面板的串流層,抽成純函式。
//
// ── 為什麼又是一個沒有 React 的檔案 ─────────────────────────────────────────
// 與 transcript.ts 同一個理由,只是這裡的失敗模式更隱蔽:SSE 的 frame 邊界不保證
// 對齊網路 chunk。一段 `event: text_delta\ndata: {"t…` 很可能被切成兩次 read,而
// 「大部分時候剛好對齊」讓這個錯誤在開發機上永遠不出現,只在正式環境的長回覆裡
// 偶爾吃掉一個字。這種東西不能靠眼睛驗,要用測試釘。
//
// ── 分工的鐵律 ──────────────────────────────────────────────────────────────
// 這裡的 StreamingState 是**暫態顯示**,不是真相:transcript 一律由最後那個
// outcome 事件經 transcript.ts 的 applyChatOutcome 組裝。delta 拼出來的字與
// outcome 裡的正式內容有任何差異時,以 outcome 為準 —— 面板在收到 outcome 的當下
// 就把整段暫態內容丟掉,換成正式的條目。
//
// 這不是潔癖:outcome 還帶著要送回上游的那份 messages。拿事件當真相等於讓畫面上的對話
// 與送回上游的對話分岔。

// ---------------------------------------------------------------------------
// SSE frame 切割
// ---------------------------------------------------------------------------

export interface SseFrame {
  /** `event:` 行;SSE 規範的預設是 "message"(本端點一律具名,留著是為了不吞掉
   *  任何非預期的 frame)。 */
  event: string;
  /** `data:` 行(多行依規範以 "\n" 接回)。 */
  data: string;
}

/**
 * 從累積的 buffer 裡切出所有**完整**的 frame,並回傳還沒切完的殘段。
 *
 * 呼叫端把 rest 留著、接上下一個 chunk 再呼叫一次。純函式:同樣的 buffer 永遠
 * 得到同樣的切法,測試可以直接餵各種難看的切點。
 *
 * 沒有 data 行的 frame(SSE comment、心跳)回傳時被略過 —— 它們不是事件。
 */
export function splitSseFrames(buffer: string): {
  frames: SseFrame[];
  rest: string;
} {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const frames: SseFrame[] = [];
  let rest = normalized;
  for (;;) {
    const idx = rest.indexOf("\n\n");
    if (idx === -1) break;
    const raw = rest.slice(0, idx);
    rest = rest.slice(idx + 2);
    const frame = parseSseFrame(raw);
    if (frame) frames.push(frame);
  }
  return { frames, rest };
}

function parseSseFrame(raw: string): SseFrame | null {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

// ---------------------------------------------------------------------------
// 串流中的顯示狀態
// ---------------------------------------------------------------------------

/**
 * 目前這一刻的狀態行。**靜態文字**,沒有動畫 —— 這個後台的等待語彙是
 * RingDot + 一句話(docs/admin-design-language.md),而 pulsing / 呼吸 / 打字游標
 * 閃爍是明列的紅線。文字本身在長就是進度訊號,不需要再加一個會動的東西。
 */
export type StreamingStatus =
  | { kind: "thinking" }
  | { kind: "tool"; name: string; label?: string };

/** 這個請求裡已經發生的事,依先後:說的話、做完的工具。一步裡同一種的合成一段。 */
export type StreamingPart =
  | { kind: "text"; step: number; text: string }
  | { kind: "tools"; step: number; calls: AgentToolCallLog[] };

export interface StreamingState {
  parts: readonly StreamingPart[];
  /** 最近一次 step 事件的編號(1-based;0 = 還沒開始)。 */
  step: number;
  /** 這個請求裡更新過的任務清單;null = 還沒更新,顯示 transcript 記著的那一份。 */
  plan: AgentPlanStep[] | null;
  /** null = 正在吐字,狀態行讓位給文字本身。 */
  status: StreamingStatus | null;
}

/** 送出的那一刻就說「思考中」,不等第一個事件:網路慢的時候才看得出它收到了。 */
export function emptyStreaming(): StreamingState {
  return { parts: [], step: 0, plan: null, status: { kind: "thinking" } };
}

/** 接在最後一段後面;步數或種類不同就另起一段。 */
function addPart(parts: readonly StreamingPart[], part: StreamingPart): StreamingPart[] {
  const last = parts.at(-1);
  if (last?.step === part.step) {
    if (last.kind === "text" && part.kind === "text") {
      return [...parts.slice(0, -1), { ...last, text: last.text + part.text }];
    }
    if (last.kind === "tools" && part.kind === "tools") {
      return [...parts.slice(0, -1), { ...last, calls: [...last.calls, ...part.calls] }];
    }
  }
  return [...parts, part];
}

/** 套用一個 loop 事件。已經看到的東西不會消失:新的一步只會另起一段。 */
export function applyLoopEvent(
  state: StreamingState,
  event: AgentLoopEvent,
): StreamingState {
  switch (event.type) {
    case "run":
      // 顯示不受影響;面板自己記下 id(停止鈕要用)。
      return state;
    case "plan":
      return { ...state, plan: event.steps };
    case "step":
      return { ...state, step: event.step, status: { kind: "thinking" } };
    case "text_delta":
      return {
        ...state,
        parts: addPart(state.parts, { kind: "text", step: state.step, text: event.text }),
        status: null,
      };
    case "tool":
      return { ...state, status: { kind: "tool", name: event.name, ...(event.label ? { label: event.label } : {}) } };
    case "tool_done":
      // 下一步的 step 事件還沒到 —— 回到「思考中」而不是留在工具名上,否則畫面會停在一個
      // 已經結束的動作上。
      return {
        ...state,
        parts: addPart(state.parts, { kind: "tools", step: state.step, calls: [event.log] }),
        status: { kind: "thinking" },
      };
  }
}

/**
 * 進行中的這一輪 → 對話條目,畫法與正式的條目相同。
 *
 * id 接著 transcript 的序號往下編,切法也跟 transcript.ts 的 foldAppended 一樣(一步的話一條、
 * 一步的工具一條):outcome 到達、換成正式條目時是同一個 key,畫面不會重掛、打開的不會收起來。
 * 對不上的後果只是重掛一次。
 */
export function liveEntries(streaming: StreamingState, seq: number): TranscriptEntry[] {
  return streaming.parts
    .filter((part) => part.kind === "tools" || part.text.trim().length > 0)
    .map((part, index) => {
      const id = `e${seq + index}`;
      return part.kind === "tools"
        ? { kind: "toolCalls", id, calls: part.calls }
        : { kind: "assistant", id, text: part.text.trim() };
    });
}
