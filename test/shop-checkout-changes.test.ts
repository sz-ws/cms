import { beforeEach, describe, expect, it, vi } from "vitest";
import { changedTotal, explainProductError, parsePlacedOrder } from "../extensions/shop/checkout-request";
import { regionNeeded, type ShippingConfig } from "../src/ext/commerce-kit/shipping-engine";

// 結帳頁在伺服器說「和你看到的不一樣」時怎麼辦,以及重新載入之後剛成立的匯款訂單還在(純函式與 cart-store)。

const ITEMS = [{ productId: "tea", name: "烏龍茶", unitPrice: 480, qty: 2 }, { productId: "cup", name: "茶杯", unitPrice: 650, qty: 1 }];
const amounts = { subtotal: 1690, discount: 0, shipping: 0, total: 1690 };

describe("a total the customer has not seen", () => {
  it("reads the new prices and total; anything malformed is not taken as one", () => {
    const lines = [{ productId: "tea", name: "烏龍茶", unitPrice: 520, qty: 2 }];
    expect(changedTotal({ error: "total_changed", amounts, lines })).toEqual({ amounts, lines });
    expect(changedTotal({ error: "invalid_total", amounts, lines })).toBeNull();
    expect(changedTotal({ error: "total_changed", lines })).toBeNull();
    expect(changedTotal({ error: "total_changed", amounts: { ...amounts, total: "1690" }, lines })).toBeNull();
  });
});

describe("a product that can no longer be bought", () => {
  it("is named; an id the cart does not have gets the general sentence", () => {
    expect(explainProductError("unknown_product", "cup", ITEMS)).toBe("「茶杯」已下架，請回購物車移除後重試。");
    expect(explainProductError("unpriced_product", "tea", ITEMS)).toContain("「烏龍茶」目前無法結帳");
    expect(explainProductError("unknown_product", undefined, ITEMS)).toContain("購物車內有商品已下架");
  });
});

describe("the area field", () => {
  const config: ShippingConfig = {
    methods: [{ id: "home", name: "宅配", base: 100, enabled: true }, { id: "pickup", name: "自取", base: 0, enabled: true }],
    rules: [{ name: "離島加收", enabled: true, when: { regions: ["澎湖縣"], methods: ["home"] }, effect: { type: "add", amount: 150 } }],
  };
  it("is needed only where the fee depends on it", () => {
    expect([regionNeeded(config, "home"), regionNeeded(config, "pickup")]).toEqual([true, false]);
    config.rules[0].enabled = false;
    expect(regionNeeded(config, "home")).toBe(false);
  });
});

describe("the order just placed survives a reload of the tab", () => {
  const storage = () => {
    const map = new Map<string, string>();
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
  };
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("localStorage", storage());
    vi.stubGlobal("sessionStorage", storage());
    vi.stubGlobal("window", { localStorage, dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} });
  });

  it("comes back with its instructions, and remembers that it was reported", async () => {
    const store = await import("../extensions/shop/cart-store");
    expect(parsePlacedOrder(store.placedOrder())).toBeNull();
    const order = { orderNo: "SO1", email: "a@example.com", note: "轉帳完成後請回報匯款", instructions: [{ label: "帳號", value: "123" }], expiresAt: null };
    store.rememberPlacedOrder({ ...order, reported: true });
    store.clearCart();
    expect(parsePlacedOrder(store.placedOrder())).toEqual({ ...order, reported: true });
    for (const bad of [{}, { orderNo: "SO1" }, { ...order, instructions: [{ label: 1 }] }, "SO1", []]) expect(parsePlacedOrder(bad)).toBeNull();
  });

  it("new prices replace the old ones in the cart; quantities stay", async () => {
    const store = await import("../extensions/shop/cart-store");
    store.replaceCart(ITEMS);
    store.repriceCart([{ productId: "tea", name: "烏龍茶（新包裝）", unitPrice: 520 }]);
    expect(store.readCart()).toEqual([{ productId: "tea", name: "烏龍茶（新包裝）", unitPrice: 520, qty: 2 }, ITEMS[1]]);
  });
});
