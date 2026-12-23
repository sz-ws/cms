import { describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// 訂單明細(OrderDetailSheet)、出貨單與揀貨清單(packing.ts、OrderPacking)。

vi.mock("next/link", () => ({
  default: ({ children, href, className }: { children: ReactNode; href: string; className?: string }) =>
    createElement("a", { href, className }, children),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/auth", () => ({ requireAuth: async () => ({ id: "u1", role: "admin" }) }));
vi.mock("@/lib/settings", () => ({ getSetting: async (_key: string, fallback: unknown) => fallback }));
vi.mock("@/lib/db", () => ({ db: () => ({}) }));
vi.mock("@/lib/cf", () => ({ getDB: () => ({}) }));

import { I18nProvider } from "../src/lib/i18n/I18nProvider";
import { getMessages } from "../src/lib/i18n";
import { ORDER_STATUS_LABEL } from "../src/ext/commerce-kit/admin";
import { OrderDetail } from "../src/ext/commerce-kit/OrderDetailSheet";
import { OrderPacking } from "../src/ext/commerce-kit/OrderPacking";
import { MAX_PACK_ORDERS, noteTrail, packBatch, packHref, parsePackParam, pickList, shipTo } from "../src/ext/commerce-kit/packing";
import { ORDER_STATUSES, type CommerceOrder } from "../src/ext/commerce-kit/types";

const html = (node: ReactNode, locale: "en" | "zh-Hant" = "zh-Hant") =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, messages: getMessages(locale) }, node));

const order = (orderNo: string, over: Partial<CommerceOrder> = {}): CommerceOrder => ({
  orderNo,
  status: "paid",
  lines: [{ productId: "p1", name: "茶葉", unitPrice: 480, qty: 2 }],
  amounts: { subtotal: 960, discount: 96, shipping: 100, total: 964 },
  paymentProvider: "banktransfer",
  customerName: "林怡君",
  customerEmail: "yijun@example.com",
  customerPhone: "0912-345-678",
  shipAddress: "信義區松仁路 100 號",
  region: "台北市",
  shippingMethod: "宅配",
  promoCode: "VIP10",
  transferReference: "48213",
  transferPayer: "林小姐",
  transferLast5: "48213",
  transferReportedAt: 1_700_000_000_000,
  meta: { "gift.note": "生日快樂" },
  note: "客人回報匯款\n核可入帳 — by owner@example.com",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  ...over,
});

const labels = { meta: { "gift.note": "賀卡內容" }, reference: "帳號末五碼", transferProvider: "banktransfer" };

describe("order detail", () => {
  it("shows contact, address, delivery, every line, amounts, promo, payment, transfer report and the notes trail", () => {
    const out = html(createElement(OrderDetail, { order: order("SO1"), labels }));
    for (const text of [
      "林怡君", "0912-345-678", "台北市 信義區松仁路 100 號", "宅配", "yijun@example.com", "茶葉", "960", "VIP10", "96", "100", "964",
      "匯款", "帳號末五碼", "48213", "林小姐", "賀卡內容", "生日快樂", "客人回報匯款", "核可入帳 — by owner@example.com",
    ]) expect(out).toContain(text);
    // 電話與地址各一顆複製。
    expect(out.match(/>複製</g)).toHaveLength(2);
  });

  it("says so when phone and address were not given, and offers nothing to copy", () => {
    const out = html(createElement(OrderDetail, { order: order("SO1", { customerPhone: null, shipAddress: null, region: null }), labels }));
    expect(out).toContain("沒有填");
    expect(out).not.toContain(">複製<");
  });

  it("renders whatever the buyer typed as text", () => {
    const evil = "<img src=x onerror=alert(1)>";
    const bad = order("SO1", { customerName: evil, shipAddress: evil, note: evil, meta: { [evil]: evil }, lines: [{ productId: "p", name: evil, unitPrice: 1, qty: 1 }] });
    const detail = html(createElement(OrderDetail, { order: bad, labels }));
    const slip = html(createElement(OrderPacking, { batch: packBatch(["SO1"], [bad]), shopName: evil, ordersPage: "/o" }));
    for (const out of [detail, slip]) {
      expect(out).not.toContain("<img");
      expect(out).toContain("&lt;img src=x");
    }
  });

  it("names statuses as the orders table does", () => {
    const zh = getMessages("zh-Hant") as Record<string, string>;
    for (const status of ORDER_STATUSES) expect(zh[`orders.status.${status}`]).toBe(ORDER_STATUS_LABEL[status]);
  });
});

describe("packing rules", () => {
  it("reads ?pack= without duplicates or junk, up to the limit, and round-trips with packHref", () => {
    expect(parsePackParam("A1, A1,B2,,<x>,'; DROP")).toEqual(["A1", "B2"]);
    expect(parsePackParam(undefined)).toEqual([]);
    const many = Array.from({ length: MAX_PACK_ORDERS + 5 }, (_, i) => `N${i}`);
    expect(parsePackParam(many.join(","))).toHaveLength(MAX_PACK_ORDERS);
    const href = packHref("/admin/ext/shop", ["A1", "B2"]);
    expect(parsePackParam(new URLSearchParams(href.split("?")[1]).get("pack") ?? "")).toEqual(["A1", "B2"]);
  });

  it("packs paid orders only, in the order asked, and lists the rest", () => {
    const batch = packBatch(["B", "GONE", "S", "A"], [order("A"), order("S", { status: "shipped" }), order("B")]);
    expect(batch.orders.map((o) => o.orderNo)).toEqual(["B", "A"]);
    expect(batch.skipped.map((o) => o.orderNo)).toEqual(["S"]);
    expect(batch.missing).toEqual(["GONE"]);
  });

  it("adds up the same product across orders and leaves the orders alone", () => {
    const line = (productId: string, name: string, qty: number) => ({ productId, name, unitPrice: 1, qty });
    const a = order("A", { lines: [line("p1", "茶葉", 2), line("p2", "杯子", 1)] });
    const b = order("B", { lines: [line("p1", "茶葉", 5), line("p1", "茶葉(舊包裝)", 1)] });
    expect(pickList([a, b])).toEqual([
      { productId: "p1", name: "茶葉", qty: 7 },
      { productId: "p2", name: "杯子", qty: 1 },
      { productId: "p1", name: "茶葉(舊包裝)", qty: 1 },
    ].sort((x, y) => y.qty - x.qty || x.name.localeCompare(y.name)));
    expect(a.lines[0].qty).toBe(2);
  });

  it("writes region and address once, and splits the notes trail by line", () => {
    expect(shipTo({ region: "台北市", shipAddress: "松仁路 1 號" })).toBe("台北市 松仁路 1 號");
    expect(shipTo({ region: "台北市", shipAddress: "台北市松仁路 1 號" })).toBe("台北市松仁路 1 號");
    expect(shipTo({ region: null, shipAddress: null })).toBe("");
    expect(noteTrail("a\n\n b ")).toEqual(["a", "b"]);
    expect(noteTrail(null)).toEqual([]);
  });
});

describe("packing page", () => {
  const field = { name: "gift.note", label: "賀卡內容", input: "text" } as never;

  it("prints a pick list and one slip per order, without amounts or internal notes", () => {
    const batch = packBatch(["A", "B"], [order("A"), order("B")]);
    const out = html(createElement(OrderPacking, { batch, shopName: "山海選物", fields: [field], ordersPage: "/admin/ext/shop" }));
    const sheet = out.slice(out.indexOf('data-print-sheet=""'));
    expect(sheet.match(/<section/g)).toHaveLength(3);
    expect(sheet).toContain("揀貨清單");
    expect(sheet).toContain("賀卡內容");
    expect(sheet).toContain("台北市 信義區松仁路 100 號");
    expect(sheet).not.toContain("核可入帳");
    expect(sheet).not.toContain("964");
  });

  it("names the orders it left out", () => {
    const batch = packBatch(["S", "GONE"], [order("S", { status: "shipped" })]);
    const out = html(createElement(OrderPacking, { batch, shopName: "x", ordersPage: "/o" }), "en");
    expect(out).toContain("S (Shipped)");
    expect(out).toContain("Not found: GONE");
    expect(out).toContain("None of these orders is waiting to be packed.");
    expect(out).not.toContain('data-print-sheet=""');
  });
});
