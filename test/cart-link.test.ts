import { describe, expect, it } from "vitest";
import { CART_LINK_MAX_ITEMS, CART_LINK_MAX_QTY, cartLink, parseCartLink, withoutCartLink } from "../src/ext/commerce-kit/cart-link";
import { planIntake } from "../extensions/shop/cart-link-intake";
import { createWorker } from "../worker/create-worker";
import { storedPageRequest } from "../worker/stored-page-request";

// 購物車連結:/shop/cart?add=<商品>:2,<商品>:1&promo=代碼。

describe("parseCartLink", () => {
  it("is null without ?add=, so ordinary visitors ask the server nothing", () => {
    expect(parseCartLink("")).toBeNull();
    expect(parseCartLink("?promo=VIP&utm_source=x")).toBeNull();
  });

  it("reads items, defaults to one piece and merges repeats", () => {
    expect(parseCartLink("?add=a:2,b,a:3")).toEqual({ items: [{ productId: "a", qty: 5 }, { productId: "b", qty: 1 }], dropped: 0 });
    expect(parseCartLink("?add=a:1&add=b:2")?.items).toEqual([{ productId: "a", qty: 1 }, { productId: "b", qty: 2 }]);
  });

  it("caps quantities, also after merging", () => {
    expect(parseCartLink("?add=a:5000")?.items).toEqual([{ productId: "a", qty: CART_LINK_MAX_QTY }]);
    expect(parseCartLink("?add=a:60,a:60")?.items).toEqual([{ productId: "a", qty: CART_LINK_MAX_QTY }]);
  });

  it("counts what it cannot read or has no room for", () => {
    expect(parseCartLink("?add=a:0,b:-1,c:1.5,d:x,../e:1,f:1:9,ok:1")).toEqual({ items: [{ productId: "ok", qty: 1 }], dropped: 6 });
    const many = Array.from({ length: CART_LINK_MAX_ITEMS + 3 }, (_, i) => `p${i}:1`).join(",");
    const link = parseCartLink(`?add=${many}`);
    expect(link?.items).toHaveLength(CART_LINK_MAX_ITEMS);
    expect(link?.dropped).toBe(3);
  });
});

describe("cartLink", () => {
  it("round-trips, and carries the promo code only when it looks like one", () => {
    const items = [{ productId: "a", qty: 2 }, { productId: "b", qty: 1 }];
    const link = cartLink(items, { origin: "https://shop.example/", promo: " vip10 " });
    expect(link).toBe("https://shop.example/shop/cart?add=a:2,b:1&promo=VIP10");
    expect(parseCartLink(new URL(link).search)?.items).toEqual(items);
    expect(cartLink(items, { promo: "no spaces allowed" })).toBe("/shop/cart?add=a:2,b:1");
  });

  it("cleans add and promo from the address and keeps the rest", () => {
    expect(withoutCartLink("https://s.example/shop/cart?add=a:1&promo=X1&utm_source=line#top")).toBe("https://s.example/shop/cart?utm_source=line#top");
    expect(withoutCartLink("https://s.example/shop/cart?add=a:1")).toBe("https://s.example/shop/cart");
  });
});

describe("planIntake", () => {
  const product = { productId: "a", name: "茶葉", unitPrice: 480 };
  const link = { items: [{ productId: "a", qty: 2 }, { productId: "gone", qty: 1 }], dropped: 1 };
  const filled = { productId: "a", name: "茶葉", unitPrice: 480, qty: 2 };

  it("fills an empty cart with the server's name and price, and counts what was skipped", () => {
    expect(planIntake(link, [product], [])).toEqual({ kind: "fill", items: [filled], skipped: 2 });
  });
  it("asks before replacing a cart that holds something else", () => {
    expect(planIntake(link, [product], [{ ...filled, qty: 1 }]).kind).toBe("ask");
    expect(planIntake(link, [product], [filled]).kind).toBe("fill");
  });
  it("leaves the cart alone when nothing in the link can be bought", () => {
    expect(planIntake(link, [], [filled])).toEqual({ kind: "nothing", skipped: 3 });
  });
});

describe("the stored cart page never sees the link", () => {
  const seen = async (url: string, init?: RequestInit) => {
    const got: string[] = [];
    const worker = createWorker({ fetch: async (request: Request) => { got.push(request.url); return new Response("ok"); } } as never);
    await worker.fetch(new Request(url, init) as never, {} as never, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
    return got[0];
  };

  it("drops the query before the page is rendered, keeping only the router's own parameter", async () => {
    expect(await seen("https://s.example/shop/cart?add=a:1&promo=SECRET")).toBe("https://s.example/shop/cart");
    // 結尾的斜線會先轉址,連結的內容要跟著轉過去。
    expect(await seen("https://s.example/shop/cart/?add=a:1")).toBe("https://s.example/shop/cart/?add=a:1");
    expect(await seen("https://s.example/shop/cart?add=a:1&_rsc=ab1")).toBe("https://s.example/shop/cart?_rsc=ab1");
  });

  it("leaves every other request alone", async () => {
    for (const url of ["https://s.example/shop/cart", "https://s.example/admin?promo=X", "https://s.example/api/ext/shop/cart-items?ids=a"]) {
      const request = new Request(url);
      expect(storedPageRequest(request)).toBe(request);
    }
    const post = new Request("https://s.example/shop/cart?add=a:1", { method: "POST", body: "x" });
    expect(storedPageRequest(post)).toBe(post);
  });

  it("keeps method and headers", () => {
    const out = storedPageRequest(new Request("https://s.example/shop/cart?add=a", { method: "HEAD", headers: { rsc: "1", cookie: "c=1" } }));
    expect([out.method, out.headers.get("rsc"), out.headers.get("cookie")]).toEqual(["HEAD", "1", "c=1"]);
  });
});
