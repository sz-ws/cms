import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FIND_TOOLS_MAX_LIMIT, findAgentTools, toolSearchTool } from "../src/ext/agent-tool-search";
import { defineAgentTool, invokeAgentTool, type AgentToolCtx } from "../src/ext/agent-tools";

const tool = (name: string, description: string, kind: "read" | "write" = "read") =>
  defineAgentTool({ name, description, kind, schema: z.object({}).strict(), run: async () => null });

const CTX = { user: { id: "u1" } } as AgentToolCtx;

const TOOLS = [
  tool("content.blog_post.create", 'Create a new "Post" entry. Defaults to draft status.', "write"),
  tool("content.blog_post.list", 'List "Post" entries, newest first.'),
  tool("content.blog_post.update", 'Update one "Post" entry by id.', "write"),
  tool("core.media.upload", "Upload an image to the media library from a URL.", "write"),
  tool("core.media.list", "List files in the media library."),
  tool("shop.orders.verify", "Mark a bank-transfer order as paid after checking the bank account.", "write"),
  tool("shop.orders.transition", "Move a shop order to shipped, completed, cancelled or refunded.", "write"),
  tool("shop.orders.list", "List shop orders, newest first."),
  tool("points.member.add", "替會員加點數。Adds points.", "write"),
];
const names = (query: string, options = {}) => findAgentTools(TOOLS, query, options).map((t) => t.name);

describe("findAgentTools", () => {
  it("puts the tool that does the job first", () => {
    expect(names("bank transfers")[0]).toBe("shop.orders.verify");
    expect(names("ship an order")[0]).toMatch(/^shop\.orders\./);
    expect(names("uploading images")[0]).toBe("core.media.upload");
    expect(names("create blog posts")[0]).toBe("content.blog_post.create");
  });

  it("matches Chinese without spaces", () => {
    expect(names("幫會員加點數")).toEqual(["points.member.add"]);
  });

  it("an exact name wins, dotted or dashed", () => {
    expect(names("shop.orders.list")[0]).toBe("shop.orders.list");
    expect(names("shop-orders-list")[0]).toBe("shop.orders.list");
  });

  it("filters by kind, bounds the count, and returns nothing for no match", () => {
    expect(findAgentTools(TOOLS, "orders", { kind: "read" }).every((t) => t.kind === "read")).toBe(true);
    const many = Array.from({ length: 50 }, (_, i) => tool(`content.t${i}.list`, "List entries."));
    expect(findAgentTools(many, "list", { limit: 500 })).toHaveLength(FIND_TOOLS_MAX_LIMIT);
    expect(names("zebra")).toEqual([]);
    expect(names("the of to")).toEqual([]);
    expect(names("   ")).toEqual([]);
  });

  it("shortens long descriptions", () => {
    expect(findAgentTools([tool("a.b", `find ${"x ".repeat(500)}`)], "find")[0].description.length).toBeLessThanOrEqual(240);
  });
});

describe("core.tools.find", () => {
  it("reads the list when called and leaves itself out", async () => {
    const list = [...TOOLS];
    const find = toolSearchTool(() => [...list, find]);
    list.push(tool("late.thing.find", "Find tools for the garden."));
    expect(find.kind).toBe("read");
    const result = await invokeAgentTool(find, CTX, { query: "find tools" });
    expect(result).toMatchObject({ ok: true, result: { tools: [{ name: "late.thing.find" }] } });
    expect(await invokeAgentTool(find, CTX, { query: "zebra" })).toMatchObject({ ok: true, result: { note: expect.stringContaining("Nothing matched") } });
  });
});
