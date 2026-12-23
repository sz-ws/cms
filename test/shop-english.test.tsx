import { beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// 英文的站:商店、匯款與藍新的後台頁,和客人看到的購物車、結帳、匯款回報、退貨,一個中文字都沒有(shop 0.17.0)。
// 中文的字沒有變,由其他商店測試比對。真 D1。

vi.mock("@/lib/i18n/server", async (importOriginal) => ({ ...(await importOriginal<object>()), getLocale: async () => "en" }));
vi.mock("@/lib/cf", () => ({ getEnv: () => env, getDB: () => (env as { DB: unknown }).DB }));
vi.mock("@/lib/settings", () => ({
  getSetting: async (key: string, fallback?: unknown) => (key === "ext.shop.transferProvider" ? "banktransfer" : fallback),
  getSecret: async () => null,
}));
vi.mock("@/lib/auth", () => ({ requireAuth: async () => ({ id: "u1", role: "admin" }) }));
vi.mock("@/lib/access-guards", () => ({ canEditCurrentPage: async () => true }));
vi.mock("@/lib/access-api", () => ({ adminPageLevels: async () => ({ verify: "edit", returns: "edit" }) }));
vi.mock("../extensions/shop/shop-providers", async () => {
  const { DEFAULT_TRANSFER_REPORT_SPEC, localizedReportSpec } = await import("../src/ext/payment-kit/report-spec");
  return {
    loadTransferProviders: async () => ["banktransfer"],
    loadTransferReportSpec: async () => localizedReportSpec(DEFAULT_TRANSFER_REPORT_SPEC, "en"),
    loadCheckoutFieldLabels: async () => ({}),
    loadCheckoutFields: async () => [],
  };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {}, prefetch: () => {} }),
  usePathname: () => "/admin/ext/shop",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: ReactNode }) => createElement("a", { href }, children) }));

import { SiteLocaleProvider } from "../src/components/SiteLocaleProvider";
import { I18nProvider } from "../src/lib/i18n/I18nProvider";
import { getMessages } from "../src/lib/i18n";
import { say } from "../src/lib/i18n/localized";
import { DEFAULT_TRANSFER_REPORT_SPEC, checkTransferReport, localizedReportSpec, normalizeReportSpec } from "../src/ext/payment-kit/report-spec";
import { ShopOrdersPage } from "../extensions/shop/admin-orders";
import { ShopShippingPage } from "../extensions/shop/admin-shipping";
import { ShopVerifyPage } from "../extensions/shop/admin-verify";
import { CartView } from "../extensions/shop/CartView";
import { OrderSummary, PaymentMethods, PromoField, ShippingChoices, SignInFirst } from "../extensions/shop/CheckoutParts";
import { ManualResult } from "../extensions/shop/CheckoutResult";
import { CheckoutView } from "../extensions/shop/CheckoutView";
import { explainCheckoutError, explainProductError, explainPromoError } from "../extensions/shop/checkout-request";
import { ReturnRequestView } from "../extensions/shop/ReturnRequest";
import { explainReturnRequestError } from "../extensions/shop/return-request";
import { explainTransferReportError } from "../extensions/shop/transfer-report";
import { shopMigrations } from "../extensions/shop/schema";

const CJK = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
const t = say("en");
const d1 = () => (env as unknown as { DB: D1Database }).DB;
const visitor = (node: ReactNode) => renderToStaticMarkup(<SiteLocaleProvider locale="en">{node}</SiteLocaleProvider>);
const admin = (node: ReactNode) => renderToStaticMarkup(<I18nProvider locale="en" messages={getMessages("en")}>{node}</I18nProvider>);

beforeAll(async () => {
  for (const { sql } of shopMigrations) {
    for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) await d1().prepare(statement).run();
  }
  await d1().prepare("DELETE FROM ext_shop_orders").run();
  const statuses = ["pending_payment", "awaiting_verify", "paid", "shipped", "completed", "cancelled", "refunded"];
  await d1().batch(
    statuses.map((status, i) =>
      d1()
        .prepare("INSERT INTO ext_shop_orders (order_no, status, lines, subtotal, total, payment_provider, customer_name, customer_email, created_at, updated_at) VALUES (?, ?, '[]', 1, 1, 'banktransfer', 'Ann', 'ann@example.com', ?, 1)")
        .bind(`EN${i}`, status, 1000 + i),
    ),
  );
});

describe("admin pages on an English site", () => {
  it("orders, transfers to verify and shipping have no Chinese left", async () => {
    const orders = admin(await ShopOrdersPage({ params: {}, searchParams: {} }));
    expect(orders).toContain("EN0");
    expect(orders).toContain("Awaiting payment");
    expect(orders).not.toMatch(CJK);
    const verify = admin(await ShopVerifyPage());
    expect(verify).toContain("EN1");
    expect(verify).not.toMatch(CJK);
    // 縣市名是資料(店家可以改),照原樣。
    expect(admin(await ShopShippingPage()).replace(/[\u4e00-\u9fff]{2}[縣市]/g, "")).not.toMatch(CJK);
  });
});

describe("what customers see on an English site", () => {
  const money = (n: number) => `$${n}`;
  it("cart and checkout", () => {
    expect(visitor(<CartView />)).toContain("Your cart is empty.");
    expect(visitor(<CartView />)).not.toMatch(CJK);
    expect(visitor(<CheckoutView cardEnabled transferEnabled promoEnabled />)).not.toMatch(CJK);
    const promo = { code: "SPRING", label: "10% off", discount: 5, freeShipping: false };
    const shipping = { id: "post", name: "Post", fee: 60, applied: ["Free over $500", "Islands"] };
    const parts = visitor(
      <>
        <OrderSummary items={[{ productId: "p", name: "Tea", unitPrice: 50, qty: 1 }]} subtotal={50} promo={promo} shipping={shipping as never} shippingFee={60} total={105} money={money} />
        <SignInFirst signIn={<button type="button">Sign in</button>} />
        <ShippingChoices options={[shipping] as never} selectedId="post" onSelect={() => {}} money={money} />
        <PromoField promo={promo} input="" onInput={() => {}} onApply={() => {}} onRemove={() => {}} error={null} money={money} />
        <PaymentMethods cardEnabled transferEnabled method="card" onSelect={() => {}} />
      </>,
    );
    expect(parts).toContain("Shipping (Post)");
    expect(parts).toContain("Free over $500, Islands");
    expect(parts).not.toMatch(CJK);
  });

  it("transfer details with the report form, and returns", () => {
    const order = { orderNo: "SM1", instructions: [{ label: "Bank", value: "First" }], email: "ann@example.com", managed: false, asGuest: true, expiresAt: Date.UTC(2026, 9, 1) };
    const placed = visitor(<ManualResult order={order as never} asGuest managed={false} spec={localizedReportSpec(DEFAULT_TRANSFER_REPORT_SPEC, "en")} ordersHref="/orders" />);
    expect(placed).toContain("Last 5 digits");
    expect(placed).not.toMatch(CJK);
    const view = { open: true, deadline: Date.UTC(2026, 9, 15), lines: [{ productId: "p", name: "Tea", returnable: 2 }], returns: [] };
    const asking = visitor(
      <ReturnRequestView view={view as never} asking busy={false} error={null} notice={null} onAsk={() => {}} onCancel={() => {}} onSubmit={() => {}} />,
    );
    expect(asking).toContain("Up to 2");
    expect(asking).not.toMatch(CJK);
  });

  it("every reason a request can be refused", () => {
    for (const code of ["cart_changed", "invalid_input", "unknown_product", "total_changed", "rate_limited", "not_configured", "checkout_paused"]) {
      expect(explainCheckoutError(code, t)).not.toMatch(CJK);
      expect(explainCheckoutError(code)).toBeTruthy();
    }
    const cart = [{ productId: "p", name: "Tea", unitPrice: 1, qty: 1 }];
    expect(explainProductError("unknown_product", "p", cart, t)).toContain("“Tea”");
    expect(explainProductError("unknown_product", "p", cart)).toBe("「Tea」已下架，請回購物車移除後重試。");
    for (const reason of ["expired", "used_up", "min_subtotal", undefined]) expect(explainPromoError("promo_invalid", reason, t)).not.toMatch(CJK);
    for (const code of ["not_found", "rate_limited", "network", "???"]) {
      expect(explainReturnRequestError(code, t)).not.toMatch(CJK);
      expect(explainTransferReportError(code, undefined, t)).not.toMatch(CJK);
    }
  });

  it("the name of the reference follows the language only while the owner has not changed it", () => {
    expect(localizedReportSpec(DEFAULT_TRANSFER_REPORT_SPEC, "zh-Hant")).toEqual(DEFAULT_TRANSFER_REPORT_SPEC);
    const own = normalizeReportSpec({ ask: "reference", reference: { label: "Swift 參考碼", digits: 0 } });
    expect(localizedReportSpec(own, "en")).toEqual(own);
    const spec = localizedReportSpec(DEFAULT_TRANSFER_REPORT_SPEC, "en");
    const refused = checkTransferReport(spec, { reference: "12" }, "en");
    expect(JSON.stringify(refused)).not.toMatch(CJK);
  });
});
