import { vi } from "vitest";
import { z } from "zod";
import type { AiChatOptions, AiChatResult } from "../../src/ext/providers/ai";
import { AgentToolRegistryImpl, defineAgentTool } from "../../src/ext/agent-tools";
import type { AgentToolCtx, AgentToolRisk } from "../../src/ext/agent-tools";

// agent-runs / agent-guard 兩個測試檔共用的替身:照腳本回話的假模型,和一個小小的「站」。

export const ADMIN = { id: "u-admin", email: "admin@test.com", name: "Admin", role: "admin" as const, avatarKey: null };
export const OTHER_ADMIN = { ...ADMIN, id: "u-other", email: "other@test.com" };

export const ctxOf = (user: typeof ADMIN) => ({ user, services: {} }) as unknown as AgentToolCtx;

/** 一步裡的工具呼叫。id 由 say/call 依序配。 */
export type Call = [name: string, input: unknown];

let nextId = 0;

export function calls(...items: Call[]): AiChatResult {
  return {
    ok: true,
    text: "",
    toolUses: items.map(([name, input]) => ({ id: `tu-${(nextId += 1)}`, name, input })),
    stopReason: "tool_use",
    model: "fake-model",
    usage: { inputTokens: 100, outputTokens: 10 },
  };
}

export const says = (text: string): AiChatResult => ({
  ok: true,
  text,
  toolUses: [],
  stopReason: "end_turn",
  model: "fake-model",
  usage: { inputTokens: 100, outputTokens: 10 },
});

/** 照順序回的假模型。腳本用完就一直重複最後一則;傳函式可以看著請求決定怎麼回。 */
export function scripted(script: AiChatResult[] | ((opts: AiChatOptions, turn: number) => AiChatResult | Promise<AiChatResult>)) {
  const seen: AiChatOptions[] = [];
  const chat = async (opts: AiChatOptions): Promise<AiChatResult> => {
    // 對話太長時的整理(agent-compact.ts)是另一種呼叫:不帶工具,不算進腳本。
    if (opts.tools.length === 0) return says("前面的摘要");
    seen.push(opts);
    return typeof script === "function"
      ? script(opts, seen.length)
      : (script[seen.length - 1] ?? script[script.length - 1]!);
  };
  return { chat, seen };
}

export interface FakeEntry {
  title: string;
  status: "draft" | "published";
}

/**
 * 一個小站:entries 是資料,三個工具讀、寫、發布它。寫入的風險看**那一筆現在的狀態**,
 * 與真的內容工具同一條規則。
 */
export function fakeSite(entries: Record<string, FakeEntry> = {}) {
  const site = new Map(Object.entries(entries));
  const saved = vi.fn();
  const read = vi.fn(async (_ctx: AgentToolCtx, args: { q: string }) => ({
    entries: [...site].filter(([id, entry]) => `${id} ${entry.title}`.includes(args.q)).map(([id, entry]) => ({ id, ...entry })),
  }));
  const registry = new AgentToolRegistryImpl();
  registry.register(
    defineAgentTool({
      name: "site.entry.list",
      description: "List entries.",
      kind: "read",
      schema: z.object({ q: z.string() }).strict(),
      run: read,
    }),
  );
  registry.register(
    defineAgentTool({
      name: "site.entry.save",
      description: "Save an entry.",
      kind: "write",
      schema: z.object({ id: z.string(), title: z.string().min(1) }).strict(),
      risk: async (_ctx, args): Promise<AgentToolRisk> =>
        site.get(args.id)?.status === "published" ? "live" : "draft",
      run: async (_ctx, args) => {
        saved(args);
        if (args.title === "explode") throw new Error("disk full");
        site.set(args.id, { status: site.get(args.id)?.status ?? "draft", title: args.title });
        return { id: args.id, adminUrl: `/admin/content/post/${args.id}` };
      },
    }),
  );
  registry.register(
    defineAgentTool({
      name: "site.entry.delete",
      description: "Delete an entry.",
      kind: "write",
      schema: z.object({ id: z.string() }).strict(),
      run: async (_ctx, args) => {
        saved(args);
        site.delete(args.id);
        return { deleted: args.id };
      },
    }),
  );
  return { site, saved, read, registry };
}
