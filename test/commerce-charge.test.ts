import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";

// 客人被收多少錢、訂單到不到得了下一步:真 D1、商店真的 migrations、真的銀行轉帳與藍新 provider、真的結算。

// 這個站是中文的(下面比對的是中文字)。
vi.mock("@/lib/i18n/server", async (importOriginal) => ({ ...(await importOriginal<object>()), getLocale: async () => "zh-Hant" }));
vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => undefined,
}));
vi.mock("@/lib/rate-limit", () => ({ hitRateLimit: async () => false }));
vi.mock("@/lib/settings", () => ({
  getSetting: async (_key: string, fallback?: unknown) => fallback,
  getPlainSetting: async (_key: string, fallback?: unknown) => fallback,
}));
vi.mock("@/lib/auth", () => ({ getSessionUser: async () => null, isFullAdmin: () => false }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));
vi.mock("next/headers", () => ({ headers: async () => { throw new Error("no request"); } }));
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("../extensions/banktransfer/admin-page", () => ({ BankTransferAdminPage: () => null }));
vi.mock("../extensions/newebpay/admin-page", () => ({ NewebPayAdminPage: () => null }));

import { banktransfer } from "../extensions/banktransfer";
import { newebpay } from "../extensions/newebpay";
import { encryptTradeInfo, tradeSha } from "../extensions/newebpay/crypto";
import { shopMigrations } from "../extensions/shop/schema";
import { db } from "../src/lib/db";
import * as kit from "../src/ext/commerce-kit";
import type { ShippingConfig } from "../src/ext/commerce-kit";
import { createReturnsEngine } from "../src/ext/commerce-kit/returns-engine";
import type { CallbackReceiver } from "../src/ext/capabilities";
import { HookBus } from "../src/ext/hooks";
import type { CoreServices } from "../src/ext/services";
import { SlotRegistry } from "../src/ext/slots";
import type { ApiCtx } from "../src/ext/types";

const d1 = () => (env as unknown as { DB: D1Database }).DB;
const deps = () => ({ db: db() });
const ORDERS = "ext_shop_orders";
const PROMOS = "ext_shop_promos";
const HASH_KEY = "k".repeat(32);
const HASH_IV = "i".repeat(16);

const SETTINGS = {
  "ext.banktransfer.bankName": "國泰世華銀行",
  "ext.banktransfer.accountNumber": "123456789012",
  "ext.banktransfer.accountName": "山海選物",
  "ext.newebpay.merchantId": "MS1",
  "ext.newebpay.hashKey": HASH_KEY,
  "ext.newebpay.hashIv": HASH_IV,
};
const settings: Record<string, unknown> = {};
const shopSettings = { card: "newebpay", transfer: "banktransfer" };
const catalog = new Map<string, { status: string; data: Record<string, unknown> }>();
let shipping: ShippingConfig | null = null;

function makeServices(): CoreServices {
  const hooks = new HookBus();
  hooks.register("shop", "payment:succeeded", (payload) => kit.markOrderPaid(deps(), ORDERS, payload));
  hooks.register("shop", "payment:repeated", (payload) => kit.reconcilePayment(deps(), ORDERS, payload));
  const services = {
    db: db(),
    hooks,
    slots: new SlotRegistry([]),
    settings: { get: async (key: string, fallback?: unknown) => settings[key] ?? fallback },
  } as unknown as CoreServices;
  const payment = new Map([...banktransfer.provides!, ...newebpay.provides!].map((p) => [p.id, p.create(services)]));
  const content = {
    get: async (_type: string, id: string) => {
      const entry = catalog.get(id);
      return entry ? { id, type: "catalog.product", slug: id, createdAt: 1, updatedAt: 1, ...entry } : null;
    },
  };
  Object.assign(services, {
    providers: {
      get: () => content,
      list: (capability: string) => (capability === "payment" ? [...payment].map(([id]) => ({ id, extId: id })) : []),
      getById: (capability: string, id: string) => (capability === "payment" ? (payment.get(id) ?? null) : null),
    },
  });
  return services;
}
let services: CoreServices;

const ctx = (email = "owner@test") =>
  ({ user: { id: "e1", email, name: "owner", role: "editor", avatarKey: null }, services }) as ApiCtx;
const post = (body: unknown) =>
  new Request("https://cms.test/x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
type Reply = { status: number; body: Record<string, unknown> & { orderNo: string } };
const reply = async (res: Response): Promise<Reply> => ({ status: res.status, body: (await res.json()) as Reply["body"] });

const checkoutHandler = kit.createCommerceCheckoutHandler({
  table: ORDERS,
  promoTable: PROMOS,
  resolveProvider: async (_ctx, method) => shopSettings[method],
  resolveShippingConfig: async () => shipping,
});
const resolveTransferProvider = async () => shopSettings.transfer;
const verifyHandler = kit.createTransferVerifyHandler({ table: ORDERS, resolveTransferProvider });
const reportHandler = kit.createTransferReportHandler({ table: ORDERS, resolveTransferProvider });
const statusHandler = kit.createOrderStatusHandler({ table: ORDERS, promoTable: PROMOS });

const BODY = { items: [{ productId: "tea", qty: 2 }], name: "王小明", email: "ming@example.com", method: "transfer" };
const checkout = async (over: Record<string, unknown> = {}) => reply(await checkoutHandler(post({ ...BODY, ...over }), {}, ctx()));
const verify = async (orderNo: string, approve = true, by?: string) => reply(await verifyHandler(post({ approve }), { orderNo }, ctx(by)));
const report = async (orderNo: string, over: Record<string, unknown> = {}) =>
  reply(await reportHandler(post({ orderNo, reference: "12345", email: BODY.email, ...over }), {}, ctx()));
const move = async (orderNo: string, to: string) => reply(await statusHandler(post({ to }), { orderNo }, ctx()));
const order = (orderNo: string) => kit.getOrder(deps(), ORDERS, orderNo);
const count = async (table: string) => (await d1().prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n;
const promo = (code: string, type: string, value: number, max: number | null = null) =>
  d1().prepare(`INSERT INTO ${PROMOS} (code, type, value, max_uses, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)`).bind(code, type, value, max).run();

/** 藍新的通知:和藍新一樣加密、簽章。key 可以換成別人的(偽造)。 */
async function newebpayNotice(result: Record<string, unknown>, status = "SUCCESS", key = HASH_KEY): Promise<string> {
  const info = await encryptTradeInfo(JSON.stringify({ Status: status, Result: result }), key, HASH_IV);
  return new URLSearchParams({ TradeInfo: info, TradeSha: await tradeSha(info, key, HASH_IV) }).toString();
}
/** 和 /api/callback/payment/newebpay 同一個順序:先驗、過了才處理。 */
async function notify(body: string): Promise<boolean> {
  const receiver = services.providers.getById<CallbackReceiver>("payment", "newebpay")!;
  if (!(await receiver.verifyCallback(body, new Headers()))) return false;
  await receiver.handleCallback(body, new Headers());
  return true;
}

beforeAll(async () => {
  for (const migration of [...shopMigrations, ...banktransfer.migrations!, ...newebpay.migrations!]) {
    for (const statement of migration.sql!.split(";").map((part) => part.trim()).filter(Boolean)) await d1().prepare(statement).run();
  }
});
beforeEach(async () => {
  for (const table of [ORDERS, PROMOS, "ext_banktransfer_orders", "ext_newebpay_orders"]) await d1().prepare(`DELETE FROM ${table}`).run();
  Object.assign(settings, SETTINGS);
  Object.assign(shopSettings, { card: "newebpay", transfer: "banktransfer" });
  shipping = null;
  catalog.clear();
  catalog.set("tea", { status: "published", data: { name: "高山烏龍茶", price: 480 } });
  services = makeServices();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("what is charged", () => {
  it("adds up: discount rounded down, never below zero, free shipping only touches shipping", async () => {
    shipping = { methods: [{ id: "home", name: "宅配", base: 100, enabled: true }], rules: [{ name: "滿千免運", enabled: true, when: { minSubtotal: 1000 }, effect: { type: "free" } }] };
    catalog.set("odd", { status: "published", data: { name: "明信片", price: 33 } });
    await promo("P15", "percent", 15);
    await promo("BIG", "flat", 9999);
    await promo("SHIP", "freeship", 0);
    const amounts = async (over: Record<string, unknown>) => (await checkout({ shippingMethodId: "home", ...over })).body.amounts;
    expect(await amounts({ items: [{ productId: "odd", qty: 3 }], promoCode: "p15" })).toEqual({ subtotal: 99, discount: 14, shipping: 100, total: 185 });
    // 免運門檻看折扣前的小計。
    expect(await amounts({ items: [{ productId: "tea", qty: 3 }], promoCode: "P15" })).toEqual({ subtotal: 1440, discount: 216, shipping: 0, total: 1224 });
    expect(await amounts({ promoCode: "BIG" })).toEqual({ subtotal: 960, discount: 960, shipping: 100, total: 100 });
    expect(await amounts({ promoCode: "SHIP" })).toEqual({ subtotal: 960, discount: 0, shipping: 0, total: 960 });
  });

  it("refuses what cannot be sold or paid, and leaves no order", async () => {
    catalog.set("draft", { status: "draft", data: { name: "草稿", price: 1 } });
    catalog.set("cents", { status: "published", data: { name: "小數", price: 19.9 } });
    catalog.set("minus", { status: "published", data: { name: "負的", price: -5 } });
    catalog.set("free", { status: "published", data: { name: "贈品", price: 0 } });
    catalog.set("huge", { status: "published", data: { name: "很貴", price: 99_999_999 } });
    const one = (productId: string, qty = 1) => checkout({ items: [{ productId, qty }] });
    expect((await one("gone")).body).toMatchObject({ ok: false, error: "unknown_product", productId: "gone" });
    expect((await one("draft")).body.error).toBe("unknown_product");
    expect((await one("cents")).body.error).toBe("unpriced_product");
    expect((await one("minus")).body.error).toBe("unpriced_product");
    expect((await one("free")).body.error).toBe("invalid_total");
    expect((await one("huge", 2)).body.error).toBe("invalid_total");
    for (const qty of [0, -1, 1.5, 100, "2", 1e21]) expect((await one("tea", qty as number)).status).toBe(400);
    expect((await checkout({ total: 1 })).status).toBe(400);
    expect((await checkout({ items: [{ productId: "tea", qty: 1, unitPrice: 1 }] })).status).toBe(400);
    expect(await count(ORDERS)).toBe(0);
  });

  it("the same product on several lines: every piece is charged and shipped, none dropped", async () => {
    const both = await checkout({ items: [{ productId: "tea", qty: 60 }, { productId: "tea", qty: 60 }] });
    expect(both.status === 400 || (await order(both.body.orderNo))?.lines[0].qty === 120).toBe(true);
  });

  it("the last uses of a promo under eight checkouts at once: exactly that many orders", async () => {
    await promo("LAST3", "flat", 100, 3);
    const all = await Promise.all(Array.from({ length: 8 }, (_, i) => checkout({ promoCode: "LAST3", name: `客人 ${i}` })));
    expect(all.filter((r) => r.status === 200)).toHaveLength(3);
    expect(all.filter((r) => r.status !== 200).every((r) => r.body.reason === "exhausted")).toBe(true);
    expect(await count(ORDERS)).toBe(3);
    expect(await count("ext_banktransfer_orders")).toBe(3);
  });

  it("the total moved since the page was drawn: asks again instead of charging a number nobody saw", async () => {
    catalog.set("tea", { status: "published", data: { name: "高山烏龍茶", price: 520 } });
    const stale = await checkout({ expectedTotal: 960 });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ ok: false, error: "total_changed", amounts: { total: 1040 }, lines: [{ productId: "tea", unitPrice: 520 }] });
    expect(await count(ORDERS)).toBe(0);
    expect((await checkout({ expectedTotal: 1040 })).status).toBe(200);
    expect((await checkout()).status).toBe(200); // 沒帶(舊的頁面、別的呼叫端)照舊
  });

  it("an area rule needs an area: no area, or a made-up one, is not a way around the surcharge", async () => {
    shipping = {
      methods: [{ id: "home", name: "宅配", base: 100, enabled: true }],
      rules: [{ name: "離島加收", enabled: true, when: { regions: ["澎湖縣"] }, effect: { type: "add", amount: 150 } }],
    };
    const to = (region?: string) => checkout({ shippingMethodId: "home", ...(region ? { region } : {}) });
    expect((await to()).body).toMatchObject({ ok: false, error: "invalid_region" });
    expect((await to("月球")).body.error).toBe("invalid_region");
    expect((await to("澎湖縣")).body.amounts).toMatchObject({ shipping: 250 });
    expect((await to("臺北市")).body.amounts).toMatchObject({ shipping: 100 });
    // 沒有看地區的規則:地區照舊不必填。
    shipping.rules[0].enabled = false;
    expect((await to()).status).toBe(200);
  });

  it("a long product name with an emoji at the cut still checks out, and a replay still works", async () => {
    catalog.set("gift", { status: "published", data: { name: `${"禮".repeat(46)}🎁${"盒".repeat(10)}`, price: 100 } });
    const requestId = crypto.randomUUID();
    const first = await checkout({ items: [{ productId: "gift", qty: 1 }], requestId });
    expect(first.body).toMatchObject({ ok: true });
    expect((await checkout({ items: [{ productId: "gift", qty: 1 }], requestId })).body.orderNo).toBe(first.body.orderNo);
  });

  it("two orders with the same number: the second fails whole, promo included", async () => {
    await promo("ONCE", "flat", 100, 5);
    const same = kit.createCommerceCheckoutHandler({ table: ORDERS, promoTable: PROMOS, resolveProvider: async () => "banktransfer", generateOrderNo: () => "SOSAME0001" });
    expect((await same(post({ ...BODY, promoCode: "ONCE" }), {}, ctx())).status).toBe(200);
    await expect(same(post({ ...BODY, promoCode: "ONCE", name: "別人" }), {}, ctx())).rejects.toThrow();
    expect((await order("SOSAME0001"))?.customerName).toBe("王小明");
    expect((await d1().prepare(`SELECT used FROM ${PROMOS}`).first<{ used: number }>())?.used).toBe(1);
  });
});

describe("card notices", () => {
  const card = async () => (await checkout({ method: "card" })).body.orderNo;
  const paid = (orderNo: string, over: Record<string, unknown> = {}) => ({ MerchantOrderNo: orderNo, TradeNo: "N1", PayTime: "2026-12-23 10:00:00", Amt: 960, ...over });

  it("forged, wrong amount, another order's number: nothing is paid", async () => {
    const orderNo = await card();
    expect(await notify(await newebpayNotice(paid(orderNo), "SUCCESS", "x".repeat(32)))).toBe(false);
    expect(await notify("TradeInfo=zz&TradeSha=00")).toBe(false);
    await notify(await newebpayNotice(paid(orderNo, { Amt: 1 })));
    await notify(await newebpayNotice(paid("SONOTHERE")));
    expect((await order(orderNo))?.status).toBe("pending_payment");
  });

  it("failed after paid, and paid after failed: the money wins either way", async () => {
    const orderNo = await card();
    await notify(await newebpayNotice(paid(orderNo, { PayTime: "" }), "MPG03009"));
    expect((await order(orderNo))?.status).toBe("pending_payment");
    await notify(await newebpayNotice(paid(orderNo)));
    await notify(await newebpayNotice(paid(orderNo), "MPG03009"));
    expect((await order(orderNo))?.status).toBe("paid");
  });

  it("a late notice does not move an order that is already shipped, completed or refunded", async () => {
    for (const steps of [["shipped"], ["shipped", "completed"], ["refunded"]]) {
      const orderNo = await card();
      await notify(await newebpayNotice(paid(orderNo)));
      for (const step of steps) expect((await move(orderNo, step)).status).toBe(200);
      await notify(await newebpayNotice(paid(orderNo)));
      expect((await order(orderNo))?.status).toBe(steps.at(-1));
      expect((await order(orderNo))?.paymentIssue).toBeNull();
    }
  });
});

describe("a bank transfer order", () => {
  const place = async () => (await checkout()).body.orderNo;

  it("the shop changes its transfer method: orders placed before can still be confirmed; with none set it is refused, not lost", async () => {
    const [a, b] = [await place(), await place()];
    shopSettings.transfer = "";
    expect((await verify(a)).status).toBe(503);
    expect((await order(a))?.status).toBe("pending_payment");
    shopSettings.transfer = "otherbank";
    expect((await verify(a)).body).toMatchObject({ ok: true, status: "paid" });
    await report(b);
    expect((await verify(b)).body).toMatchObject({ ok: true, status: "paid" });
  });

  it("a card order cannot be put in the transfer queue", async () => {
    const orderNo = (await checkout({ method: "card" })).body.orderNo;
    const res = await report(orderNo);
    expect(res.status).toBe(409);
    expect((await order(orderNo))?.status).toBe("pending_payment");
  });

  it("two people on one order: one approves while the other sends it back; the money is kept and nobody is told a wrong thing", async () => {
    for (let i = 0; i < 5; i++) {
      const orderNo = await place();
      await report(orderNo);
      const [yes, no] = await Promise.all([verify(orderNo, true, "a@test"), verify(orderNo, false, "b@test")]);
      expect((await order(orderNo))?.status).toBe("paid");
      expect(yes.body).toMatchObject({ ok: true });
      // 沒退成的那一個不能回 200。
      expect(no.body.ok === true ? no.status === 200 : no.status === 409).toBe(true);
    }
  });

  it("sent back after someone else confirmed it: refused with 409", async () => {
    const orderNo = await place();
    await report(orderNo);
    await verify(orderNo);
    expect((await verify(orderNo, false)).status).toBe(409);
    expect((await verify(orderNo)).status).toBe(409);
  });

  it("two people confirm at once: one note, one payment", async () => {
    const orderNo = await place();
    await report(orderNo);
    const both = await Promise.all([verify(orderNo, true, "a@test"), verify(orderNo, true, "b@test")]);
    expect(both.some((r) => r.status === 200)).toBe(true);
    expect((await order(orderNo))?.note?.split("\n").filter((line) => line.startsWith("核可"))).toHaveLength(1);
  });

  it("every step of the order, allowed and refused", async () => {
    const to = ["shipped", "completed", "cancelled", "refunded"] as const;
    const allowed: Record<string, readonly string[]> = kit.ORDER_TRANSITIONS;
    for (const from of kit.ORDER_STATUSES) {
      for (const next of to) {
        const orderNo = await place();
        await d1().prepare(`UPDATE ${ORDERS} SET status = ? WHERE order_no = ?`).bind(from, orderNo).run();
        const res = await move(orderNo, next);
        expect([from, next, res.status]).toEqual([from, next, allowed[from].includes(next) ? 200 : 409]);
        expect((await order(orderNo))?.status).toBe(allowed[from].includes(next) ? next : from);
      }
    }
    expect((await move("SONOTHERE", "shipped")).status).toBe(409);
  });

  it("someone else's email, or a made-up number: the same 404", async () => {
    const orderNo = await place();
    const [theirs, missing] = [await report(orderNo, { email: "x@example.com" }), await report("SONOTHERE1")];
    expect(theirs).toEqual(missing);
    expect(theirs.status).toBe(404);
  });
});

describe("sending goods and money back", () => {
  const actor = { id: "u1", name: "店長" };
  const returns = () => createReturnsEngine(d1(), { ordersTable: ORDERS, prefix: "ext_shop_return" });

  async function shippedOrder() {
    await promo("HALF", "percent", 50, 5);
    const { body } = await checkout({ promoCode: "HALF", items: [{ productId: "tea", qty: 3 }] });
    await verify(body.orderNo);
    await move(body.orderNo, "shipped");
    return body.orderNo;
  }

  it("two staff refund two returns at once: never more than was paid, and the order and promo use stay as they were", async () => {
    const orderNo = await shippedOrder();
    expect((await order(orderNo))?.amounts.total).toBe(720);
    const made = [];
    for (let i = 0; i < 3; i++) made.push(await returns().create(actor, { orderNo, lines: [{ productId: "tea", qty: 1 }], reason: "defective", requestedAmount: 480 }));
    for (const r of made) await returns().transition(actor, r.returnNo, { to: "approved" });
    const done = await Promise.allSettled(made.map((r) => returns().transition(actor, r.returnNo, { to: "refunded", refund: { amount: 480, method: "cash" } })));
    expect(done.filter((d) => d.status === "fulfilled")).toHaveLength(1);
    expect((await returns().lookupOrder(orderNo))?.refunded).toBe(480);
    expect((await order(orderNo))?.status).toBe("shipped");
    expect((await d1().prepare(`SELECT used FROM ${PROMOS} WHERE code = 'HALF'`).first<{ used: number }>())?.used).toBe(1);
  });

  it("a refund pressed twice is one refund; the second amount does not replace the first", async () => {
    const orderNo = await shippedOrder();
    const r = await returns().create(actor, { orderNo, lines: [{ productId: "tea", qty: 1 }], reason: "other", requestedAmount: 240 });
    await returns().transition(actor, r.returnNo, { to: "approved" });
    await Promise.allSettled([240, 100].map((amount) => returns().transition(actor, r.returnNo, { to: "refunded", refund: { amount, method: "cash" } })));
    const after = await returns().lookupOrder(orderNo);
    const kept = (await returns().get(r.returnNo))?.refund?.amount;
    expect([240, 100]).toContain(kept);
    expect(after?.refunded).toBe(kept);
  });

  it("an order that never left cannot be returned; one marked refunded cannot be shipped", async () => {
    const { body } = await checkout();
    await expect(returns().create(actor, { orderNo: body.orderNo, lines: [{ productId: "tea", qty: 1 }], reason: "other", requestedAmount: 1 })).rejects.toMatchObject({ code: "order_not_returnable" });
    await verify(body.orderNo);
    await move(body.orderNo, "refunded");
    expect((await move(body.orderNo, "shipped")).status).toBe(409);
  });
});
