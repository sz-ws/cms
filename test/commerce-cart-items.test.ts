import { beforeEach, describe, expect, it, vi } from "vitest";

// GET cart-items:購物車連結的商品名稱與價格。只有買得到的才有名稱,其餘只說「沒有」。

const state = vi.hoisted(() => ({ limited: false, asked: [] as string[] }));
vi.mock("@/lib/rate-limit", () => ({ hitRateLimit: async () => state.limited }));

import { createCartItemsHandler } from "../src/ext/commerce-kit/cart-items";

const entries: Record<string, { status: string; data: Record<string, unknown> }> = {
  tea: { status: "published", data: { name: "茶葉", price: 480, cost: 100 } },
  free: { status: "published", data: { name: "樣品", price: 0 } },
  draft: { status: "draft", data: { name: "祕密新品", price: 900 } },
  noprice: { status: "published", data: { name: "詢價", price: null } },
  decimal: { status: "published", data: { name: "小數", price: 1.5 } },
};
const content = {
  get: async (type: string, id: string) => {
    state.asked.push(`${type}/${id}`);
    return entries[id] ? { id, ...entries[id] } : null;
  },
};
const ctx = { services: { providers: { get: () => content } } } as never;
const ask = (query: string) => createCartItemsHandler()(new Request(`https://s.example/api/ext/shop/cart-items${query}`), {}, ctx);

beforeEach(() => {
  state.limited = false;
  state.asked = [];
});

describe("cart-items", () => {
  it("answers with the server's names and prices, and never names what cannot be bought", async () => {
    const res = await ask("?ids=tea,draft,free,noprice,decimal,unknown,tea");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      ok: true,
      items: [{ productId: "tea", name: "茶葉", unitPrice: 480 }, { productId: "free", name: "樣品", unitPrice: 0 }],
      missing: ["draft", "noprice", "decimal", "unknown"],
    });
    expect(text).not.toContain("祕密新品");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(state.asked).toHaveLength(6);
  });

  it("refuses bad or too many ids before reading anything", async () => {
    const many = Array.from({ length: 21 }, (_, i) => `p${i}`).join(",");
    for (const query of ["", "?ids=", "?ids=../x", `?ids=${many}`]) expect((await ask(query)).status).toBe(400);
    expect(state.asked).toEqual([]);
  });

  it("is rate limited", async () => {
    state.limited = true;
    expect((await ask("?ids=tea")).status).toBe(429);
    expect(state.asked).toEqual([]);
  });
});
