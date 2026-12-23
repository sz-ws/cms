import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";

// 訂單和錢對得起來(shop migration 0008):同一次送出只成立一筆訂單、取消只還一次優惠碼、取消後才付款與重複付款看得到、
// 付款成立但訂單沒跟上時補得回來。真 D1、商店真的 migrations、真的 payment-kit 結算;金流是假的 adapter。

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
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));
// 只要商店的宣告(hook、API、job、AI 工具),頁面換成空元件(同 promo-link.test.ts)。
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("../extensions/shop/public-pages", () => ({ ShopCartPage: () => null, ShopCheckoutPage: () => null }));
vi.mock("../extensions/shop/admin-promos", () => ({ ShopPromosPage: () => null }));
vi.mock("../extensions/shop/admin-orders", () => ({ ShopOrdersPage: () => null }));
vi.mock("../extensions/shop/admin-verify", () => ({ ShopVerifyPage: () => null }));
vi.mock("../extensions/shop/admin-returns", () => ({ ShopReturnsPage: () => null }));
vi.mock("../extensions/shop/admin-shipping", () => ({ ShopShippingPage: () => null }));
vi.mock("../extensions/shop/promo-link-widget", () => ({ PromoLinkWidget: () => null }));
vi.mock("next/headers", () => ({ headers: async () => { throw new Error("no request"); } }));

// 接手訂單的插件 "mgr":可以開、可以關。
const world = vi.hoisted(() => ({ managerOn: false, managerCalls: [] as string[] }));
vi.mock("@/ext/loader", () => {
  const manager = {
    transition: async (orderNo: string, to: string) => {
      world.managerCalls.push(`${orderNo}:${to}`);
      return false;
    },
  };
  const ext = { id: "mgr", name: "訂單管理", version: "1.0.0", coreApi: "*", provides: [{ capability: "commerce:orders", id: "ext_shop_orders", create: () => manager }] };
  return {
    getExtRuntime: async () => ({ all: [ext], enabled: world.managerOn ? [ext] : [], byId: (id: string) => (world.managerOn && id === "mgr" ? ext : undefined) }),
  };
});
vi.mock("@/ext/services", () => ({
  buildProviderRegistry: (rt: { enabled: { provides: { create: () => unknown }[] }[] }) => ({ getById: () => rt.enabled[0]?.provides[0].create() ?? null }),
}));

import { shop } from "../extensions/shop";
import { shopMigrations } from "../extensions/shop/schema";
import { db } from "../src/lib/db";
import type { CheckoutRequest } from "../src/ext/capabilities";
import { invokeAgentTool, type AgentToolCtx } from "../src/ext/agent-tools";
import * as kit from "../src/ext/commerce-kit";
import { HookBus } from "../src/ext/hooks";
import { createPaymentProvider } from "../src/ext/payment-kit";
import type { CoreServices } from "../src/ext/services";
import { SlotRegistry } from "../src/ext/slots";
import type { ApiCtx } from "../src/ext/types";

const d1 = () => (env as unknown as { DB: D1Database }).DB;
const deps = () => ({ db: db() });
const ORDERS = "ext_shop_orders";
const PROMOS = "ext_shop_promos";
const PAY = "ext_fakegw_orders";

const price = { value: 300 };
const gateway = {
  ready: true,
  sessions: [] as CheckoutRequest[],
  fail: false as boolean | (() => Promise<boolean>),
};
let hookFailures = 0;
/** 讀商品時等到幾個請求都到了才放行:兩個請求都已經查過「這個編號還沒有訂單」。 */
let barrier: { size: number; waiting: (() => void)[] } | null = null;

function makeServices(): CoreServices {
  const hooks = new HookBus();
  // 商店真的 hook 綁定;payment:succeeded 可以先失敗幾次。
  hooks.register("shop", "payment:succeeded", async (payload) => {
    if (hookFailures > 0) {
      hookFailures--;
      throw new Error("D1_ERROR: transient");
    }
    await shop.hooks!["payment:succeeded"]!(payload);
  });
  hooks.register("shop", "payment:repeated", shop.hooks!["payment:repeated"]!);
  const content = {
    get: async (_type: string, id: string) => {
      if (barrier) {
        const mine = barrier;
        await new Promise<void>((resolve) => {
          mine.waiting.push(resolve);
          if (mine.waiting.length >= mine.size) mine.waiting.forEach((go) => go());
        });
      }
      return { id, type: "catalog.product", slug: id, status: "published", data: { name: "咖啡豆", price: price.value }, createdAt: 1, updatedAt: 1 };
    },
  };
  const services = {
    db: db(),
    hooks,
    slots: new SlotRegistry([]),
    providers: {
      get: () => content,
      list: () => [],
      getById: (capability: string, id: string) => (capability === "payment" && id === "fake" ? provider : null),
    },
  } as unknown as CoreServices;
  const provider = createPaymentProvider({
    services,
    providerId: "fake",
    table: PAY,
    mode: "notify",
    adapter: {
      checkReady: async () => (gateway.ready ? { ok: true } : { ok: false, error: "not_configured" }),
      buildCheckout: async (req) => {
        if (typeof gateway.fail === "function" ? await gateway.fail() : gateway.fail) return { ok: false, error: "gateway_down" };
        gateway.sessions.push(req);
        return { ok: true, kind: "redirect", url: `https://gw.example/${req.orderNo}` };
      },
      verifyCallback: async () => true,
      parseCallback: async (raw) => {
        const [orderNo, tradeNo] = raw.split("|");
        return { orderNo, succeeded: true, tradeNo, raw, event: {} };
      },
    },
  });
  callback = async (orderNo, tradeNo = "T1") => {
    await provider.handleCallback(`${orderNo}|${tradeNo}`, new Headers());
  };
  return services;
}
let services: CoreServices;
let callback: (orderNo: string, tradeNo?: string) => Promise<void>;

const ctx = () =>
  ({ user: { id: "e1", email: "owner@test", name: "owner", role: "editor", avatarKey: null }, services }) as ApiCtx;
const post = (body: unknown) =>
  new Request("https://cms.test/x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const checkoutHandler = kit.createCommerceCheckoutHandler({
  table: ORDERS,
  promoTable: PROMOS,
  resolveProvider: async () => "fake",
});
const statusHandler = kit.createOrderStatusHandler({ table: ORDERS, promoTable: PROMOS });

const REQUEST = "7b0e0c0e-3f51-4d0c-9d0a-0f4c8c1f2a10";
const BODY = { requestId: REQUEST, items: [{ productId: "p1", qty: 2 }], name: "王小明", email: "ming@example.com", address: "臺北市某路 1 號", method: "card" };

async function checkout(over: Record<string, unknown> = {}) {
  const res = await checkoutHandler(post({ ...BODY, ...over }), {}, ctx());
  return { status: res.status, body: (await res.json()) as Record<string, unknown> & { orderNo: string } };
}
const cancel = async (orderNo: string) => (await statusHandler(post({ to: "cancelled" }), { orderNo }, ctx())).status;
const order = (orderNo: string) => kit.getOrder(deps(), ORDERS, orderNo);
const count = async (table: string) => (await d1().prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n;
const used = async (code = "ONCE") => (await d1().prepare(`SELECT used FROM ${PROMOS} WHERE code = ?`).bind(code).first<{ used: number }>())?.used;
const setOrder = (orderNo: string, set: string) => d1().prepare(`UPDATE ${ORDERS} SET ${set} WHERE order_no = ?`).bind(orderNo).run();
async function promo(max: number | null = 1) {
  await d1().prepare(`INSERT INTO ${PROMOS} (code, type, value, max_uses, created_at, updated_at) VALUES ('ONCE', 'percent', 10, ?, 1, 1)`).bind(max).run();
}
const issueHandler = (orderNo: string, action: string) =>
  kit.createPaymentIssueHandler({ table: ORDERS, promoTable: PROMOS })(post({ action }), { orderNo }, ctx());
const later = () => Date.now() + 10 * 60_000;

beforeAll(async () => {
  for (const migration of shopMigrations) {
    for (const statement of migration.sql.split(";").map((part) => part.trim()).filter(Boolean)) await d1().prepare(statement).run();
  }
  await d1().prepare(`CREATE TABLE IF NOT EXISTS ${PAY} (order_no TEXT PRIMARY KEY, amount INTEGER NOT NULL, description TEXT NOT NULL, email TEXT, status TEXT NOT NULL DEFAULT 'pending', trade_no TEXT, payment_type TEXT, pay_time TEXT, raw_result TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`).run();
});
beforeEach(async () => {
  for (const table of [ORDERS, PROMOS, PAY]) await d1().prepare(`DELETE FROM ${table}`).run();
  Object.assign(gateway, { ready: true, sessions: [], fail: false });
  Object.assign(world, { managerOn: false, managerCalls: [] });
  price.value = 300;
  hookFailures = 0;
  barrier = null;
  services = makeServices();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("one checkout request is one order", () => {
  it("a replay returns the same order with a fresh payment session, at the price it was placed for", async () => {
    const first = await checkout();
    price.value = 999;
    const again = await checkout();
    expect(again.status).toBe(200);
    expect(again.body.orderNo).toBe(first.body.orderNo);
    expect(again.body.amounts).toEqual(first.body.amounts);
    expect(await count(ORDERS)).toBe(1);
    expect(await count(PAY)).toBe(1);
    expect(gateway.sessions).toHaveLength(2);
  });

  it("two at the same moment: one order, both get it", async () => {
    barrier = { size: 2, waiting: [] };
    const [a, b] = await Promise.all([checkout(), checkout()]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.orderNo).toBe(b.body.orderNo);
    expect(await count(ORDERS)).toBe(1);
    expect(await count(PAY)).toBe(1);
  });

  it("two at the same moment with a single-use promo: one order, one use, nobody is told it ran out", async () => {
    await promo();
    barrier = { size: 2, waiting: [] };
    const [a, b] = await Promise.all([checkout({ promoCode: "once" }), checkout({ promoCode: "once" })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.orderNo).toBe(b.body.orderNo);
    expect(await used()).toBe(1);
  });

  it("two different requests for the last promo use: one order, the other is refused and leaves nothing", async () => {
    await promo();
    barrier = { size: 2, waiting: [] };
    const results = await Promise.all([checkout({ promoCode: "ONCE" }), checkout({ promoCode: "ONCE", requestId: crypto.randomUUID() })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
    expect(results.find((r) => r.status === 422)?.body).toMatchObject({ error: "promo_invalid", reason: "exhausted" });
    expect(await count(ORDERS)).toBe(1);
    expect(await used()).toBe(1);
  });

  it("no requestId, or a new one: a new order each time", async () => {
    await checkout();
    await checkout({ requestId: crypto.randomUUID() });
    await checkout({ requestId: undefined });
    await checkout({ requestId: undefined });
    expect(await count(ORDERS)).toBe(4);
  });

  it("the same id with a changed cart, or from someone else: refused, and nothing about the order comes back", async () => {
    await checkout();
    for (const over of [{ items: [{ productId: "p1", qty: 3 }] }, { email: "thief@example.com" }, { name: "別人" }, { address: "別的地址" }]) {
      const { status, body } = await checkout(over);
      expect(status).toBe(409);
      expect(body).toEqual({ ok: false, error: "request_used" });
    }
    expect(await count(ORDERS)).toBe(1);
    expect(gateway.sessions).toHaveLength(1);
  });

  it("after it is paid: no second payment session, whatever happened to the order since", async () => {
    const { body } = await checkout();
    await callback(body.orderNo);
    for (const status of ["paid", "shipped", "completed"]) {
      await setOrder(body.orderNo, `status = '${status}'`);
      const again = await checkout();
      expect(again.status).toBe(409);
      expect(again.body).toEqual({ ok: false, error: "order_already_paid", orderNo: body.orderNo });
    }
    expect(gateway.sessions).toHaveLength(1);
    expect(await count(ORDERS)).toBe(1);
  });

  it("paid at the gateway but the order missed it: the replay repairs the order instead of asking for money again", async () => {
    const { body } = await checkout();
    hookFailures = 1;
    await callback(body.orderNo);
    expect((await order(body.orderNo))?.status).toBe("pending_payment");
    expect((await checkout()).body.error).toBe("order_already_paid");
    expect((await order(body.orderNo))?.status).toBe("paid");
  });

  it("after it is cancelled or refunded: closed, so the page sends it as a new order; paid after the cancel counts as paid", async () => {
    const { body } = await checkout();
    await cancel(body.orderNo);
    expect((await checkout()).body).toEqual({ ok: false, error: "order_closed" });
    await callback(body.orderNo);
    expect((await checkout()).body.error).toBe("order_already_paid");
    await setOrder(body.orderNo, "status = 'refunded'");
    expect((await checkout()).body.error).toBe("order_closed");
    expect(gateway.sessions).toHaveLength(1);
  });

  it("payment cannot start: no order, the promo use is back, and the same id works afterwards", async () => {
    await promo();
    gateway.ready = false;
    expect(await checkout({ promoCode: "ONCE" })).toMatchObject({ status: 422, body: { ok: false, error: "not_configured" } });
    gateway.ready = true;
    gateway.fail = true;
    expect(await checkout({ promoCode: "ONCE" })).toMatchObject({ status: 422, body: { ok: false, error: "gateway_down" } });
    expect([await count(ORDERS), await used()]).toEqual([0, 0]);
    gateway.fail = false;
    expect((await checkout({ promoCode: "ONCE" })).status).toBe(200);
    expect([await count(ORDERS), await used()]).toEqual([1, 1]);
  });

  it("the first attempt fails while a replay already handed out a payment page: the order stays", async () => {
    let calls = 0;
    let replay: Awaited<ReturnType<typeof checkout>> | undefined;
    gateway.fail = async () => {
      if (++calls > 1) return false;
      replay = await checkout();
      return true;
    };
    expect((await checkout()).status).toBe(422);
    expect(replay?.status).toBe(200);
    expect(await order(replay!.body.orderNo)).not.toBeNull();
  });
});

describe("cancelling gives the promo use back", () => {
  it("once, also when two cancels race", async () => {
    await promo(5);
    await d1().prepare(`UPDATE ${PROMOS} SET used = 3`).run();
    const { body } = await checkout({ promoCode: "ONCE" });
    expect(await used()).toBe(4);
    expect((await Promise.all([cancel(body.orderNo), cancel(body.orderNo), cancel(body.orderNo)])).sort()).toEqual([200, 409, 409]);
    expect(await cancel(body.orderNo)).toBe(409);
    expect(await used()).toBe(3);
  });

  it("not when the order was paid first, nor to a new code of the same name", async () => {
    await promo(5);
    const paid = await checkout({ promoCode: "ONCE" });
    await callback(paid.body.orderNo);
    expect(await cancel(paid.body.orderNo)).toBe(409);
    expect(await used()).toBe(1);

    const open = await checkout({ promoCode: "ONCE", requestId: crypto.randomUUID() });
    await d1().prepare(`UPDATE ${PROMOS} SET used = 1, created_at = ?`).bind(later()).run();
    expect(await cancel(open.body.orderNo)).toBe(200);
    expect(await used()).toBe(1);
  });

  it("an order another plugin manages is its own business", async () => {
    await promo(5);
    const { body } = await checkout({ promoCode: "ONCE" });
    await setOrder(body.orderNo, "managed_by = 'mgr'");
    world.managerOn = true;
    await cancel(body.orderNo);
    expect(world.managerCalls).toEqual([`${body.orderNo}:cancelled`]);
    expect([await used(), (await order(body.orderNo))?.status]).toEqual([1, "pending_payment"]);
  });
});

describe("money for a cancelled order", () => {
  async function paidAfterCancel(over: Record<string, unknown> = {}) {
    const { body } = await checkout(over);
    await cancel(body.orderNo);
    await callback(body.orderNo);
    return body.orderNo;
  }

  it("stays cancelled, is recorded once however often the gateway calls, and is listed for the owner", async () => {
    const orderNo = await paidAfterCancel();
    await callback(orderNo);
    await Promise.all([callback(orderNo), callback(orderNo)]);
    const now = await order(orderNo);
    expect(now?.status).toBe("cancelled");
    expect(now?.paymentIssue).toMatchObject({ kind: "cancelled", payments: [{ providerId: "fake", tradeNo: "T1" }] });
    expect(now?.note?.match(/訂單取消後收到付款（fake，交易序號 T1）/g)).toHaveLength(1);
    expect(await kit.countPaymentIssues(deps(), ORDERS)).toBe(1);
    expect((await kit.listPaymentIssues(deps(), ORDERS)).map((o) => o.orderNo)).toEqual([orderNo]);
  });

  it("cancel and payment at the same moment: paid, or cancelled with the payment on record — never silent", async () => {
    for (let i = 0; i < 6; i++) {
      const { body } = await checkout({ requestId: crypto.randomUUID() });
      await Promise.all(i % 2 ? [cancel(body.orderNo), callback(body.orderNo)] : [callback(body.orderNo), cancel(body.orderNo)]);
      const now = await order(body.orderNo);
      expect([now?.status, now?.paymentIssue?.kind ?? null]).toEqual(now?.status === "paid" ? ["paid", null] : ["cancelled", "cancelled"]);
    }
  });

  it("reopening is the owner's: once, to paid, and it takes the promo use again", async () => {
    await promo();
    const orderNo = await paidAfterCancel({ promoCode: "ONCE" });
    expect(await used()).toBe(0);
    const results = await Promise.all([issueHandler(orderNo, "reopen"), issueHandler(orderNo, "reopen"), issueHandler(orderNo, "refunded")]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const now = await order(orderNo);
    if (now?.status === "paid") expect(await used()).toBe(1);
    else expect([now?.status, await used()]).toEqual(["refunded", 0]);
    expect(now?.paymentIssue).toBeNull();
    expect(now?.note).toContain("by owner@test");
    await callback(orderNo);
    expect(await kit.countPaymentIssues(deps(), ORDERS)).toBe(0);
  });

  it("reopen in order: paid, promo use 1; an order cancelled before uses were given back does not count twice", async () => {
    await promo(5);
    const orderNo = await paidAfterCancel({ promoCode: "ONCE" });
    expect((await issueHandler(orderNo, "reopen")).status).toBe(200);
    expect([(await order(orderNo))?.status, await used()]).toEqual(["paid", 1]);

    const old = await checkout({ promoCode: "ONCE", requestId: crypto.randomUUID() });
    await setOrder(old.body.orderNo, "status = 'cancelled'");
    await callback(old.body.orderNo);
    expect((await issueHandler(old.body.orderNo, "reopen")).status).toBe(200);
    expect(await used()).toBe(2);
  });

  it("only an order with such a payment can be reopened or marked refunded", async () => {
    const { body } = await checkout();
    for (const action of ["reopen", "refunded", "handled"]) expect((await issueHandler(body.orderNo, action)).status).toBe(409);
    await cancel(body.orderNo);
    for (const action of ["reopen", "refunded", "handled"]) expect((await issueHandler(body.orderNo, action)).status).toBe(409);
    expect((await order(body.orderNo))?.status).toBe("cancelled");
  });

  it("paid twice after the cancel: reopening keeps the second one on the list", async () => {
    const orderNo = await paidAfterCancel();
    await callback(orderNo, "T2");
    expect((await order(orderNo))?.paymentIssue).toMatchObject({ kind: "cancelled", payments: [{ tradeNo: "T1" }, { tradeNo: "T2" }] });
    await issueHandler(orderNo, "reopen");
    expect(await order(orderNo)).toMatchObject({ status: "paid", paymentIssue: { kind: "duplicate" } });
  });
});

describe("a second payment for a paid order", () => {
  it("is recorded once per trade and closed by the owner; the order and its return window do not move", async () => {
    const { body } = await checkout();
    await callback(body.orderNo);
    await callback(body.orderNo);
    expect((await order(body.orderNo))?.paymentIssue).toBeNull();
    await setOrder(body.orderNo, "status = 'shipped', updated_at = 123");
    await Promise.all([callback(body.orderNo, "T2"), callback(body.orderNo, "T2")]);
    const now = await order(body.orderNo);
    expect(now).toMatchObject({ status: "shipped", updatedAt: 123, paymentIssue: { kind: "duplicate", payments: [{ tradeNo: "T2" }] } });
    expect(now?.note?.match(/收到第二筆付款（fake，交易序號 T2）/g)).toHaveLength(1);
    expect((await issueHandler(body.orderNo, "reopen")).status).toBe(409);
    expect((await issueHandler(body.orderNo, "handled")).status).toBe(200);
    await callback(body.orderNo, "T2");
    expect(await order(body.orderNo)).toMatchObject({ status: "shipped", updatedAt: 123, paymentIssue: null });
  });
});

describe("a payment whose order missed it", () => {
  it("a repeated gateway notice finishes it", async () => {
    const { body } = await checkout();
    hookFailures = 1;
    await callback(body.orderNo);
    expect((await order(body.orderNo))?.status).toBe("pending_payment");
    await callback(body.orderNo);
    expect(await order(body.orderNo)).toMatchObject({ status: "paid", paymentIssue: null });
  });

  it("without another notice, the sweep does; it leaves unpaid orders alone and can run twice", async () => {
    const stuck = await checkout();
    const unpaid = await checkout({ requestId: crypto.randomUUID() });
    const cancelled = await checkout({ requestId: crypto.randomUUID() });
    await cancel(cancelled.body.orderNo);
    hookFailures = 2;
    await callback(stuck.body.orderNo);
    await callback(cancelled.body.orderNo);
    expect(await kit.sweepPayments(services, ORDERS)).toBe(0); // 剛成立的還不看
    expect(await kit.sweepPayments(services, ORDERS, later())).toBe(2);
    expect(await kit.sweepPayments(services, ORDERS, later())).toBe(0);
    expect((await order(stuck.body.orderNo))?.status).toBe("paid");
    expect((await order(unpaid.body.orderNo))?.status).toBe("pending_payment");
    expect(await order(cancelled.body.orderNo)).toMatchObject({ status: "cancelled", paymentIssue: { kind: "cancelled" } });
    // 之後金流才帶著交易序號再通知一次:同一筆錢,不再記一次。
    await callback(cancelled.body.orderNo);
    expect((await order(cancelled.body.orderNo))?.paymentIssue?.payments).toHaveLength(1);
  });

  it("the plugin that manages the order is off: shown to the owner, the order untouched, gone once the plugin marks it paid", async () => {
    const { body } = await checkout();
    await setOrder(body.orderNo, "managed_by = 'mgr'");
    await callback(body.orderNo);
    await callback(body.orderNo);
    expect(await order(body.orderNo)).toMatchObject({ status: "pending_payment", note: null, paymentIssue: { kind: "unsettled", payments: [{ tradeNo: "T1" }] } });
    expect(await kit.countPaymentIssues(deps(), ORDERS)).toBe(1);
    world.managerOn = true;
    await callback(body.orderNo);
    expect(world.managerCalls).toEqual([]); // 重複的通知不會再叫一次接手的插件
    await setOrder(body.orderNo, "status = 'paid'");
    expect(await kit.countPaymentIssues(deps(), ORDERS)).toBe(0);
    expect((await order(body.orderNo))?.paymentIssue).toBeNull();
  });
});

describe("before the update is applied (no 0008 columns)", () => {
  const OLD = "ext_old_orders";
  const OLD_PROMOS = "ext_old_promos";
  beforeAll(async () => {
    for (const migration of shopMigrations.filter((m) => m.id !== "0008_order_integrity")) {
      for (const statement of migration.sql.replaceAll("ext_shop_", "ext_old_").split(";").map((part) => part.trim()).filter(Boolean)) {
        await d1().prepare(statement).run();
      }
    }
  });

  it("checkout, cancel and a late payment still work; the payment is on the order's note, once", async () => {
    await d1().prepare(`INSERT INTO ${OLD_PROMOS} (code, type, value, created_at, updated_at) VALUES ('ONCE', 'percent', 10, 1, 1)`).run();
    const handler = kit.createCommerceCheckoutHandler({ table: OLD, promoTable: OLD_PROMOS, resolveProvider: async () => "fake" });
    const res = await handler(post({ ...BODY, promoCode: "ONCE" }), {}, ctx());
    const { orderNo } = (await res.json()) as { orderNo: string };
    const uses = async () => (await d1().prepare(`SELECT used FROM ${OLD_PROMOS}`).first<{ used: number }>())?.used;
    expect(await uses()).toBe(1);
    expect(await kit.transitionOrder(deps(), OLD, orderNo, "cancelled", {}, { promoTable: OLD_PROMOS })).toBe(true);
    expect(await uses()).toBe(0);
    const payload = { providerId: "fake", orderNo, tradeNo: "T1" };
    await kit.markOrderPaid(deps(), OLD, payload);
    await kit.markOrderPaid(deps(), OLD, payload);
    const late = await kit.getOrder(deps(), OLD, orderNo);
    expect(late?.status).toBe("cancelled");
    expect(late?.note?.match(/訂單取消後收到付款/g)).toHaveLength(1);
    expect(await kit.countPaymentIssues(deps(), OLD)).toBe(0);
    expect(await kit.sweepPayments(services, OLD, later())).toBe(0);
  });
});

describe("the shop's wiring", () => {
  it("the payment-issue route is an admin route of the orders page, the sweep runs every half hour", () => {
    const route = (path: string) => shop.apiRoutes?.find((r) => r.path === path);
    expect(route("orders/:orderNo/payment-issue")).toMatchObject({ method: "POST", accessAs: "shop" });
    expect(route("orders/:orderNo/payment-issue")).not.toHaveProperty("public");
    expect(shop.jobs?.map((job) => [job.id, job.every])).toEqual([["payment-sweep", 30]]);
  });

  it("the cancel route and the agent tool both know the promo table", async () => {
    await promo(5);
    const byRoute = await checkout({ promoCode: "ONCE" });
    const byAgent = await checkout({ promoCode: "ONCE", requestId: crypto.randomUUID() });
    expect(await used()).toBe(2);
    await shop.apiRoutes!.find((r) => r.path === "orders/:orderNo/status")!.handler(post({ to: "cancelled" }), { orderNo: byRoute.body.orderNo }, ctx());
    expect(await used()).toBe(1);
    const tool = shop.agentTools!.find((t) => t.name === "shop.orders.transition")!;
    const agentCtx = { user: ctx().user, services, req: new Request("https://cms.test/x") } as unknown as AgentToolCtx;
    expect(await invokeAgentTool(tool, agentCtx, { orderNo: byAgent.body.orderNo, to: "cancelled" })).toMatchObject({ ok: true });
    expect(await used()).toBe(0);
  });

  it("the shop's job runs the sweep", async () => {
    const { body } = await checkout();
    hookFailures = 1;
    await callback(body.orderNo);
    await shop.jobs![0].run(services, null, later());
    expect((await order(body.orderNo))?.status).toBe("paid");
  });
});

describe("the transfer queue", () => {
  it("filters by payment provider in SQL and pages through all of them", async () => {
    const seed = (orderNo: string, paymentProvider: string) =>
      kit.createOrder(deps(), ORDERS, {
        orderNo, paymentProvider, lines: [], amounts: { subtotal: 1, discount: 0, shipping: 0, total: 1 }, customerName: "a", customerEmail: "a@example.com",
      });
    for (let i = 0; i < 5; i++) await seed(`TR${i}`, "banktransfer");
    for (let i = 0; i < 8; i++) await seed(`CARD${i}`, "newebpay");
    const filter = { status: "pending_payment", provider: "banktransfer" } as const;
    expect(await kit.countOrders(deps(), ORDERS, filter)).toBe(5);
    const pages = [];
    for (let offset = 0; offset < 6; offset += 2) pages.push(...(await kit.listOrders(deps(), ORDERS, { ...filter, limit: 2, offset })));
    expect(pages.map((o) => o.orderNo).sort()).toEqual(["TR0", "TR1", "TR2", "TR3", "TR4"]);
    expect(await kit.countOrders(deps(), ORDERS, { ...filter, provider: "" })).toBe(0);
  });
});
