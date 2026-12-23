import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("@/ext/loader", () => ({ getExtRuntime: async () => ({}) }));

import { defineAgentTool, resolveToolRisk } from "../src/ext/agent-tools";
import type { AgentTool, AgentToolCtx } from "../src/ext/agent-tools";
import { defineExtension } from "../src/ext/types";

// write tool 的風險由 server 判定,而且說不清楚的一律當最重(sensitive)。

const CTX = { user: { id: "u1" }, services: {} } as unknown as AgentToolCtx;

const tool = (risk?: AgentTool["risk"]): AgentTool =>
  defineAgentTool({
    name: "test.thing.save",
    description: "Save one thing.",
    kind: "write",
    schema: z.object({ id: z.string().min(1) }).strict(),
    ...(risk === undefined ? {} : { risk }),
    run: async () => ({}),
  });

describe("resolveToolRisk", () => {
  it("沒宣告 → sensitive;宣告了照宣告", async () => {
    expect(await resolveToolRisk(tool(), CTX, { id: "a" })).toBe("sensitive");
    expect(await resolveToolRisk(tool("draft"), CTX, { id: "a" })).toBe("draft");
    expect(await resolveToolRisk(tool("live"), CTX, { id: "a" })).toBe("live");
  });

  it("函式版拿到驗過的參數", async () => {
    const risk = vi.fn(async (_ctx: AgentToolCtx, args: unknown) =>
      (args as { id: string }).id === "published" ? ("live" as const) : ("draft" as const),
    );
    expect(await resolveToolRisk(tool(risk), CTX, { id: "published" })).toBe("live");
    expect(await resolveToolRisk(tool(risk), CTX, { id: "x" })).toBe("draft");
  });

  it("參數不合、throw、不認得的值 → sensitive", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const draft = vi.fn(async () => "draft" as const);
    // 模型在參數裡夾帶 risk:strict schema 擋下,判定函式根本沒被問到。
    expect(await resolveToolRisk(tool(draft), CTX, { id: "a", risk: "draft" })).toBe("sensitive");
    expect(draft).not.toHaveBeenCalled();
    expect(await resolveToolRisk(tool(async () => { throw new Error("db down"); }), CTX, { id: "a" })).toBe("sensitive");
    expect(await resolveToolRisk(tool(async () => "none" as never), CTX, { id: "a" })).toBe("sensitive");
    expect(await resolveToolRisk(tool("safe" as never), CTX, { id: "a" })).toBe("sensitive");
    log.mockRestore();
  });

  it("extension 宣告的 risk 打錯字 → 載入時就說", () => {
    const ext = (risk: unknown) => () =>
      defineExtension({
        id: "test",
        name: "Test",
        version: "1.0.0",
        coreApi: "^2.0.0",
        agentTools: [{ ...tool(), risk } as AgentTool],
      });
    expect(ext("draft")).not.toThrow();
    expect(ext(async () => "live")).not.toThrow();
    expect(ext("low")).toThrow(/risk/);
  });
});
