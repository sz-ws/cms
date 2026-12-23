import type { AgentChatOutcome, AgentLoopEvent } from "@/ext/agent-loop";
import type { AgentPage } from "@/ext/agent-page-request";
import type { AgentChangeDecision, AgentChangeResult } from "@/ext/agent-runs";
import { splitSseFrames } from "./stream";
import type { ChangesDecision, TranscriptState } from "./transcript";

// 面板跟 server 講話的那三支:/chat、/stop、/execute。沒有 React;什麼時候打、結果接到哪裡在 useAgentChat。

/** 傳輸層(而非 loop 層)的失敗。loop 的失敗走 transcript 的 notice entry。 */
export type TransportError = "rate_limited" | "network" | "forbidden" | "unknown";

/** 這一句話是從哪裡問的:打開的那一頁,與人在那裡選取的字。 */
export interface ChatPlace {
  page: AgentPage | null;
  selection: string | null;
}

export class TransportFailure extends Error {
  constructor(readonly code: TransportError) {
    super(code);
  }
}

function transportCode(status: number): TransportError {
  if (status === 429) return "rate_limited";
  return status === 401 || status === 403 ? "forbidden" : "unknown";
}

/** 送一次 /chat。讀不到 outcome、或 HTTP 沒有接受,都以 TransportFailure 丟出去。 */
export async function postChat(
  state: TranscriptState,
  options: { resume: boolean; place: ChatPlace; signal: AbortSignal; onEvent: (event: AgentLoopEvent) => void },
): Promise<AgentChatOutcome> {
  const { page, selection } = options.place;
  const res = await fetch("/api/admin/agent/chat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // 這一個 header 就是「請串流」。server 沒帶它時的行為與 1.31.0 相同。
      accept: "text/event-stream",
    },
    body: JSON.stringify({
      messages: state.messages,
      mode: state.mode,
      ...(state.runId ? { runId: state.runId } : {}),
      resume: options.resume,
      ...(page || selection ? { page: { ...(page ? { path: page.path } : {}), ...(selection ? { selection } : {}) } } : {}),
    }),
    signal: options.signal,
  });
  if (!res.ok) throw new TransportFailure(transportCode(res.status));
  const outcome = await readChatResponse(res, options.onEvent);
  // 串流結束卻沒有 outcome —— 對 transcript 而言什麼都沒發生(server 那邊可能已經做了事,
  // 但我們接不回來)。當傳輸層失敗處理,不亂接一段內容。
  if (!outcome) throw new TransportFailure("unknown");
  return outcome;
}

/** 請 server 停下這次執行。連不上、或它不認得這次執行 → false。 */
export async function requestStop(runId: string): Promise<boolean> {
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
export async function executeChanges(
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
