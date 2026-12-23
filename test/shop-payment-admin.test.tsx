import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { renderToStaticMarkup } from "react-dom/server";

// 對帳佇列的分頁(等待匯款在 SQL 就只挑匯款訂單),與訂單頁上「付款需要處理」那一區。真 D1。

// 這個站是中文的(下面比對的是中文字)。
vi.mock("@/lib/i18n/server", async (importOriginal) => ({ ...(await importOriginal<object>()), getLocale: async () => "zh-Hant" }));
vi.mock("@/lib/cf", () => ({ getEnv: () => env, getDB: () => (env as { DB: unknown }).DB }));
vi.mock("@/lib/settings", () => ({
  getSetting: async (key: string, fallback?: unknown) => (key === "ext.shop.transferProvider" ? "banktransfer" : fallback),
}));
const access = vi.hoisted(() => ({ canEdit: true, transfer: ["banktransfer"] }));
vi.mock("@/lib/access-guards", () => ({ canEditCurrentPage: async () => access.canEdit }));
vi.mock("../extensions/shop/shop-providers", async (importOriginal) => ({
  loadTransferProviders: async () => access.transfer,
  real: (await importOriginal<typeof import("../extensions/shop/shop-providers")>()).loadTransferProviders,
  loadTransferReportSpec: async () => ({ ask: "reference", reference: { label: "帳號末五碼", digits: 5 } }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));

import { ShopVerifyPage } from "../extensions/shop/admin-verify";
import { sendAsNew } from "../extensions/shop/checkout-request";
import { shopMigrations } from "../extensions/shop/schema";
import { PaymentIssueList, loadPaymentIssues } from "../src/ext/commerce-kit/payment-issues-admin";

const d1 = () => (env as unknown as { DB: D1Database }).DB;
async function seed(prefix: string, n: number, provider: string, status = "pending_payment", at = 1000) {
  await d1().batch(
    Array.from({ length: n }, (_, i) =>
      d1()
        .prepare("INSERT INTO ext_shop_orders (order_no, status, lines, subtotal, total, payment_provider, customer_name, customer_email, created_at, updated_at) VALUES (?, ?, '[]', 1, 1, ?, 'a', 'a@example.com', ?, 1)")
        .bind(`${prefix}${String(i).padStart(3, "0")}`, status, provider, at + i),
    ),
  );
}
const verifyPage = async (searchParams?: Record<string, string>) => renderToStaticMarkup(await ShopVerifyPage({ searchParams }));

beforeAll(async () => {
  for (const { sql } of shopMigrations) {
    for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) await d1().prepare(statement).run();
  }
});
beforeEach(async () => {
  await d1().prepare("DELETE FROM ext_shop_orders").run();
  access.canEdit = true;
  access.transfer = ["banktransfer"];
});

describe("transfer verification page", () => {
  it("a waiting transfer stays visible under any number of newer abandoned card orders", async () => {
    await seed("TR", 1, "banktransfer");
    await seed("CARD", 120, "newebpay", "pending_payment", 5000);
    const html = await verifyPage();
    expect(html).toContain("TR000");
    expect(html).not.toContain("CARD");
    expect(html).not.toContain("頁</span>");
  });

  it("more than a page: says how many, and every order is on one of the pages", async () => {
    await seed("TR", 120, "banktransfer");
    await seed("RP", 60, "banktransfer", "awaiting_verify");
    const first = await verifyPage();
    expect(first).toContain("共 120 筆，第 1／3 頁");
    expect(first).toContain("共 60 筆，第 1／2 頁");
    expect(first).toContain('href="/admin/ext/shop/verify?reported=1&amp;waiting=2"');
    const seen = new Set<string>();
    for (const waiting of ["1", "2", "3"]) for (const [no] of (await verifyPage({ waiting })).matchAll(/TR\d{3}/g)) seen.add(no);
    expect(seen.size).toBe(120);
    // 頁碼超過(處理掉了幾筆)或不是數字:停在有東西的那一頁。
    expect(await verifyPage({ waiting: "99" })).toContain("第 3／3 頁");
    expect(await verifyPage({ waiting: "-1" })).toContain("第 1／3 頁");
  });
});

describe("the shop changed its transfer method", () => {
  it("orders waiting on the old one are still in the queue", async () => {
    await seed("OLD", 1, "banktransfer");
    await seed("NEW", 1, "otherbank");
    await seed("CARD", 1, "newebpay");
    access.transfer = ["otherbank", "banktransfer"];
    const html = await verifyPage();
    expect([html.includes("OLD000"), html.includes("NEW000"), html.includes("CARD000")]).toEqual([true, true, false]);
    access.transfer = [];
    expect(await verifyPage()).not.toContain("000</span>");
  });

  it("the methods counted as transfers: the chosen one and every manual provider that is on", async () => {
    const providers = await import("../extensions/shop/shop-providers") as unknown as { real: (registry: unknown) => Promise<string[]> };
    const manual = { createCheckout: async () => null, settleManual: async () => null };
    const impls: Record<string, unknown> = { newebpay: { createCheckout: async () => null }, oldbank: manual, banktransfer: manual };
    const registry = { list: () => Object.keys(impls).map((id) => ({ id })), getById: (_c: string, id: string) => impls[id] ?? null };
    expect(await providers.real(registry)).toEqual(["banktransfer", "oldbank"]);
  });
});

describe("payments that need the owner", () => {
  it("says what happened and offers the two ways out; view-only roles get no buttons; nothing to do draws nothing", async () => {
    expect(renderToStaticMarkup(<PaymentIssueList {...(await loadPaymentIssues("ext_shop_orders"))} />)).toBe("");
    await seed("SO", 1, "newebpay", "cancelled");
    await d1()
      .prepare("UPDATE ext_shop_orders SET payment_issue = 'cancelled', payment_issue_log = ?")
      .bind(JSON.stringify([{ kind: "payment", key: "first", providerId: "newebpay", tradeNo: "T9", at: 1 }]))
      .run();
    const issues = await loadPaymentIssues("ext_shop_orders");
    const html = renderToStaticMarkup(<PaymentIssueList {...issues} actionsEndpoint="/api/ext/shop" />);
    for (const text of ["付款需要處理（1）", "SO000", "取消後收到付款", "T9", "重新成立訂單", "標記已退款"]) expect(html).toContain(text);
    expect(renderToStaticMarkup(<PaymentIssueList {...issues} />)).not.toContain("<button");
  });
});

describe("when the checkout page sends a refused request as a new order", () => {
  it("the shop's own checkout: only when the server says the old request is spent", () => {
    const own = (error: string) => sendAsNew(error, { managed: false, replay: true });
    expect([own("request_used"), own("order_closed")]).toEqual([true, true]);
    expect(["order_already_paid", "rate_limited", "not_available", "promo_invalid"].map(own)).toEqual([false, false, false, false]);
  });
  it("an order-management plugin: as before, any refusal of a replay and nothing else", () => {
    expect(sendAsNew("anything", { managed: true, replay: true })).toBe(true);
    expect(sendAsNew("order_closed", { managed: true, replay: false })).toBe(false);
  });
});
