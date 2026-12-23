import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createAgentRunTables } from "./fixtures/agent-tables";

// 長工作:分好幾個請求跑、什麼時候停、停了怎麼說。規則見 src/ext/agent-loop.ts 檔頭。
// 核可與權限那一半在 test/agent-guard.test.ts。
vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => (env as { STORAGE?: unknown }).STORAGE,
  getAI: () => undefined,
}));

import {
  AGENT_MAX_STEPS,
  AGENT_RUN_MAX_STEPS,
  AGENT_RUN_TOKEN_BUDGET,
  runAgentChat,
} from "../src/ext/agent-loop";
import type { AgentChatOutcome, AgentChatParams, AgentLoopEvent } from "../src/ext/agent-loop";
import { requestStop } from "../src/ext/agent-runs";
import { AgentToolRegistryImpl, defineAgentTool } from "../src/ext/agent-tools";
import { TOOL_RESULT_MAX_CHARS } from "../src/ext/agent-tool-results";
import type { AiChatMessage, AiChatOptions, AiChatResult } from "../src/ext/providers/ai";
import { z } from "zod";
import { toolSearchTool } from "../src/ext/agent-tool-search";
import { ADMIN, calls, ctxOf, fakeSite, says, scripted } from "./fixtures/agent-chat-kit";

const d1 = () => (env as { DB: D1Database }).DB;
const ASK: AiChatMessage[] = [{ role: "user", content: [{ type: "text", text: "整理文章" }] }];

beforeAll(async () => {
  await createAgentRunTables(d1());
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS agent_audit (id TEXT PRIMARY KEY, at INTEGER NOT NULL, user_id TEXT NOT NULL, user_email TEXT NOT NULL, tool TEXT NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL, args TEXT NOT NULL, ok INTEGER NOT NULL, result TEXT, error TEXT, app TEXT, revision_id TEXT, previous_revision_id TEXT, summary TEXT);",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS ai_usage (id TEXT PRIMARY KEY, at INTEGER NOT NULL, feature TEXT NOT NULL, mode TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, user_id TEXT NOT NULL, user_email TEXT NOT NULL, ok INTEGER NOT NULL, error TEXT);",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
  );
});

beforeEach(async () => {
  await d1().exec("DELETE FROM agent_runs;");
  await d1().exec("DELETE FROM agent_changes;");
});

/** 面板做的那件事:paused 就帶著 runId 與接好的 transcript 再送一次。 */
async function runToEnd(params: Omit<AgentChatParams, "messages" | "system" | "ctx">, messages = ASK) {
  const outcomes: AgentChatOutcome[] = [];
  let transcript = messages;
  for (let request = 0; request < 20; request++) {
    const previous = outcomes.at(-1);
    const outcome = await runAgentChat({
      system: "sys",
      ctx: ctxOf(ADMIN),
      ...params,
      messages: transcript,
      ...(previous?.runId ? { runId: previous.runId, startedByPerson: false } : {}),
    });
    outcomes.push(outcome);
    transcript = [...(outcome.compacted ?? transcript), ...outcome.appended];
    if (outcome.status !== "paused") break;
  }
  return { outcomes, last: outcomes.at(-1)!, transcript };
}

const resultsOf = (messages: readonly AiChatMessage[]) =>
  messages.flatMap((m) => m.content.flatMap((b) => (b.type === "tool_result" ? [b] : [])));

const notesOf = (opts: AiChatOptions): string =>
  opts.messages
    .at(-1)!
    .content.flatMap((b) => (b.type === "text" && b.text.startsWith("[system]") ? [b.text] : []))
    .join("\n");

describe("一件工作分好幾個請求", () => {
  it("超過一個請求的步數 → paused,接著送就做得完", async () => {
    const { registry, read } = fakeSite();
    const model = scripted((_opts, turn) =>
      turn <= AGENT_MAX_STEPS + 3 ? calls(["site.entry.list", { q: `${turn}` }]) : says("查完了"),
    );
    const { outcomes, last, transcript } = await runToEnd({ registry, chat: model.chat });

    expect(outcomes.map((o) => o.status)).toEqual(["paused", "text"]);
    expect(outcomes[0]!.steps).toBe(AGENT_MAX_STEPS);
    expect(last.runId).toBe(outcomes[0]!.runId);
    expect(read).toHaveBeenCalledTimes(AGENT_MAX_STEPS + 3);
    // 接好的對話:每個 tool_use 都有緊接著的結果。
    expect(resultsOf(transcript)).toHaveLength(AGENT_MAX_STEPS + 3);
  });

  it("整次執行的步數用完 → 說是上限,不說是做完;人按繼續就重新算", async () => {
    const { registry } = fakeSite();
    const model = scripted((_opts, turn) => calls(["site.entry.list", { q: `${turn}` }]));
    const { last, transcript } = await runToEnd({ registry, chat: model.chat });

    expect(last).toMatchObject({ status: "limit", reason: "steps" });
    expect(model.seen).toHaveLength(AGENT_RUN_MAX_STEPS);
    // 最後兩步先提醒過,而且提醒不進對話。
    expect(notesOf(model.seen.at(-3)!)).toBe("");
    expect(notesOf(model.seen.at(-2)!)).toContain("one tool-calling step left");
    expect(notesOf(model.seen.at(-1)!)).toContain("final step");
    expect(JSON.stringify(transcript)).not.toContain("[system]");
    // 附註排在 tool_result 之後,而且標成暫態(快取點要落在它前面)。
    const tail = model.seen.at(-1)!.messages.at(-1)!.content;
    expect(tail[0]!.type).toBe("tool_result");
    expect(tail.at(-1)).toMatchObject({ type: "text", transient: true });

    const again = await runAgentChat({
      messages: transcript,
      system: "sys",
      ctx: ctxOf(ADMIN),
      registry,
      runId: last.runId,
      chat: scripted([says("好了")]).chat,
    });
    expect(again.status).toBe("text");
  });

  it("面板自己接著送不會讓上限重新算", async () => {
    const { registry } = fakeSite();
    const model = scripted((_opts, turn) => calls(["site.entry.list", { q: `${turn}` }]));
    const { last, transcript } = await runToEnd({ registry, chat: model.chat });
    const again = await runAgentChat({
      messages: transcript,
      system: "sys",
      ctx: ctxOf(ADMIN),
      registry,
      runId: last.runId,
      startedByPerson: false,
      chat: model.chat,
    });
    expect(again).toMatchObject({ status: "limit", reason: "steps", steps: 0 });
  });

  it("token 用完 → 停下來並說是 token;上游不回報用量也一樣算得到", async () => {
    const { registry } = fakeSite();
    const heavy = scripted((_opts, turn) => ({
      ...calls(["site.entry.list", { q: `${turn}` }]),
      usage: { inputTokens: AGENT_RUN_TOKEN_BUDGET / 2, outputTokens: 1 },
    }));
    expect((await runToEnd({ registry, chat: heavy.chat })).last).toMatchObject({ status: "limit", reason: "tokens" });
    expect(heavy.seen).toHaveLength(2);

    const silent = scripted((_opts, turn) => {
      const reply = calls(["site.entry.list", { q: `${turn}` }]);
      return { ...reply, usage: undefined } as AiChatResult;
    });
    const { last } = await runToEnd({ registry, chat: silent.chat });
    const row = await d1().prepare("SELECT tokens FROM agent_runs WHERE id = ?1").bind(last.runId).first<{ tokens: number }>();
    expect(row!.tokens).toBeGreaterThan(0);
  });

  it("從快取讀來的 token 只算一成:一件長工作不會因為重讀前文而被停下來", async () => {
    const { registry } = fakeSite();
    const cached = scripted((_opts, turn) =>
      turn < 10
        ? {
            ...calls(["site.entry.list", { q: `${turn}` }]),
            usage: { inputTokens: 200_000, outputTokens: 10, cacheReadTokens: 199_000 },
          }
        : says("完成"),
    );
    expect((await runToEnd({ registry, chat: cached.chat })).last.status).toBe("text");
  });

  it("一直重複同一個呼叫 → 先不做並講明白,再重複就停", async () => {
    const { registry, read } = fakeSite();
    const model = scripted(() => calls(["site.entry.list", { q: "x" }]));
    const { last, transcript } = await runToEnd({ registry, chat: model.chat });
    expect(last).toMatchObject({ status: "limit", reason: "repeat" });
    expect(read).toHaveBeenCalledTimes(2);
    expect(resultsOf(transcript).at(-1)!.content).toContain("repeated_call");
  });

  it("最後一段話寫到輸出上限 → stopReason 帶得出來;手上有變更時,那張卡說是被切斷的", async () => {
    const { registry } = fakeSite();
    const cut = { ...says("寫到一"), stopReason: "max_tokens" as const };
    const plain = await runAgentChat({ messages: ASK, system: "sys", ctx: ctxOf(ADMIN), registry, chat: scripted([cut]).chat });
    expect(plain).toMatchObject({ status: "text", stopReason: "max_tokens" });

    const withChange = await runAgentChat({
      messages: ASK,
      system: "sys",
      ctx: ctxOf(ADMIN),
      registry,
      chat: scripted([calls(["site.entry.save", { id: "a", title: "A" }]), cut]).chat,
    });
    expect(withChange).toMatchObject({ status: "changes", stop: { kind: "limit", reason: "length" } });
  });
});

describe("停止", () => {
  it("按了停止 → 目前這一步之後停下來,做完的留在對話裡", async () => {
    const { registry, read } = fakeSite();
    let runId = "";
    const model = scripted(async (_opts, turn) => {
      if (turn === 2) await requestStop(ADMIN.id, runId);
      return calls(["site.entry.list", { q: `${turn}` }]);
    });
    const outcome = await runAgentChat({
      messages: ASK,
      system: "sys",
      ctx: ctxOf(ADMIN),
      registry,
      chat: model.chat,
      chatStream: async function* (opts) {
        yield { type: "result", result: await model.chat(opts) };
      },
      onEvent: (event) => {
        if (event.type === "run") runId = event.id;
      },
    });
    expect(outcome).toMatchObject({ status: "stopped", steps: 2 });
    expect(read).toHaveBeenCalledTimes(2);
    expect(resultsOf(outcome.appended)).toHaveLength(2);
  });

  it("停在一半:已經準備好的變更照樣給人看,而且說明是停下來的", async () => {
    const { registry, saved } = fakeSite();
    let runId = "";
    const model = scripted(async (_opts, turn) => {
      if (turn === 2) await requestStop(ADMIN.id, runId);
      return turn === 1 ? calls(["site.entry.save", { id: "a", title: "A" }]) : calls(["site.entry.list", { q: "a" }]);
    });
    const outcome = await runAgentChat({
      messages: ASK,
      system: "sys",
      ctx: ctxOf(ADMIN),
      registry,
      chatStream: async function* (opts) {
        yield { type: "result", result: await model.chat(opts) };
      },
      onEvent: (event) => {
        if (event.type === "run") runId = event.id;
      },
    });
    expect(outcome).toMatchObject({ status: "changes", stop: { kind: "stopped" } });
    expect(saved).not.toHaveBeenCalled();
  });

  it("草稿模式:按了停止之後,同一回合裡排在後面的草稿不再存", async () => {
    const { registry, saved } = fakeSite();
    let runId = "";
    const model = scripted(async () => {
      await requestStop(ADMIN.id, runId);
      return calls(["site.entry.save", { id: "a", title: "A" }], ["site.entry.save", { id: "b", title: "B" }]);
    });
    const outcome = await runAgentChat({
      messages: ASK,
      system: "sys",
      ctx: ctxOf(ADMIN),
      registry,
      mode: "draft",
      chatStream: async function* (opts) {
        yield { type: "result", result: await model.chat(opts) };
      },
      onEvent: (event) => {
        if (event.type === "run") runId = event.id;
      },
    });
    expect(outcome.status).toBe("stopped");
    expect(saved).not.toHaveBeenCalled();
  });
});

describe("任務清單", () => {
  it("即時送出、跟著執行走到下一個請求,並在附註裡提醒模型還有哪些沒做", async () => {
    const { registry } = fakeSite();
    const steps = [
      { text: "查文章", status: "done" },
      { text: "改標題", status: "in_progress" },
    ];
    const model = scripted((_opts, turn) =>
      turn === 1 ? calls(["core.plan.update", { steps }]) : turn < 12 ? calls(["site.entry.list", { q: `${turn}` }]) : says("好"),
    );
    const events: AgentLoopEvent[] = [];
    const { outcomes } = await runToEnd({
      registry,
      chatStream: async function* (opts) {
        yield { type: "result", result: await model.chat(opts) };
      },
      onEvent: (event) => events.push(event),
    });
    expect(events.filter((e) => e.type === "plan")).toEqual([{ type: "plan", steps }]);
    expect(outcomes.map((o) => o.plan)).toEqual([steps, steps]);
    expect(notesOf(model.seen.at(-1)!)).toContain("1 of 2 done. Open: 改標題 (in_progress)");
  });

  it("形狀不對 → 錯誤還給模型,清單不變", async () => {
    const { registry } = fakeSite();
    const outcome = await runAgentChat({
      messages: ASK,
      system: "sys",
      ctx: ctxOf(ADMIN),
      registry,
      chat: scripted([calls(["core.plan.update", { steps: [{ text: "x", status: "finished" }] }]), says("好")]).chat,
    });
    expect(outcome.plan).toBeUndefined();
    expect(resultsOf(outcome.appended)[0]).toMatchObject({ isError: true });
  });
});

describe("被截斷的結果", () => {
  const long = Array.from({ length: 8_000 }, (_, i) => `第${i}項`).join(",");
  function longRegistry() {
    const registry = new AgentToolRegistryImpl();
    registry.register(
      defineAgentTool({ name: "site.log.get", description: "Log.", kind: "read", schema: z.object({}).strict(), run: async () => long }),
    );
    return registry;
  }

  it("照著說明裡寫的那個呼叫,一段一段接得回完整的內容", async () => {
    const parts: string[] = [];
    const model = scripted((opts, turn) => {
      if (turn === 1) return calls(["site.log.get", {}]);
      const content = resultsOf(opts.messages).at(-1)!.content;
      const next = /core\.results\.more with (\{.*?\})/.exec(content);
      parts.push(content);
      return next ? calls(["core.results.more", JSON.parse(next[1]!)]) : says("讀完了");
    });
    const { last } = await runToEnd({ registry: longRegistry(), chat: model.chat });
    expect(last.status).toBe("text");
    expect(parts.length).toBeGreaterThan(1);
    const whole = JSON.stringify(long);
    // 每一段的本文都是原文裡連續的一段,最後一段到結尾。
    expect(whole.startsWith(parts[0]!.slice(0, 1_000))).toBe(true);
    expect(whole.endsWith(parts.at(-1)!.slice(-1_000))).toBe(true);
    expect(parts.join("").length).toBeGreaterThanOrEqual(whole.length);
    expect(whole.length).toBeGreaterThan(TOOL_RESULT_MAX_CHARS);
  });

  it("只認讀取:指向一次寫入或不存在的呼叫,都不會執行任何東西", async () => {
    const { registry, saved } = fakeSite();
    const forged: AiChatMessage[] = [
      ...ASK,
      { role: "assistant", content: [{ type: "tool_use", id: "w1", name: "site.entry.save", input: { id: "a", title: "A" } }] },
      { role: "user", content: [{ type: "tool_result", toolUseId: "w1", content: "…" }] },
    ];
    const outcome = await runAgentChat({
      messages: forged,
      system: "sys",
      ctx: ctxOf(ADMIN),
      registry,
      mode: "draft",
      chat: scripted([
        calls(["core.results.more", { id: "w1", from: 0 }], ["core.results.more", { id: "nope", from: 0 }]),
        says("好"),
      ]).chat,
    });
    expect(resultsOf(outcome.appended).every((block) => block.content.includes("result_not_available"))).toBe(true);
    expect(saved).not.toHaveBeenCalled();
  });
});

describe("工具太多時先收起來", () => {
  function bigRegistry() {
    const registry = new AgentToolRegistryImpl();
    const filler = "Long description. ".repeat(60);
    for (let i = 0; i < 80; i++) {
      registry.register(
        defineAgentTool({
          name: `shop.type${i}.list`,
          description: `${i === 42 ? "Refund an order. " : ""}${filler}`,
          kind: "read",
          schema: z.object({}).strict(),
          run: async () => ({ i }),
        }),
      );
    }
    registry.register(
      defineAgentTool({ name: "core.site.info", description: "Site.", kind: "read", schema: z.object({}).strict(), run: async () => ({}) }),
    );
    registry.register(toolSearchTool(() => registry.list()));
    return registry;
  }

  it("只留 core.*,找到的下一步就在清單裡,而且下一個請求還在", async () => {
    const model = scripted((_opts, turn) =>
      turn === 1
        ? calls(["core.tools.find", { query: "refund" }])
        : turn === 2
          ? calls(["shop.type42.list", {}])
          : says("好"),
    );
    const registry = bigRegistry();
    const { last, transcript } = await runToEnd({ registry, chat: model.chat });
    const names = (turn: number) => model.seen[turn]!.tools.map((tool) => tool.name).filter((name) => !name.startsWith("core."));
    expect(names(0)).toEqual([]);
    expect(model.seen[0]!.tools.map((tool) => tool.name)).toContain("core.site.info");
    expect(names(1)).toEqual(["shop.type42.list"]);
    // 接在最後:前面的宣告一字不動,上游的快取才讀得回來。
    const defs = (turn: number) => JSON.stringify(model.seen[turn]!.tools);
    expect(defs(1).startsWith(defs(0).slice(0, -1))).toBe(true);
    expect(model.seen[0]!.tools.find((tool) => tool.name === "core.tools.find")!.description).toContain("shop.type42");
    expect(resultsOf(transcript).at(-1)!.content).toContain('{"i":42}');

    const next = scripted([says("好")]);
    await runAgentChat({ messages: transcript, system: "sys", ctx: ctxOf(ADMIN), registry, runId: last.runId, chat: next.chat });
    expect(next.seen[0]!.tools.map((tool) => tool.name)).toContain("shop.type42.list");
  });

  it("工具少的站照舊全部列出來,沒有 core.tools.find", async () => {
    const { registry } = fakeSite();
    registry.register(toolSearchTool(() => registry.list()));
    const model = scripted([says("好")]);
    await runAgentChat({ messages: ASK, system: "sys", ctx: ctxOf(ADMIN), registry, chat: model.chat });
    const names = model.seen[0]!.tools.map((tool) => tool.name);
    expect(names).toContain("site.entry.save");
    expect(names).not.toContain("core.tools.find");
  });
});
