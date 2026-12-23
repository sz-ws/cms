import { describe, it, expect } from "vitest";

// docs/spec-admin-agent.md Phase D:面板 transcript 純函式的單元測試。
//
// 這一檔的鐵律在第一個 describe:**確認與取消兩條路都不留懸空 tool_use**。
// spec §4 把 transcript 交給前端持有,於是「一個 tool_use 必須有對應的 tool_result」
// 這條上游格式規則變成前端的責任;違反它的懲罰是延遲一拍的 —— 按下取消當下什麼事
// 都不會發生,直到使用者下一次送出訊息才被上游整份拒收。這種錯不能靠人工點測發現,
// 所以斷言直接對著 findDanglingToolUseIds。
//
// 本檔不進 React、不進 fetch:transcript.ts 只 import type(編譯期抹除),因此在
// workers pool 裡是一個純模組。

import {
  CLIENT_TOOL_RESULT_MAX_CHARS,
  appendUserMessage,
  applyAskResolution,
  applyChatOutcome,
  applyCodeResolution,
  applyChangesProgress,
  applyChangesResolution,
  applyStopped,
  canContinue,
  canSend,
  emptyTranscript,
  findDanglingToolUseIds,
  joinToolCalls,
} from "../src/components/admin/agent/transcript";
import type { TranscriptState } from "../src/components/admin/agent/transcript";
import type {
  AgentAsk,
  AgentChatOutcome,
  AgentCode,
  AgentCodeRun,
  AgentChangeSet,
  AgentStop,
} from "../src/ext/agent-loop";
import type { AgentChangeResult } from "../src/ext/agent-runs";
import type { AiChatMessage } from "../src/ext/providers/ai";

const CHANGES: AgentChangeSet = {
  id: "set-1",
  items: [
    {
      id: "c1",
      toolName: "content.gallery_item.update",
      args: { id: "abc", data: { title: "新標題" } },
      summary: 'Update one entry — {"id":"abc"}',
      risk: "live",
    },
    { id: "c2", toolName: "content.gallery_item.delete", args: { id: "def" }, summary: "Delete one entry", risk: "sensitive" },
  ],
};
const REVIEW_ID = "toolu_review_1";

/** status:"changes" 的 /chat 回應。appended 的最後一則 assistant 帶著沒有結果的
 *  tool_use —— 這正是懸空狀態的來源。 */
function changesOutcome(
  toolUseId = REVIEW_ID,
  extra: { stop?: AgentStop; set?: AgentChangeSet } = {},
): AgentChatOutcome {
  const text = "我準備好了，請看一下。";
  return {
    status: "changes",
    text,
    toolUseId,
    changeSet: extra.set ?? CHANGES,
    ...(extra.stop ? { stop: extra.stop } : {}),
    appended: [
      {
        role: "assistant",
        content: [
          { type: "text", text },
          { type: "tool_use", id: toolUseId, name: "core.changes.review", input: {} },
        ],
      },
    ],
    steps: 1,
    toolCalls: [],
    runId: "run-1",
    model: "test-model",
  };
}

/** 第一項做了、第二項沒做。內文由 server 組好,前端原樣接上。 */
const PARTLY: AgentChangeResult[] = [
  { id: "c1", toolName: "content.gallery_item.update", state: "done", adminUrl: "/admin/content/x/abc" },
  { id: "c2", toolName: "content.gallery_item.delete", state: "rejected" },
];
const NONE: AgentChangeResult[] = PARTLY.map((item) => ({ id: item.id, toolName: item.toolName, state: "rejected" }));
const CONTENT = '{"reviewed":true,"items":[…]}';

/** 走過一次 read 回合再回文字的 /chat 回應。 */
function readThenTextOutcome(): AgentChatOutcome {
  return {
    status: "text",
    text: "找到 3 筆。",
    appended: [
      {
        role: "assistant",
        content: [
          { type: "text", text: "我查一下。" },
          { type: "tool_use", id: "toolu_read_1", name: "core.content.search", input: { q: "貓" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", toolUseId: "toolu_read_1", content: '{"total":3}' },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "找到 3 筆。" }] },
    ],
    steps: 2,
    toolCalls: [{ toolName: "core.content.search", ok: true, truncated: false }],
  };
}

function withPendingChanges(): TranscriptState {
  return applyChatOutcome(appendUserMessage(emptyTranscript(), "把 abc 的標題改掉"), changesOutcome());
}

// ---------------------------------------------------------------------------
// 鐵律
// ---------------------------------------------------------------------------

describe("核可卡:每一條出口都不留懸空 tool_use", () => {
  it("卡片送達之後,transcript 是懸空的(這就是必須補結果的理由)", () => {
    const state = withPendingChanges();
    expect(findDanglingToolUseIds(state.messages)).toEqual([REVIEW_ID]);
    expect(canSend(state)).toBe(false);
    expect(canContinue(state)).toBe(false);
    expect(state.pendingChanges).toEqual({ set: CHANGES, toolUseId: REVIEW_ID, stopped: false });
    expect(state.runId).toBe("run-1");
  });

  it("做了一部分、全部不要、卡片過期 → 都補上 tool_result", () => {
    for (const decision of [
      { kind: "decided" as const, items: PARTLY, content: CONTENT },
      { kind: "decided" as const, items: NONE, content: CONTENT },
      { kind: "expired" as const },
    ]) {
      const state = applyChangesResolution(withPendingChanges(), decision);
      expect(findDanglingToolUseIds(state.messages)).toEqual([]);
      expect(canSend(state)).toBe(true);
      expect(state.pendingChanges).toBeNull();
    }
  });

  it("server 組好的內文原樣接上;至少做了一項才不帶 isError", () => {
    const last = (state: TranscriptState) => state.messages.at(-1)!.content[0];
    expect(last(applyChangesResolution(withPendingChanges(), { kind: "decided", items: PARTLY, content: CONTENT }))).toEqual({
      type: "tool_result",
      toolUseId: REVIEW_ID,
      content: CONTENT,
    });
    expect(last(applyChangesResolution(withPendingChanges(), { kind: "decided", items: NONE, content: CONTENT }))).toMatchObject({
      isError: true,
    });
    const expired = last(applyChangesResolution(withPendingChanges(), { kind: "expired" }));
    expect(expired).toMatchObject({ isError: true });
    expect(expired!.type === "tool_result" && expired!.content).toContain("nothing was executed");
  });

  it("沒有待處理的卡時,重複處置不會產生第二則 tool_result", () => {
    const once = applyChangesResolution(withPendingChanges(), { kind: "expired" });
    expect(applyChangesResolution(once, { kind: "decided", items: PARTLY, content: CONTENT })).toBe(once);
  });

  it("執行到一半的進度只更新卡片,不動 messages", () => {
    const before = withPendingChanges();
    const state = applyChangesProgress(before, PARTLY.slice(0, 1));
    expect(state.messages).toBe(before.messages);
    expect(state.entries.at(-1)).toMatchObject({ resolution: "pending", results: [{ id: "c1", state: "done" }] });
    expect(canSend(state)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// delta 累加與渲染條目
// ---------------------------------------------------------------------------

describe("appended 是 delta,前端負責接上去", () => {
  it("使用者訊息 + 回應依序累加,不取代", () => {
    const state = applyChatOutcome(
      appendUserMessage(emptyTranscript(), "有幾筆貓?"),
      readThenTextOutcome(),
    );
    expect(state.messages).toHaveLength(4); // user + assistant + tool_result + assistant
    expect(state.messages[0]).toEqual<AiChatMessage>({
      role: "user",
      content: [{ type: "text", text: "有幾筆貓?" }],
    });
  });

  it("空白訊息不進 transcript(上游拒收空 content)", () => {
    const state = appendUserMessage(emptyTranscript(), "   \n ");
    expect(state).toEqual(emptyTranscript());
  });

  it("兩輪對話串起來仍然是合法的(沒有懸空)", () => {
    const first = applyChatOutcome(
      appendUserMessage(emptyTranscript(), "有幾筆貓?"),
      readThenTextOutcome(),
    );
    const second = applyChatOutcome(
      appendUserMessage(first, "那狗呢?"),
      readThenTextOutcome(),
    );
    expect(findDanglingToolUseIds(second.messages)).toEqual([]);
    expect(canSend(second)).toBe(true);
  });
});

describe("渲染條目", () => {
  it("read 回合攤成 assistant 文字 + 工具呼叫區", () => {
    const state = applyChatOutcome(
      appendUserMessage(emptyTranscript(), "有幾筆貓?"),
      readThenTextOutcome(),
    );
    expect(state.entries.map((e) => e.kind)).toEqual([
      "user",
      "assistant",
      "toolCalls",
      "assistant",
    ]);
    const tools = state.entries.find((e) => e.kind === "toolCalls");
    expect(tools).toMatchObject({
      calls: [{ toolName: "core.content.search", ok: true, truncated: false }],
    });
  });

  it("toolCalls 依 tool_result 的則數對位,不是全部堆在最後", () => {
    const outcome: AgentChatOutcome = {
      status: "text",
      text: "好了。",
      appended: [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "a", name: "core.content.search", input: {} }],
        },
        { role: "user", content: [{ type: "tool_result", toolUseId: "a", content: "{}" }] },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "b", name: "core.content.get", input: {} },
            { type: "tool_use", id: "c", name: "core.extensions.list", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", toolUseId: "b", content: "{}" },
            { type: "tool_result", toolUseId: "c", content: "{}", isError: true },
          ],
        },
        { role: "assistant", content: [{ type: "text", text: "好了。" }] },
      ],
      steps: 3,
      toolCalls: [
        { toolName: "core.content.search", ok: true, truncated: false },
        { toolName: "core.content.get", ok: true, truncated: true },
        { toolName: "core.extensions.list", ok: false, error: "boom", truncated: false },
      ],
    };
    const state = applyChatOutcome(emptyTranscript(), outcome);
    const sections = state.entries.filter((e) => e.kind === "toolCalls");
    expect(sections).toHaveLength(2);
    expect(sections[0]).toMatchObject({ calls: [{ toolName: "core.content.search" }] });
    expect(sections[1]).toMatchObject({
      calls: [{ toolName: "core.content.get", truncated: true }, { toolName: "core.extensions.list", ok: false }],
    });
  });

  it("核可卡:模型自己的說法在上,卡片是獨立條目", () => {
    const state = withPendingChanges();
    expect(state.entries.map((e) => e.kind)).toEqual(["user", "assistant", "changes"]);
    expect(state.entries[1]).toMatchObject({ text: "我準備好了，請看一下。" });
    expect(state.entries[2]).toMatchObject({ resolution: "pending" });
  });

  it("處置後只改動對應 toolUseId 的那一張卡", () => {
    const first = applyChangesResolution(withPendingChanges(), { kind: "expired" });
    const second = applyChangesResolution(applyChatOutcome(first, changesOutcome("toolu_review_2")), {
      kind: "decided",
      items: PARTLY,
      content: CONTENT,
    });
    const cards = second.entries.filter((e) => e.kind === "changes");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ resolution: "expired" });
    expect(cards[1]).toMatchObject({ resolution: "decided", results: PARTLY });
  });

  it("沒做完就停下來的每一種情況,都有一行說明與「繼續」;做完了就沒有", () => {
    const base = { appended: [], steps: 8, toolCalls: [], text: "目前查到…", runId: "run-1" };
    const asked = appendUserMessage(emptyTranscript(), "查");
    const cases: [AgentChatOutcome, object][] = [
      [{ ...base, status: "limit", reason: "steps" }, { tone: "limit", detail: "steps" }],
      [{ ...base, status: "limit", reason: "tokens" }, { tone: "limit", detail: "tokens" }],
      [{ ...base, status: "limit", reason: "repeat" }, { tone: "limit", detail: "repeat" }],
      [{ ...base, status: "stopped" }, { tone: "stopped" }],
      [
        {
          ...base,
          status: "text",
          stopReason: "max_tokens",
          appended: [{ role: "assistant", content: [{ type: "text", text: "寫到一" }] }],
        },
        { tone: "limit", detail: "length" },
      ],
    ];
    for (const [outcome, notice] of cases) {
      const state = applyChatOutcome(asked, outcome);
      expect(state.entries.at(-1)).toMatchObject({ kind: "notice", ...notice });
      expect(canContinue(state)).toBe(true);
    }
    expect(applyStopped(asked).entries.at(-1)).toMatchObject({ kind: "notice", tone: "stopped" });

    const finished = applyChatOutcome(asked, readThenTextOutcome());
    expect(finished.entries.some((e) => e.kind === "notice")).toBe(false);
    expect(canContinue(finished)).toBe(false);
  });

  it("停在半路時送出的卡:說明排在卡片前面,處理完等人按繼續", () => {
    const state = applyChatOutcome(
      appendUserMessage(emptyTranscript(), "改"),
      changesOutcome(REVIEW_ID, { stop: { kind: "limit", reason: "steps" } }),
    );
    expect(state.entries.map((e) => e.kind)).toEqual(["user", "assistant", "notice", "changes"]);
    expect(state.pendingChanges?.stopped).toBe(true);
    const decided = applyChangesResolution(state, { kind: "decided", items: PARTLY, content: CONTENT });
    expect(canContinue(decided)).toBe(true);
  });

  it("一回合先查再停下來問:文字只出現一次,工具對得上", () => {
    const state = applyChatOutcome(emptyTranscript(), {
      status: "changes",
      text: "先查再改。",
      toolUseId: REVIEW_ID,
      changeSet: CHANGES,
      appended: [
        {
          role: "assistant",
          content: [
            { type: "text", text: "先查再改。" },
            { type: "tool_use", id: "a", name: "core.content.search", input: {} },
          ],
        },
        { role: "user", content: [{ type: "tool_result", toolUseId: "a", content: "{}" }] },
        { role: "assistant", content: [{ type: "tool_use", id: REVIEW_ID, name: "core.changes.review", input: {} }] },
      ],
      steps: 1,
      toolCalls: [{ toolName: "core.content.search", ok: true, truncated: false }],
    });
    expect(state.entries.map((e) => e.kind)).toEqual(["assistant", "toolCalls", "changes"]);
  });

  it("任務清單與執行 id 跟著 outcome 走;做完的清單在下一句話時收掉", () => {
    const step = (status: "pending" | "done") => ({ text: "改標題", status });
    const open = applyChatOutcome(emptyTranscript(), { ...readThenTextOutcome(), runId: "run-9", plan: [step("pending")] });
    expect(open).toMatchObject({ runId: "run-9", plan: [step("pending")] });
    expect(appendUserMessage(open, "接著").plan).toHaveLength(1);
    const done = applyChatOutcome(open, { ...readThenTextOutcome(), runId: "run-9", plan: [step("done")] });
    expect(appendUserMessage(done, "另一件事").plan).toEqual([]);
    // 執行沒能開始(沒有 runId)→ 維持原樣。
    const failed = applyChatOutcome(open, { status: "error", error: "run_unavailable", appended: [], steps: 0, toolCalls: [] });
    expect(failed).toMatchObject({ runId: "run-9", plan: [step("pending")] });
  });

  it("status:error → 錯誤碼原樣帶到條目上(面板據此給專屬提示)", () => {
    const state = applyChatOutcome(emptyTranscript(), {
      status: "error",
      error: "tool_use_not_supported",
      appended: [],
      steps: 1,
      toolCalls: [],
    });
    expect(state.entries[0]).toMatchObject({
      kind: "notice",
      tone: "error",
      detail: "tool_use_not_supported",
    });
  });

  it("錯誤發生前已跑完的步驟仍接進 transcript(不丟掉已付出的等待)", () => {
    const state = applyChatOutcome(emptyTranscript(), {
      status: "error",
      error: "timeout",
      appended: [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "a", name: "core.content.search", input: {} }],
        },
        { role: "user", content: [{ type: "tool_result", toolUseId: "a", content: "{}" }] },
      ],
      steps: 2,
      toolCalls: [{ toolName: "core.content.search", ok: true, truncated: false }],
    });
    expect(state.messages).toHaveLength(2);
    expect(findDanglingToolUseIds(state.messages)).toEqual([]);
  });
});

describe("純度", () => {
  it("entry id 由狀態序號決定,同輸入同輸出", () => {
    const a = applyChatOutcome(appendUserMessage(emptyTranscript(), "hi"), readThenTextOutcome());
    const b = applyChatOutcome(appendUserMessage(emptyTranscript(), "hi"), readThenTextOutcome());
    expect(a).toEqual(b);
    expect(new Set(a.entries.map((e) => e.id)).size).toBe(a.entries.length);
  });

  it("reducer 不修改輸入", () => {
    const before = withPendingChanges();
    const snapshot = structuredClone(before);
    applyChangesResolution(before, { kind: "expired" });
    expect(before).toEqual(snapshot);
  });
});

// ---------------------------------------------------------------------------
// 反問卡(spec §4.6)
// ---------------------------------------------------------------------------

// 同一條鐵律,另一張卡:**回答與關閉兩條路都補 tool_result**。差別只在內容 ——
// 拒答是合法資料(admin 就是不想回答),不是錯誤,所以那一則不帶 isError。

const ASK: AgentAsk = {
  question: "要改哪一篇?",
  options: [
    { value: "cat", label: "貓の日常" },
    { value: "dog", label: "狗の日常", hint: "上週那篇" },
  ],
};

const ASK_FORM: AgentAsk = {
  question: "新的標題與說明?",
  fields: [
    { key: "title", label: "標題", required: true },
    { key: "note", label: "說明", type: "textarea" },
  ],
};

function askOutcome(ask: AgentAsk = ASK, toolUseId = "toolu_ask_1"): AgentChatOutcome {
  return {
    status: "ask",
    text: "我不確定是哪一篇。",
    ask,
    toolUseId,
    appended: [
      {
        role: "assistant",
        content: [
          { type: "text", text: "我不確定是哪一篇。" },
          { type: "tool_use", id: toolUseId, name: "core.ui.ask", input: ask },
        ],
      },
    ],
    steps: 1,
    toolCalls: [],
    model: "test-model",
  };
}

function withPendingAsk(ask: AgentAsk = ASK): TranscriptState {
  return applyChatOutcome(
    appendUserMessage(emptyTranscript(), "幫我改一下標題"),
    askOutcome(ask),
  );
}

/** 最後一則訊息的第一個 block,已確認是 tool_result。 */
function lastResult(state: TranscriptState) {
  const block = state.messages[state.messages.length - 1].content[0];
  if (block.type !== "tool_result") throw new Error("unreachable");
  return block;
}

describe("反問卡:兩條路都不留懸空 tool_use", () => {
  it("卡片送達之後 transcript 是懸空的,composer 鎖住", () => {
    const state = withPendingAsk();
    expect(findDanglingToolUseIds(state.messages)).toEqual(["toolu_ask_1"]);
    expect(canSend(state)).toBe(false);
    expect(state.pendingAsk).toEqual({ ask: ASK, toolUseId: "toolu_ask_1" });
    expect(state.pendingChanges).toBeNull();
    expect(state.entries.map((e) => e.kind)).toEqual(["user", "assistant", "ask"]);
    expect(state.entries[2]).toMatchObject({ resolution: "pending", ask: ASK });
  });

  it("回答 → 補上 tool_result,不再懸空", () => {
    const state = applyAskResolution(withPendingAsk(), {
      kind: "answered",
      answer: { choice: "cat" },
    });
    expect(findDanglingToolUseIds(state.messages)).toEqual([]);
    expect(canSend(state)).toBe(true);
    expect(state.pendingAsk).toBeNull();
  });

  it("關閉 → 一樣補上 tool_result,不再懸空", () => {
    const state = applyAskResolution(withPendingAsk(), { kind: "dismissed" });
    expect(findDanglingToolUseIds(state.messages)).toEqual([]);
    expect(canSend(state)).toBe(true);
    expect(state.pendingAsk).toBeNull();
  });
});

describe("反問卡補回去的 tool_result 形狀", () => {
  it("選了一個選項:answered:true + choice,**不帶 isError**", () => {
    const block = lastResult(
      applyAskResolution(withPendingAsk(), {
        kind: "answered",
        answer: { choice: "cat" },
      }),
    );
    expect(block.toolUseId).toBe("toolu_ask_1");
    expect(block.isError).toBeUndefined();
    expect(JSON.parse(block.content)).toEqual({ answered: true, choice: "cat" });
  });

  it("自由輸入與表單:各自的欄位原樣回去", () => {
    const free = lastResult(
      applyAskResolution(withPendingAsk(), {
        kind: "answered",
        answer: { freeText: "都不是,是三月那篇" },
      }),
    );
    expect(JSON.parse(free.content)).toEqual({
      answered: true,
      freeText: "都不是,是三月那篇",
    });

    const form = lastResult(
      applyAskResolution(withPendingAsk(ASK_FORM), {
        kind: "answered",
        answer: { values: { title: "新標題", note: "" } },
      }),
    );
    expect(JSON.parse(form.content)).toEqual({
      answered: true,
      values: { title: "新標題", note: "" },
    });
  });

  it("關閉:answered:false + 原因,**仍然不是錯誤**(與提案取消相反)", () => {
    const block = lastResult(
      applyAskResolution(withPendingAsk(), { kind: "dismissed" }),
    );
    expect(block.isError).toBeUndefined();
    const parsed = JSON.parse(block.content) as { answered: boolean; reason: string };
    expect(parsed.answered).toBe(false);
    expect(parsed.reason).toMatch(/dismissed/i);
  });

  it("超長的自由輸入被截斷並標注", () => {
    const block = lastResult(
      applyAskResolution(withPendingAsk(), {
        kind: "answered",
        answer: { freeText: "字".repeat(CLIENT_TOOL_RESULT_MAX_CHARS * 2) },
      }),
    );
    expect(block.content.length).toBeLessThan(CLIENT_TOOL_RESULT_MAX_CHARS + 200);
    expect(block.content).toContain("truncated");
  });

  it("沒有待回答的卡時,重複處置不會產生第二則 tool_result", () => {
    const once = applyAskResolution(withPendingAsk(), { kind: "dismissed" });
    const twice = applyAskResolution(once, {
      kind: "answered",
      answer: { choice: "cat" },
    });
    expect(twice).toBe(once);
  });
});

describe("反問卡的渲染條目", () => {
  it("解決後只改動對應 toolUseId 的那一張卡,並記下選了什麼", () => {
    const first = applyAskResolution(withPendingAsk(), { kind: "dismissed" });
    const second = applyAskResolution(
      applyChatOutcome(first, askOutcome(ASK, "toolu_ask_2")),
      { kind: "answered", answer: { choice: "dog" } },
    );
    const cards = second.entries.filter((e) => e.kind === "ask");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ resolution: "dismissed" });
    expect(cards[0]).not.toHaveProperty("answer");
    expect(cards[1]).toMatchObject({
      resolution: "answered",
      answer: { choice: "dog" },
    });
  });

  it("回答之後可以再送下一則訊息,transcript 仍然合法", () => {
    const answered = applyAskResolution(withPendingAsk(), {
      kind: "answered",
      answer: { choice: "cat" },
    });
    const next = applyChatOutcome(
      appendUserMessage(answered, "那就改那一篇"),
      readThenTextOutcome(),
    );
    expect(findDanglingToolUseIds(next.messages)).toEqual([]);
    expect(canSend(next)).toBe(true);
  });

  it("純度:同輸入同輸出,而且不修改輸入", () => {
    const a = applyAskResolution(withPendingAsk(), {
      kind: "answered",
      answer: { choice: "cat" },
    });
    const b = applyAskResolution(withPendingAsk(), {
      kind: "answered",
      answer: { choice: "cat" },
    });
    expect(a).toEqual(b);

    const before = withPendingAsk();
    const snapshot = structuredClone(before);
    applyAskResolution(before, { kind: "dismissed" });
    expect(before).toEqual(snapshot);
  });
});

// ================================================================ JS 沙盒(§4.7)

// docs/spec-admin-agent.md §4.7:沙盒卡的出口比另外兩張卡多 —— 跑完、丟例外、逾時、
// 被 admin 按掉。**四條都必須補一則 tool_result**,而四條裡有三條是「沒有答案」,
// 所以特別容易在實作時只接上成功那一條。
//
// 這一組測試就是那條鐵律本身:每一條路走完之後,findDanglingToolUseIds 都必須是空的。

const CODE: AgentCode = {
  code: "const xs=[3,1,2].sort((a,b)=>a-b); xs[1]",
  reason: "算出中位數",
};

function codeOutcome(code: AgentCode = CODE, toolUseId = "toolu_code_1"): AgentChatOutcome {
  return {
    status: "code",
    text: "我算一下。",
    code,
    toolUseId,
    appended: [
      {
        role: "assistant",
        content: [
          { type: "text", text: "我算一下。" },
          { type: "tool_use", id: toolUseId, name: "core.code.run", input: code },
        ],
      },
    ],
    steps: 1,
    toolCalls: [],
    model: "test-model",
  };
}

function withPendingCode(code: AgentCode = CODE): TranscriptState {
  return applyChatOutcome(
    appendUserMessage(emptyTranscript(), "中位數是多少?"),
    codeOutcome(code),
  );
}

/** 沙盒的原始回報。 */
function sandboxRun(patch: Partial<AgentCodeRun> = {}): AgentCodeRun {
  return { ok: true, logs: [], ...patch };
}

describe("沙盒卡:四條路都不留懸空 tool_use", () => {
  it("卡片送達之後 transcript 是懸空的,composer 鎖住", () => {
    const state = withPendingCode();
    expect(findDanglingToolUseIds(state.messages)).toEqual(["toolu_code_1"]);
    expect(canSend(state)).toBe(false);
    expect(state.pendingCode).toEqual({ code: CODE, toolUseId: "toolu_code_1" });
    expect(state.pendingChanges).toBeNull();
    expect(state.pendingAsk).toBeNull();
    expect(state.entries.map((e) => e.kind)).toEqual(["user", "assistant", "code"]);
    expect(state.entries[2]).toMatchObject({ resolution: "pending", code: CODE });
  });

  it("① 跑完 → 補上 tool_result", () => {
    const state = applyCodeResolution(withPendingCode(), {
      kind: "ran",
      run: sandboxRun({ resultJson: "2" }),
    });
    expect(findDanglingToolUseIds(state.messages)).toEqual([]);
    expect(canSend(state)).toBe(true);
    expect(state.pendingCode).toBeNull();
  });

  it("② 丟例外 → 一樣補上", () => {
    const state = applyCodeResolution(withPendingCode(), {
      kind: "ran",
      run: sandboxRun({ ok: false, error: "TypeError: x is not a function" }),
    });
    expect(findDanglingToolUseIds(state.messages)).toEqual([]);
    expect(canSend(state)).toBe(true);
  });

  it("③ 逾時 → 一樣補上", () => {
    const state = applyCodeResolution(withPendingCode(), {
      kind: "ran",
      run: sandboxRun({ ok: false, error: "execution was stopped after 5000 ms." }),
    });
    expect(findDanglingToolUseIds(state.messages)).toEqual([]);
    expect(canSend(state)).toBe(true);
  });

  it("④ admin 按掉 → 一樣補上", () => {
    const state = applyCodeResolution(withPendingCode(), { kind: "declined" });
    expect(findDanglingToolUseIds(state.messages)).toEqual([]);
    expect(canSend(state)).toBe(true);
    expect(state.pendingCode).toBeNull();
  });
});

describe("沙盒卡補回去的 tool_result 形狀", () => {
  it("成功:ok:true + 還原後的真值,**不帶 isError**", () => {
    const block = lastResult(
      applyCodeResolution(withPendingCode(), {
        kind: "ran",
        run: sandboxRun({ resultJson: "2", logs: ["sorted"] }),
      }),
    );
    expect(block.toolUseId).toBe("toolu_code_1");
    expect(block.isError).toBeUndefined();
    expect(JSON.parse(block.content)).toEqual({
      ok: true,
      logs: ["sorted"],
      result: 2,
    });
  });

  it("失敗:ok:false + error,而且已經收集到的 logs 照樣回去", () => {
    const block = lastResult(
      applyCodeResolution(withPendingCode(), {
        kind: "ran",
        run: sandboxRun({ ok: false, error: "RangeError: boom", logs: ["step 1"] }),
      }),
    );
    const parsed = JSON.parse(block.content) as {
      ok: boolean;
      error: string;
      logs: string[];
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("RangeError");
    expect(parsed.logs).toEqual(["step 1"]);
  });

  it("被按掉:ok:false + declined,**仍然不是錯誤**(同反問卡的「跳過」)", () => {
    const block = lastResult(
      applyCodeResolution(withPendingCode(), { kind: "declined" }),
    );
    expect(block.isError).toBeUndefined();
    const parsed = JSON.parse(block.content) as {
      ok: boolean;
      declined: boolean;
      reason: string;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.declined).toBe(true);
    // 而且告訴模型別再送同一段程式碼進來。
    expect(parsed.reason).toMatch(/not run/i);
    expect(parsed.reason).toMatch(/Do not retry/i);
  });

  it("巨大的結果被兩道上限收住:先 §4.7 的結果上限,再 client 的整筆上限", () => {
    const huge = JSON.stringify(Array.from({ length: 20_000 }, (_, i) => i));
    const block = lastResult(
      applyCodeResolution(withPendingCode(), {
        kind: "ran",
        run: sandboxRun({ resultJson: huge }),
      }),
    );
    expect(block.content.length).toBeLessThan(CLIENT_TOOL_RESULT_MAX_CHARS + 200);
    // 標注留了下來 —— 模型看得到自己拿到的不是完整的值。
    expect(block.content).toContain("cut short");
  });

  it("沒有待執行的卡時,重複處置不會產生第二則 tool_result", () => {
    const once = applyCodeResolution(withPendingCode(), { kind: "declined" });
    const twice = applyCodeResolution(once, {
      kind: "ran",
      run: sandboxRun({ resultJson: "2" }),
    });
    expect(twice).toBe(once);
  });
});

describe("沙盒卡的渲染條目", () => {
  it("解決後只改動對應 toolUseId 的那一張卡,並記下沙盒回報了什麼", () => {
    const first = applyCodeResolution(withPendingCode(), { kind: "declined" });
    const second = applyCodeResolution(
      applyChatOutcome(first, codeOutcome(CODE, "toolu_code_2")),
      { kind: "ran", run: sandboxRun({ resultJson: "2" }) },
    );
    const cards = second.entries.filter((e) => e.kind === "code");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ resolution: "declined" });
    expect(cards[0]).not.toHaveProperty("output");
    expect(cards[1]).toMatchObject({
      resolution: "ran",
      output: { ok: true, result: 2 },
    });
  });

  it("跑完之後可以再送下一則訊息,transcript 仍然合法", () => {
    const ran = applyCodeResolution(withPendingCode(), {
      kind: "ran",
      run: sandboxRun({ resultJson: "2" }),
    });
    const next = applyChatOutcome(
      appendUserMessage(ran, "那平均呢?"),
      readThenTextOutcome(),
    );
    expect(findDanglingToolUseIds(next.messages)).toEqual([]);
    expect(canSend(next)).toBe(true);
  });

  it("純度:同輸入同輸出,而且不修改輸入", () => {
    const decision = { kind: "ran" as const, run: sandboxRun({ resultJson: "2" }) };
    expect(applyCodeResolution(withPendingCode(), decision)).toEqual(
      applyCodeResolution(withPendingCode(), decision),
    );

    const before = withPendingCode();
    const snapshot = structuredClone(before);
    applyCodeResolution(before, { kind: "declined" });
    expect(before).toEqual(snapshot);
  });
});

describe("1.71.0:伺服器整理過的 transcript", () => {
  it("換成整理後的那一份再接上這一輪;畫面上的紀錄照舊", () => {
    const before = applyChatOutcome(appendUserMessage(emptyTranscript(), "有幾筆貓?"), readThenTextOutcome());
    const asked = appendUserMessage(before, "再來呢?");
    const compacted: AiChatMessage[] = [{ role: "user", content: [{ type: "text", text: "[Summary]\n查過貓。" }, { type: "text", text: "再來呢?" }] }];
    const reply: AiChatMessage = { role: "assistant", content: [{ type: "text", text: "好。" }] };
    const after = applyChatOutcome(asked, { status: "text", text: "好。", appended: [reply], steps: 1, toolCalls: [], compacted });
    expect(after.messages).toEqual([...compacted, reply]);
    expect(after.entries.length).toBeGreaterThan(asked.entries.length);
    expect(after.entries.slice(0, asked.entries.length)).toEqual(asked.entries);
  });
});

describe("joinToolCalls", () => {
  it("相連的工具列併成一列,中間有話就分開;原本的資料不動", () => {
    const call = (toolName: string) => ({ toolName, ok: true, truncated: false });
    const entries: TranscriptState["entries"] = [
      { kind: "toolCalls", id: "e1", calls: [call("a")] },
      { kind: "toolCalls", id: "e2", calls: [call("b")] },
      { kind: "assistant", id: "e3", text: "找到了" },
      { kind: "toolCalls", id: "e4", calls: [call("c")] },
    ];
    expect(joinToolCalls(entries)).toEqual([
      { kind: "toolCalls", id: "e1", calls: [call("a"), call("b")] },
      entries[2],
      entries[3],
    ]);
    expect(entries).toHaveLength(4);
  });
});
