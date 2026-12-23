import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// ai:generate v1.2 tool calling(docs/spec-admin-agent.md §3)的單元測試:
// settings / fetch / Workers AI binding 皆替身,與 test/ai-provider.test.ts 同一套
// mocking 手法 —— 只靜態 import provider 葉模組 + mock 掉它直接呼叫的兩個葉模組
// (@/lib/settings、@/lib/cf)。
//
// 檔案末段另測 src/lib/ai.ts 的 chatAiWithTools helper,那裡 mock 的是
// @/ext/loader + @/ext/services(同 test/placeholder-email.test.ts 的既有慣例),
// 避開 loader → interpret.tsx → next/navigation 這條 workers pool 地雷。

const settingsState = vi.hoisted(() => ({
  values: {} as Record<string, string>,
}));
vi.mock("@/lib/settings", () => ({
  getSetting: async (key: string, fallback?: unknown) =>
    settingsState.values[key] ?? fallback,
}));

interface FakeAiBinding {
  run: (model: string, input: unknown) => Promise<unknown>;
}
const cfState = vi.hoisted(() => ({
  ai: undefined as FakeAiBinding | undefined,
}));
vi.mock("@/lib/cf", () => ({
  getAI: () => cfState.ai,
}));

// chatAiWithTools 的 provider 替身:預設不實作 chat(驗「缺方法 → 退
// tool_use_not_supported」),個別測試再換成有 chat 的。
const providerState = vi.hoisted(() => ({
  provider: {} as Record<string, unknown>,
}));
vi.mock("@/ext/loader", () => ({ getExtRuntime: async () => ({}) }));
vi.mock("@/ext/services", () => ({
  buildProviderRegistry: () => ({
    resolveActive: async () => {},
    get: () => providerState.provider,
  }),
}));

import {
  CoreAiProvider,
  toAssistantMessage,
  toWireToolName,
} from "../src/ext/providers/ai";
import type {
  AiChatMessage,
  AiChatOptions,
  AiToolDef,
} from "../src/ext/providers/ai";
import { chatAiWithTools } from "../src/lib/ai";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const TOOLS: AiToolDef[] = [
  {
    name: "core.content.list",
    description: "List content items",
    inputSchema: {
      type: "object",
      properties: { type: { type: "string" } },
      required: ["type"],
    },
  },
];

const ASK: AiChatOptions = {
  messages: [{ role: "user", content: [{ type: "text", text: "list posts" }] }],
  tools: TOOLS,
};

/** 一輪完整的 tool round-trip transcript:助理要求呼叫 → 結果接回。 */
const ROUND_TRIP: AiChatMessage[] = [
  { role: "user", content: [{ type: "text", text: "list posts" }] },
  {
    role: "assistant",
    content: [
      { type: "text", text: "let me check" },
      {
        type: "tool_use",
        id: "call_1",
        name: "core.content.list",
        input: { type: "post" },
      },
    ],
  },
  {
    role: "user",
    content: [
      { type: "tool_result", toolUseId: "call_1", content: '{"items":[]}' },
      { type: "text", text: "anything else?" },
    ],
  },
];

function bodyOf(fetchMock: ReturnType<typeof vi.fn>, call = 0) {
  const [, init] = fetchMock.mock.calls[call] as [string, RequestInit];
  return JSON.parse(init.body as string);
}

/** anthropic 的快取點。 */
const CACHED = { cache_control: { type: "ephemeral" } };

describe("CoreAiProvider.chat", () => {
  const provider = new CoreAiProvider();
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    settingsState.values = {};
    cfState.ai = undefined;
    fetchMock = vi.fn(async () => jsonResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // ---- 1. not_configured(與 generate() 同一組前置檢查) ----

  it("mode off (default) → not_configured, no fetch", async () => {
    expect(await provider.chat(ASK)).toEqual({
      ok: false,
      error: "not_configured",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("missing model → not_configured", async () => {
    settingsState.values = {
      "core.ai.mode": "openai",
      "core.ai.apiKey": "sk-x",
    };
    expect(await provider.chat(ASK)).toEqual({
      ok: false,
      error: "not_configured",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("unknown mode value → not_configured, never a throw", async () => {
    settingsState.values = {
      "core.ai.mode": "gemini-typo",
      "core.ai.model": "x",
    };
    expect(await provider.chat(ASK)).toEqual({
      ok: false,
      error: "not_configured",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("openai mode missing apiKey → not_configured", async () => {
    settingsState.values = {
      "core.ai.mode": "openai",
      "core.ai.model": "gpt-4o-mini",
    };
    expect(await provider.chat(ASK)).toEqual({
      ok: false,
      error: "not_configured",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("anthropic mode missing apiKey → not_configured", async () => {
    settingsState.values = {
      "core.ai.mode": "anthropic",
      "core.ai.model": "claude-haiku-4-5-20251001",
    };
    expect(await provider.chat(ASK)).toEqual({
      ok: false,
      error: "not_configured",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ---- 2. openai:function calling wire format ----

  describe("openai mode", () => {
    beforeEach(() => {
      settingsState.values = {
        "core.ai.mode": "openai",
        "core.ai.model": "gpt-4o-mini",
        "core.ai.apiKey": "sk-secret",
      };
    });

    it("sends tools as functions and system as a leading system message", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
        }),
      );
      await provider.chat({ ...ASK, system: "you are the admin assistant" });

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://api.openai.com/v1/chat/completions");
      expect((init.headers as Record<string, string>).Authorization).toBe(
        "Bearer sk-secret",
      );
      const body = bodyOf(fetchMock);
      expect(body.messages).toEqual([
        { role: "system", content: "you are the admin assistant" },
        { role: "user", content: "list posts" },
      ]);
      expect(body.tools).toEqual([
        {
          type: "function",
          function: {
            // wire 名:上游不允許點(^[a-zA-Z0-9_-]{1,64}$),點分正名在邊界換成
            // 破折號;回程由 fromWire 查表還原(下方 toolUses 相關測試)。
            name: "core-content-list",
            description: "List content items",
            parameters: TOOLS[0].inputSchema,
          },
        },
      ]);
      expect(body.max_tokens).toBe(1024);
      // stream 是 v1.1 的東西,chat v1 非 streaming(spec §3)。
      expect(body.stream).toBeUndefined();
    });

    it("omits tools entirely when the tool list is empty", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
        }),
      );
      await provider.chat({ ...ASK, tools: [] });
      expect(bodyOf(fetchMock).tools).toBeUndefined();
    });

    it("maps tool_use → tool_calls and tool_result → a role:'tool' message before the user text", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: "done" }, finish_reason: "stop" }],
        }),
      );
      await provider.chat({ messages: ROUND_TRIP, tools: TOOLS });

      expect(bodyOf(fetchMock).messages).toEqual([
        { role: "user", content: "list posts" },
        {
          role: "assistant",
          content: "let me check",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "core-content-list",
                arguments: JSON.stringify({ type: "post" }),
              },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: '{"items":[]}' },
        { role: "user", content: "anything else?" },
      ]);
    });

    it("parses tool_calls into toolUses with JSON-parsed input and stopReason tool_use", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "call_9",
                    type: "function",
                    function: {
                      // 上游回的是它在 tools 裡看到的 wire 名;斷言裡的 toolUses
                      // 仍是點分正名 —— 證明回程有查表還原。
                      name: "core-content-list",
                      arguments: '{"type":"post"}',
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      );
      expect(await provider.chat(ASK)).toEqual({
        ok: true,
        text: "",
        toolUses: [
          { id: "call_9", name: "core.content.list", input: { type: "post" } },
        ],
        stopReason: "tool_use",
        model: "gpt-4o-mini",
      });
    });

    it("treats an empty arguments string as {} and keeps unparsable arguments as the raw string", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "a",
                    type: "function",
                    function: { name: "t", arguments: "" },
                  },
                  {
                    id: "b",
                    type: "function",
                    function: { name: "t", arguments: "{not json" },
                  },
                ],
              },
              // 代理常在帶 tool_calls 時仍回 "stop";以實際有無 tool_use 為準。
              finish_reason: "stop",
            },
          ],
        }),
      );
      const res = await provider.chat(ASK);
      expect(res.toolUses).toEqual([
        { id: "a", name: "t", input: {} },
        { id: "b", name: "t", input: "{not json" },
      ]);
      expect(res.stopReason).toBe("tool_use");
    });

    it("代理沒給 id(省略、空字串、null)的工具呼叫照樣算數", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{
            message: { content: null, tool_calls: [
              { type: "function", function: { name: "t", arguments: "{}" } },
              { id: "", type: "function", function: { name: "t", arguments: "{}" } },
              { id: null, type: "function", function: { name: "t", arguments: "{}" } },
            ] },
            finish_reason: "tool_calls",
          }],
        }),
      );
      const ids = (await provider.chat(ASK)).toolUses!.map((use) => use.id);
      expect(ids).toHaveLength(3);
      expect(new Set(ids).size).toBe(3);
      expect(ids.every((id) => /^[a-zA-Z0-9_-]+$/.test(id))).toBe(true);
    });

    it("maps finish_reason length → max_tokens and stop → end_turn", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: "cut" }, finish_reason: "length" }],
        }),
      );
      expect((await provider.chat(ASK)).stopReason).toBe("max_tokens");

      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: "done" }, finish_reason: "stop" }],
        }),
      );
      const res = await provider.chat(ASK);
      expect(res).toEqual({
        ok: true,
        text: "done",
        toolUses: [],
        stopReason: "end_turn",
        model: "gpt-4o-mini",
      });
    });

    it("uses a custom baseUrl when core.ai.baseUrl is set", async () => {
      settingsState.values["core.ai.baseUrl"] = "https://proxy.example.com/v1";
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: "x" }, finish_reason: "stop" }],
        }),
      );
      await provider.chat(ASK);
      expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
        "https://proxy.example.com/v1/chat/completions",
      );
    });

    it("non-2xx → error summary that never leaks the apiKey", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(429, { error: { message: "rate limited" } }),
      );
      const res = await provider.chat(ASK);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("429");
      expect(res.error).toContain("rate limited");
      expect(res.error).not.toContain("sk-secret");
    });

    it("unexpected response shape → error, not a throw", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { nope: true }));
      const res = await provider.chat(ASK);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("unexpected response shape");
    });

    it("aborted request → { ok:false, error:'timeout' }", async () => {
      fetchMock.mockImplementationOnce(() => {
        const err = new Error("aborted");
        err.name = "AbortError";
        return Promise.reject(err);
      });
      expect(await provider.chat(ASK)).toEqual({ ok: false, error: "timeout" });
    });

    it("network failure → summary result, not a throw, and no apiKey in it", async () => {
      fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
      const res = await provider.chat(ASK);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("network_error");
      expect(res.error).not.toContain("sk-secret");
    });

    it("caps maxTokens at 16000", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: "x" }, finish_reason: "stop" }],
        }),
      );
      await provider.chat({ ...ASK, maxTokens: 999_999 });
      expect(bodyOf(fetchMock).max_tokens).toBe(16000);
    });
  });

  // ---- 3. anthropic:原生 tool use ----

  describe("anthropic mode", () => {
    beforeEach(() => {
      settingsState.values = {
        "core.ai.mode": "anthropic",
        "core.ai.model": "claude-haiku-4-5-20251001",
        "core.ai.apiKey": "sk-ant-secret",
      };
    });

    it("sends tools with input_schema, system at the top level, and content blocks 1:1", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
      );
      await provider.chat({
        messages: ROUND_TRIP,
        tools: TOOLS,
        system: "you are the admin assistant",
      });

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://api.anthropic.com/v1/messages");
      const headers = init.headers as Record<string, string>;
      expect(headers["x-api-key"]).toBe("sk-ant-secret");
      expect(headers["anthropic-version"]).toBe("2023-06-01");

      const body = bodyOf(fetchMock);
      expect(body.system).toEqual([
        { type: "text", text: "you are the admin assistant", ...CACHED },
      ]);
      expect(body.tools).toEqual([
        {
          // anthropic 的名字規則與 openai 相同(不允許點),一樣走 wire 名。
          name: "core-content-list",
          description: "List content items",
          input_schema: TOOLS[0].inputSchema,
          ...CACHED,
        },
      ]);
      expect(body.messages).toEqual([
        { role: "user", content: [{ type: "text", text: "list posts", ...CACHED }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "let me check" },
            {
              type: "tool_use",
              id: "call_1",
              name: "core-content-list",
              input: { type: "post" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_1",
              content: '{"items":[]}',
            },
            { type: "text", text: "anything else?", ...CACHED },
          ],
        },
      ]);
    });

    it("快取點最多四個:最後一個 tool、system、最後兩則 user;只活一次的字在點的後面", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: [], stop_reason: "end_turn" }));
      const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] });
      const assistant = (text: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text }] });
      await provider.chat({
        system: "sys",
        tools: [...TOOLS, { ...TOOLS[0]!, name: "core.other" }],
        messages: [
          user("one"), assistant("a"), user("two"), assistant("b"),
          { role: "user", content: [{ type: "text", text: "three" }, { type: "text", text: "3 steps left", transient: true }] },
        ],
      });
      const body = bodyOf(fetchMock);
      expect(JSON.stringify(body).split("cache_control").length - 1).toBe(4);
      expect(body.tools[0]).not.toHaveProperty("cache_control");
      expect(body.tools[1]).toMatchObject(CACHED);
      expect(body.messages[0].content[0]).not.toHaveProperty("cache_control");
      expect(body.messages[2].content[0]).toMatchObject(CACHED);
      // transient 這個標記是我們自己的,不能送上游(會被 400)。
      expect(body.messages[4].content).toEqual([
        { type: "text", text: "three", ...CACHED },
        { type: "text", text: "3 steps left" },
      ]);
    });

    it("相容代理不收快取點(400)→ 拿掉重送一次;官方端點的 400 不重送", async () => {
      const rejected = () => jsonResponse(400, { error: { message: "cache_control: Extra inputs are not permitted" } });
      fetchMock.mockResolvedValueOnce(rejected());
      expect(await provider.chat({ ...ASK, system: "sys" })).toMatchObject({ ok: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      fetchMock.mockClear();
      settingsState.values["core.ai.baseUrl"] = "https://proxy.example.com";
      fetchMock.mockResolvedValueOnce(rejected());
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }));
      expect(await provider.chat({ ...ASK, system: "sys" })).toMatchObject({ ok: true, text: "ok" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(bodyOf(fetchMock, 1).system).toBe("sys");
      expect(JSON.stringify(bodyOf(fetchMock, 1))).not.toContain("cache_control");
    });

    it("參數不是物件的工具呼叫:重送時換成物件,不然之後每一句都被退回", async () => {
      const broken: AiChatOptions = {
        tools: TOOLS,
        messages: ROUND_TRIP.map((message) => ({
          ...message,
          content: message.content.map((block) => (block.type === "tool_use" ? { ...block, input: '{"type":"po' } : block)),
        })),
      };
      settingsState.values["core.ai.mode"] = "anthropic";
      await provider.chat(broken);
      const sent = bodyOf(fetchMock).messages[1].content.find((block: { type: string }) => block.type === "tool_use");
      expect(sent.input).toEqual({ unreadable_arguments: '{"type":"po' });

      settingsState.values["core.ai.mode"] = "openai";
      await provider.chat(broken);
      expect(JSON.parse(bodyOf(fetchMock, 1).messages[1].tool_calls[0].function.arguments)).toEqual({ unreadable_arguments: '{"type":"po' });
    });

    it("marks failed tool results with is_error", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { content: [], stop_reason: "end_turn" }),
      );
      await provider.chat({
        messages: [
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                toolUseId: "call_1",
                content: "boom",
                isError: true,
              },
            ],
          },
        ],
        tools: TOOLS,
      });
      expect(bodyOf(fetchMock).messages[0].content[0]).toEqual({
        type: "tool_result",
        tool_use_id: "call_1",
        content: "boom",
        is_error: true,
        ...CACHED,
      });
    });

    it("parses tool_use blocks and joins text blocks", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          content: [
            { type: "text", text: "let me " },
            { type: "text", text: "check" },
            {
              type: "tool_use",
              id: "toolu_1",
              name: "core-content-list",
              input: { type: "post" },
            },
          ],
          stop_reason: "tool_use",
        }),
      );
      expect(await provider.chat(ASK)).toEqual({
        ok: true,
        text: "let me check",
        toolUses: [
          { id: "toolu_1", name: "core.content.list", input: { type: "post" } },
        ],
        stopReason: "tool_use",
        model: "claude-haiku-4-5-20251001",
      });
    });

    it("maps stop_reason max_tokens and end_turn", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          content: [{ type: "text", text: "cut" }],
          stop_reason: "max_tokens",
        }),
      );
      expect((await provider.chat(ASK)).stopReason).toBe("max_tokens");

      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          content: [{ type: "text", text: "done" }],
          stop_reason: "end_turn",
        }),
      );
      expect((await provider.chat(ASK)).stopReason).toBe("end_turn");
    });

    it("non-2xx → error summary that never leaks the apiKey", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(401, { error: { message: "invalid x-api-key" } }),
      );
      const res = await provider.chat(ASK);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("401");
      expect(res.error).not.toContain("sk-ant-secret");
    });

    it("unexpected response shape → error, not a throw", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { nope: true }));
      const res = await provider.chat(ASK);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("unexpected response shape");
    });

    it("aborted request → { ok:false, error:'timeout' }", async () => {
      fetchMock.mockImplementationOnce(() => {
        const err = new Error("aborted");
        err.name = "AbortError";
        return Promise.reject(err);
      });
      expect(await provider.chat(ASK)).toEqual({ ok: false, error: "timeout" });
    });
  });

  // ---- 4. workers-ai:僅部分模型支援(spec §3) ----

  describe("workers-ai mode", () => {
    beforeEach(() => {
      settingsState.values = {
        "core.ai.mode": "workers-ai",
        "core.ai.model": "@cf/meta/llama-3.1-8b-instruct",
      };
    });

    it("missing AI binding → not_configured (not tool_use_not_supported), never calls fetch", async () => {
      cfState.ai = undefined;
      expect(await provider.chat(ASK)).toEqual({
        ok: false,
        error: "not_configured",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("binding rejection → tool_use_not_supported (spec §3: no model allowlist, just try)", async () => {
      cfState.ai = {
        run: vi.fn().mockRejectedValue(new Error("No such tool support")),
      };
      expect(await provider.chat(ASK)).toEqual({
        ok: false,
        error: "tool_use_not_supported",
      });
    });

    it("unrecognisable response shape → tool_use_not_supported", async () => {
      cfState.ai = { run: vi.fn(async () => ({ nope: true })) };
      expect(await provider.chat(ASK)).toEqual({
        ok: false,
        error: "tool_use_not_supported",
      });
    });

    it("timeout stays 'timeout' — a slow network is not an unsupported model", async () => {
      // withTimeout 用相對毫秒;假造 setTimeout 太脆,改讓 binding 直接以
      // Error("timeout") reject —— 那正是 withTimeout 逾時時的 reject 值。
      cfState.ai = { run: vi.fn().mockRejectedValue(new Error("timeout")) };
      expect(await provider.chat(ASK)).toEqual({ ok: false, error: "timeout" });
    });

    it("sends tools and the transcript in the OpenAI chat format, with ids on tool calls and results", async () => {
      const run = vi.fn(async () => ({ response: "done" }));
      cfState.ai = { run };
      await provider.chat({
        messages: ROUND_TRIP,
        tools: TOOLS,
        system: "be careful",
      });
      expect(run).toHaveBeenCalledWith("@cf/meta/llama-3.1-8b-instruct", {
        messages: [
          { role: "system", content: "be careful" },
          { role: "user", content: "list posts" },
          {
            role: "assistant",
            content: "let me check",
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "core-content-list", arguments: '{"type":"post"}' } },
            ],
          },
          // 工具結果用 tool_call_id 接回提出呼叫的那一輪。
          { role: "tool", tool_call_id: "call_1", content: '{"items":[]}' },
          { role: "user", content: "anything else?" },
        ],
        max_tokens: 1024,
        tools: [
          {
            type: "function",
            function: {
              name: "core-content-list",
              description: "List content items",
              parameters: TOOLS[0].inputSchema,
            },
          },
        ],
      });
    });

    it("an assistant turn with only a tool call is sent with an empty string, not null", async () => {
      // llama、qwen、gpt-oss 的輸入 schema 不收 content: null(「Type mismatch … not in 'string'」)。
      const run = vi.fn(async () => ({ response: "done" }));
      cfState.ai = { run };
      await provider.chat({
        messages: [
          { role: "user", content: [{ type: "text", text: "list posts" }] },
          { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "core.content.list", input: {} }] },
          { role: "user", content: [{ type: "tool_result", toolUseId: "call_1", content: "[]" }] },
        ],
        tools: TOOLS,
      });
      const sent = (run.mock.calls[0] as unknown as [string, { messages: { role: string; content: unknown }[] }])[1];
      expect(sent.messages.find((m) => m.role === "assistant")?.content).toBe("");
    });

    it("an answer cut off at the output limit reports max_tokens", async () => {
      // 實測(deepseek-v4-flash):工具呼叫寫到一半就到上限時,回的是空 content、沒有
      // tool_calls、finish_reason "length"。
      cfState.ai = {
        run: vi.fn(async () => ({
          choices: [{ message: { content: "" }, finish_reason: "length" }],
        })),
      };
      expect(await provider.chat(ASK)).toMatchObject({
        ok: true,
        text: "",
        toolUses: [],
        stopReason: "max_tokens",
      });
    });

    it("a tool call that arrives with a cut-off answer is still reported as max_tokens", async () => {
      cfState.ai = {
        run: vi.fn(async () => ({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [{ id: "c1", type: "function", function: { name: "core-content-list", arguments: '{"type":"po' } }],
              },
              finish_reason: "length",
            },
          ],
        })),
      };
      expect(await provider.chat(ASK)).toMatchObject({ ok: true, stopReason: "max_tokens" });
    });

    it("reads an OpenAI-shaped answer: tool calls keep the model's id, arguments are parsed", async () => {
      // 新的模型(gpt-oss、gemma …)只回 choices,沒有頂層的 response / tool_calls。
      cfState.ai = {
        run: vi.fn(async () => ({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  { id: "chatcmpl-tool-1", type: "function", function: { name: "core-content-list", arguments: '{"type":"post"}' } },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        })),
      };
      expect(await provider.chat(ASK)).toEqual({
        ok: true,
        text: "",
        toolUses: [{ id: "chatcmpl-tool-1", name: "core.content.list", input: { type: "post" } }],
        stopReason: "tool_use",
        model: "@cf/meta/llama-3.1-8b-instruct",
      });
    });

    it("reads an OpenAI-shaped text answer", async () => {
      cfState.ai = { run: vi.fn(async () => ({ choices: [{ message: { content: "just text" }, finish_reason: "stop" }] })) };
      expect(await provider.chat(ASK)).toEqual({
        ok: true,
        text: "just text",
        toolUses: [],
        stopReason: "end_turn",
        model: "@cf/meta/llama-3.1-8b-instruct",
      });
    });

    it("the older top-level tool_calls still work, with a synthesized id", async () => {
      cfState.ai = {
        run: vi.fn(async () => ({
          response: "",
          tool_calls: [
            { name: "core-content-list", arguments: { type: "post" } },
          ],
        })),
      };
      expect(await provider.chat(ASK)).toEqual({
        ok: true,
        text: "",
        toolUses: [
          {
            // 合成 id 沿用上游看得到的 wire 名(id 是不透明字串);name 還原成正名。
            id: "wai_0_core-content-list",
            name: "core.content.list",
            input: { type: "post" },
          },
        ],
        stopReason: "tool_use",
        model: "@cf/meta/llama-3.1-8b-instruct",
      });
    });

    it("a plain text answer is a valid turn, not an unsupported model", async () => {
      cfState.ai = { run: vi.fn(async () => ({ response: "just text" })) };
      expect(await provider.chat(ASK)).toEqual({
        ok: true,
        text: "just text",
        toolUses: [],
        stopReason: "end_turn",
        model: "@cf/meta/llama-3.1-8b-instruct",
      });
    });
  });
});

// ---- 5. toAssistantMessage:loop 把這一輪接回 transcript 的還原規則 ----

describe("toAssistantMessage", () => {
  it("puts text first, then each tool_use in order", () => {
    expect(
      toAssistantMessage({
        ok: true,
        text: "checking",
        toolUses: [{ id: "c1", name: "t", input: { a: 1 } }],
        stopReason: "tool_use",
      }),
    ).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "checking" },
        { type: "tool_use", id: "c1", name: "t", input: { a: 1 } },
      ],
    });
  });

  it("omits the text block when the turn was tool calls only", () => {
    expect(
      toAssistantMessage({
        ok: true,
        text: "",
        toolUses: [{ id: "c1", name: "t", input: {} }],
        stopReason: "tool_use",
      }).content,
    ).toEqual([{ type: "tool_use", id: "c1", name: "t", input: {} }]);
  });
});

// ---- 6. toWireToolName:上游名字規則(^[a-zA-Z0-9_-]{1,64}$,不允許點)----

describe("toWireToolName", () => {
  it("passes wire-safe names through untouched", () => {
    expect(toWireToolName("already_safe-name")).toBe("already_safe-name");
  });

  it("turns dots into dashes (reversibly — dashes are illegal in canonical names)", () => {
    expect(toWireToolName("content.gallery_item.list")).toBe(
      "content-gallery_item-list",
    );
  });

  it("caps at 64 chars with a stable hash suffix", () => {
    const long = `content.${"a".repeat(80)}.update`;
    const wire = toWireToolName(long);
    expect(wire.length).toBeLessThanOrEqual(64);
    expect(wire).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    // 穩定性是跨回合一致的前提:transcript 重送時要得到同一個 wire 名。
    expect(toWireToolName(long)).toBe(wire);
  });

  it("two long names differing only near the tail stay distinct", () => {
    const a = toWireToolName(`content.${"a".repeat(80)}.update`);
    const b = toWireToolName(`content.${"a".repeat(80)}.delete`);
    expect(a).not.toBe(b);
  });
});

// ---- 7. src/lib/ai.ts helper ----

describe("chatAiWithTools", () => {
  it("returns tool_use_not_supported when the active provider has no chat method", async () => {
    providerState.provider = { generate: async () => ({ ok: true }) };
    expect(await chatAiWithTools(ASK)).toEqual({
      ok: false,
      error: "tool_use_not_supported",
    });
  });

  it("delegates to the active provider's chat when it exists", async () => {
    const chat = vi.fn(async () => ({
      ok: true,
      text: "hi",
      toolUses: [],
      stopReason: "end_turn" as const,
    }));
    providerState.provider = { generate: async () => ({ ok: true }), chat };
    expect(await chatAiWithTools(ASK)).toEqual({
      ok: true,
      text: "hi",
      toolUses: [],
      stopReason: "end_turn",
    });
    expect(chat).toHaveBeenCalledWith(ASK);
  });
});
