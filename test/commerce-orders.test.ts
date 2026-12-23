import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";

// commerce-kit 訂單狀態機的 binding-backed 測試:轉移表反查 + 條件式 UPDATE
// (race-safe / 冪等)、匯款回報欄位、markOrderPaid hook 監聽器。

vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => (env as { STORAGE?: unknown }).STORAGE,
}));

// 2.0 頁面快取:訂單狀態一變,公開頁可能跟著變(最近成交的 feed、別的插件的庫存),所以
// 狀態真的轉了就通知 publicContentChanged;沒轉成(非法、冪等重送)不通知。
const publicCache = vi.hoisted(() => ({ reasons: [] as string[] }));
vi.mock("@/lib/public-cache", () => ({
  publicContentChanged: (reason: string) => {
    publicCache.reasons.push(reason);
  },
}));

import { db } from "../src/lib/db";
import {
  countByStatus,
  createOrder,
  getOrder,
  listOrders,
  markOrderPaid,
  transitionOrder,
} from "../src/ext/commerce-kit/orders";
import { ORDER_TRANSITIONS, transitionSources } from "../src/ext/commerce-kit/types";

type TestEnv = { DB: D1Database };
const d1 = () => (env as TestEnv).DB;

const TABLE = "ext_shoptest_orders";
const deps = () => ({ db: db() });

const LINES = [{ productId: "p1", name: "商品一", unitPrice: 300, qty: 2 }];
const AMOUNTS = { subtotal: 600, discount: 0, shipping: 0, total: 600 };

async function seed(orderNo: string, status = "pending_payment") {
  await createOrder(deps(), TABLE, {
    orderNo,
    lines: LINES,
    amounts: AMOUNTS,
    paymentProvider: "banktransfer",
    customerName: "王小明",
    customerEmail: "ming@example.com",
  });
  if (status !== "pending_payment") {
    await d1()
      .prepare(`UPDATE ${TABLE} SET status = ? WHERE order_no = ?`)
      .bind(status, orderNo)
      .run();
  }
}

beforeAll(async () => {
  await d1().exec(
    `CREATE TABLE IF NOT EXISTS ${TABLE} (order_no TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'pending_payment', lines TEXT NOT NULL, subtotal INTEGER NOT NULL, discount INTEGER NOT NULL DEFAULT 0, shipping INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL, payment_provider TEXT NOT NULL, customer_name TEXT NOT NULL, customer_email TEXT NOT NULL, customer_phone TEXT, ship_address TEXT, region TEXT, shipping_method TEXT, promo_code TEXT, transfer_last5 TEXT, transfer_reported_at INTEGER, note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`,
  );
});

beforeEach(async () => {
  await d1().exec(`DELETE FROM ${TABLE};`);
  publicCache.reasons = [];
});

describe("狀態機定義", () => {
  it("transitionSources 由 ORDER_TRANSITIONS 反查(單一事實來源)", () => {
    expect(transitionSources("paid").sort()).toEqual([
      "awaiting_verify",
      "pending_payment",
    ]);
    expect(transitionSources("completed")).toEqual(["shipped"]);
    expect(transitionSources("cancelled").sort()).toEqual([
      "awaiting_verify",
      "pending_payment",
    ]);
    // 終態不再外流
    expect(ORDER_TRANSITIONS.completed).toEqual([]);
    expect(ORDER_TRANSITIONS.cancelled).toEqual([]);
    expect(ORDER_TRANSITIONS.refunded).toEqual([]);
  });
});

describe("createOrder / getOrder", () => {
  it("建單後可讀回快照(lines JSON + 金額拆帳)", async () => {
    await seed("CO1");
    const order = await getOrder(deps(), TABLE, "CO1");
    expect(order).toMatchObject({
      orderNo: "CO1",
      status: "pending_payment",
      lines: LINES,
      amounts: AMOUNTS,
      paymentProvider: "banktransfer",
      customerName: "王小明",
      transferLast5: null,
    });
  });
});

describe("transitionOrder", () => {
  it("合法路徑:pending_payment → awaiting_verify(帶回報欄位)→ paid → shipped → completed", async () => {
    await seed("CO2");
    expect(
      await transitionOrder(deps(), TABLE, "CO2", "awaiting_verify", {
        transferLast5: "12345",
        transferReportedAt: 1234,
      }),
    ).toBe(true);
    const reported = await getOrder(deps(), TABLE, "CO2");
    expect(reported?.status).toBe("awaiting_verify");
    expect(reported?.transferLast5).toBe("12345");
    expect(reported?.transferReportedAt).toBe(1234);

    expect(await transitionOrder(deps(), TABLE, "CO2", "paid")).toBe(true);
    expect(await transitionOrder(deps(), TABLE, "CO2", "shipped")).toBe(true);
    expect(await transitionOrder(deps(), TABLE, "CO2", "completed")).toBe(true);
    expect((await getOrder(deps(), TABLE, "CO2"))?.status).toBe("completed");
  });

  it("非法轉移拒絕:pending_payment → shipped、completed → paid、重複 paid", async () => {
    await seed("CO3");
    expect(await transitionOrder(deps(), TABLE, "CO3", "shipped")).toBe(false);

    await seed("CO4", "completed");
    expect(await transitionOrder(deps(), TABLE, "CO4", "paid")).toBe(false);

    await seed("CO5", "paid");
    expect(await transitionOrder(deps(), TABLE, "CO5", "paid")).toBe(false); // 冪等
    expect((await getOrder(deps(), TABLE, "CO5"))?.status).toBe("paid");
  });

  it("轉移成立才通知頁面快取(2.0):訂單表是 kit 定義的表,預設帶 visitorFacing 記號,非法或重複的轉移不通知", async () => {
    await seed("PC1");
    expect(await transitionOrder(deps(), TABLE, "PC1", "paid")).toBe(true);
    expect(publicCache.reasons).toEqual([`table:${TABLE}`]);
    expect(await transitionOrder(deps(), TABLE, "PC1", "paid")).toBe(false);
    expect(await transitionOrder(deps(), TABLE, "NOPE", "paid")).toBe(false);
    expect(publicCache.reasons).toEqual([`table:${TABLE}`]);
  });

  it("查無此單 → false", async () => {
    expect(await transitionOrder(deps(), TABLE, "NOPE", "paid")).toBe(false);
  });
});

describe("markOrderPaid(payment:succeeded 監聽器)", () => {
  it("pending_payment 與 awaiting_verify 都翻成 paid(刷卡/匯款同構)", async () => {
    await seed("CO6");
    await markOrderPaid(deps(), TABLE, { providerId: "x", orderNo: "CO6" });
    expect((await getOrder(deps(), TABLE, "CO6"))?.status).toBe("paid");

    await seed("CO7", "awaiting_verify");
    await markOrderPaid(deps(), TABLE, { providerId: "x", orderNo: "CO7" });
    expect((await getOrder(deps(), TABLE, "CO7"))?.status).toBe("paid");
  });

  it("查無此單 / payload 無 orderNo → 靜默略過(admin 測試付款不炸)", async () => {
    await markOrderPaid(deps(), TABLE, { providerId: "x", orderNo: "GHOST" });
    await markOrderPaid(deps(), TABLE, { providerId: "x", event: {} });
    await markOrderPaid(deps(), TABLE, null);
    // 出貨後的重複回呼不得倒退
    await seed("CO8", "shipped");
    await markOrderPaid(deps(), TABLE, { providerId: "x", orderNo: "CO8" });
    expect((await getOrder(deps(), TABLE, "CO8"))?.status).toBe("shipped");
  });
});

describe("listOrders 搜尋(1.40.0)", () => {
  async function seedCustomer(
    orderNo: string,
    name: string,
    phone: string | null,
    createdAt: number,
    status = "pending_payment",
  ) {
    await createOrder(deps(), TABLE, {
      orderNo,
      lines: LINES,
      amounts: AMOUNTS,
      paymentProvider: "banktransfer",
      customerName: name,
      customerEmail: `${orderNo.toLowerCase()}@example.com`,
      customerPhone: phone,
    });
    await d1()
      .prepare(`UPDATE ${TABLE} SET created_at = ?, status = ? WHERE order_no = ?`)
      .bind(createdAt, status, orderNo)
      .run();
  }

  const DAY = 86_400_000;
  const T0 = Date.UTC(2026, 8, 1);

  beforeEach(async () => {
    await seedCustomer("SA1001", "王小明", "0912-345-678", T0);
    await seedCustomer("SA1002", "陳美玲", "0922 111 222", T0 + DAY, "paid");
    await seedCustomer("SB2001", "王大華", null, T0 + 2 * DAY);
  });

  const nos = (orders: { orderNo: string }[]) => orders.map((o) => o.orderNo).sort();

  it("名字、訂單編號、Email 部分比對", async () => {
    expect(nos(await listOrders(deps(), TABLE, { search: { q: "王" } }))).toEqual(["SA1001", "SB2001"]);
    expect(nos(await listOrders(deps(), TABLE, { search: { q: "sa100" } }))).toEqual(["SA1001", "SA1002"]);
    expect(nos(await listOrders(deps(), TABLE, { search: { q: "sb2001@" } }))).toEqual(["SB2001"]);
  });

  it("電話忽略空白與連字號", async () => {
    expect(nos(await listOrders(deps(), TABLE, { search: { q: "0912345" } }))).toEqual(["SA1001"]);
    expect(nos(await listOrders(deps(), TABLE, { search: { q: "0922-111" } }))).toEqual(["SA1002"]);
  });

  it("期間:from 含、to 不含;可與狀態同時篩選", async () => {
    const range = { from: T0 + DAY, to: T0 + 3 * DAY };
    expect(nos(await listOrders(deps(), TABLE, { search: range }))).toEqual(["SA1002", "SB2001"]);
    expect(nos(await listOrders(deps(), TABLE, { status: "paid", search: range }))).toEqual(["SA1002"]);
    expect(nos(await listOrders(deps(), TABLE, { search: { to: T0 + DAY } }))).toEqual(["SA1001"]);
  });

  it("LIKE 萬用字元當一般字元", async () => {
    expect(await listOrders(deps(), TABLE, { search: { q: "%" } })).toEqual([]);
    expect(await listOrders(deps(), TABLE, { search: { q: "_" } })).toEqual([]);
  });
});

describe("listOrders / countByStatus", () => {
  it("狀態 filter 與計數", async () => {
    await seed("CO9");
    await seed("CO10", "paid");
    await seed("CO11", "paid");
    const paid = await listOrders(deps(), TABLE, { status: "paid" });
    expect(paid.map((o) => o.orderNo).sort()).toEqual(["CO10", "CO11"]);
    expect(await countByStatus(deps(), TABLE)).toEqual({
      pending_payment: 1,
      paid: 2,
    });
  });

  it("orderNos 只列這幾張;空陣列是沒有,不是全部", async () => {
    await seed("NO-A");
    await seed("NO-B", "paid");
    await seed("NO-C");
    const list = async (orderNos: string[]) => (await listOrders(deps(), TABLE, { orderNos })).map((o) => o.orderNo).sort();
    expect(await list(["NO-A", "NO-B", "' OR 1=1 --"])).toEqual(["NO-A", "NO-B"]);
    expect(await list([])).toEqual([]);
    expect((await listOrders(deps(), TABLE, { orderNos: ["NO-A", "NO-B"], status: "paid" })).map((o) => o.orderNo)).toEqual(["NO-B"]);
  });
});
