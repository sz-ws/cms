import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// 訂單頁:超過一頁的訂單到得了。真 D1。等最久的那幾張在最後一頁,列不出來就是漏寄。

// 這個站是中文的(下面比對的是中文字)。
vi.mock("@/lib/i18n/server", async (importOriginal) => ({ ...(await importOriginal<object>()), getLocale: async () => "zh-Hant" }));
vi.mock("@/lib/cf", () => ({ getEnv: () => env, getDB: () => (env as { DB: unknown }).DB }));
vi.mock("@/lib/settings", () => ({ getSetting: async (_key: string, fallback?: unknown) => fallback }));
vi.mock("@/lib/auth", () => ({ requireAuth: async () => ({ id: "u1", role: "admin" }) }));
vi.mock("@/lib/access-guards", () => ({ canEditCurrentPage: async () => true }));
vi.mock("@/lib/access-api", () => ({ adminPageLevels: async () => ({ verify: "edit", returns: "none" }) }));
vi.mock("../extensions/shop/shop-providers", () => ({
  loadTransferProviders: async () => ["banktransfer"],
  loadTransferReportSpec: async () => ({ ask: "reference", reference: { label: "帳號末五碼", digits: 5 } }),
  loadCheckoutFieldLabels: async () => ({}),
  loadCheckoutFields: async () => [],
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {}, prefetch: () => {} }),
  usePathname: () => "/admin/ext/shop",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: ReactNode }) => createElement("a", { href }, children) }));

import { I18nProvider } from "../src/lib/i18n/I18nProvider";
import { getMessages } from "../src/lib/i18n";
import { ShopOrdersPage } from "../extensions/shop/admin-orders";
import { shopMigrations } from "../extensions/shop/schema";

const d1 = () => (env as unknown as { DB: D1Database }).DB;
const seed = (prefix: string, n: number, status: string, provider = "banktransfer") =>
  d1().batch(
    Array.from({ length: n }, (_, i) =>
      d1()
        .prepare("INSERT INTO ext_shop_orders (order_no, status, lines, subtotal, total, payment_provider, customer_name, customer_email, created_at, updated_at) VALUES (?, ?, '[]', 1, 1, ?, '王小明', 'a@example.com', ?, 1)")
        .bind(`${prefix}${String(i).padStart(3, "0")}`, status, provider, 1000 + i),
    ),
  );
const page = async (searchParams: Record<string, string> = {}) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: "zh-Hant", messages: getMessages("zh-Hant") }, await ShopOrdersPage({ params: {}, searchParams })));
const rows = (html: string) => [...html.matchAll(/data-order-no="([^"]+)"/g)].map(([, no]) => no);

beforeAll(async () => {
  for (const { sql } of shopMigrations) {
    for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) await d1().prepare(statement).run();
  }
});
beforeEach(async () => {
  await d1().prepare("DELETE FROM ext_shop_orders").run();
});

describe("more orders than fit on one page", () => {
  it("every paid order can be reached, the one waiting longest too", async () => {
    await seed("PD", 130, "paid");
    await seed("CX", 5, "cancelled");
    const first = await page({ status: "paid" });
    expect(rows(first)).toHaveLength(100);
    expect(first).toContain("共 130 筆，第 1／2 頁");
    expect(first).toContain('href="/admin/ext/shop?status=paid&amp;page=2"');
    const second = rows(await page({ status: "paid", page: "2" }));
    expect(second).toHaveLength(30);
    expect(second).toContain("PD000");
    // 處理掉幾筆之後頁數變少、或頁碼不像樣:停在有東西的那一頁。
    expect(rows(await page({ status: "paid", page: "9" }))).toEqual(second);
    expect(rows(await page({ status: "paid", page: "-1" }))).toHaveLength(100);
  });

  it("a search says how many match and keeps its words on the next page", async () => {
    await seed("PD", 130, "paid");
    const html = await page({ q: "王小明" });
    expect(html).toContain("符合搜尋條件 130 筆");
    expect(html).toMatch(/href="\/admin\/ext\/shop\?q=[^"]+&amp;page=2"/);
  });

  it("one page: no page links; a filter with nothing in it does not say the shop has no orders", async () => {
    await seed("PD", 3, "paid");
    expect(await page()).not.toContain("頁</span>");
    const html = await page({ status: "refunded" });
    expect(html).not.toContain("尚無訂單");
    expect(html).toContain("沒有符合的訂單");
    expect(html).toContain("全部 3");
  });

  it("names the payment method as people do: transfers are 匯款, others keep their id", async () => {
    await seed("TR", 1, "paid");
    expect(await page()).toContain(">匯款</td>");
    await seed("CA", 1, "paid", "newebpay");
    expect(await page()).toContain("newebpay");
  });
});
