import { sql, type SQL } from "drizzle-orm";
import { OrderManagedError, resolveOrderOwner } from "./order-manager";
import { kitTableWritten } from "./visitor-facing";
import type { CoreServices } from "../services";
import { recordSearchClauses, type RecordSearch, type RecordSearchFields } from "../record-search";
import {
  isOrderStatus,
  transitionSources,
  type CommerceOrder,
  type OrderAmounts,
  type OrderLine,
  type OrderStatus,
} from "./types";

/**
 * 本檔所有函式只需要 db —— 收窄依賴讓三類呼叫端共用:API handler 傳
 * ctx.services(結構相容)、admin 積木傳 { db: db() }(@/lib/db 直取,
 * 不經 services/loader,避免 registry → extension → loader 的 module-eval
 * 循環)、extension hook 同 admin。
 */
export type CommerceDb = Pick<CoreServices, "db">;

// commerce-kit:訂單表讀寫 + 狀態機轉移。
//
// 表欄位契約(extension migration 建立,表名由 extension 傳入,同 payment-kit
// 的 table 慣例;完整範例見 extensions/shop/index.ts 的 0001_orders):
//   order_no TEXT PRIMARY KEY
//   status TEXT NOT NULL                -- types.ts OrderStatus
//   lines TEXT NOT NULL                 -- OrderLine[] JSON 快照
//   subtotal / discount / shipping / total INTEGER NOT NULL
//   payment_provider TEXT NOT NULL
//   customer_name TEXT NOT NULL, customer_email TEXT NOT NULL
//   customer_phone TEXT, ship_address TEXT
//   region TEXT, shipping_method TEXT, promo_code TEXT
//   transfer_last5 TEXT, transfer_reported_at INTEGER   -- 付款人回報的參考碼(欄名沿用舊的)與時間
//   transfer_payer TEXT                 -- 1.63.0:匯款人姓名(shop 的 migration 0005)
//   meta TEXT                           -- 1.63.0:結帳欄位的值,JSON { "<providerId>.<key>": 值 }(0006)
//   managed_by TEXT                     -- 1.63.0:接手這筆訂單的插件 id,NULL = core 自己的(0007,
//                                          partial index WHERE managed_by IS NOT NULL;見 order-manager.ts)
//   note TEXT
//   created_at / updated_at INTEGER NOT NULL
//
// 1.63.0 起讀取用 SELECT *、新欄位只在有值時才寫:站台部署了新版、還沒按「套用更新」時,舊表
// 照樣讀得到、寫得進去。

/** 表名驗證(同 payment-kit settle.ts)—— 開發者常數,仍擋 sql.raw 注入面。 */
const TABLE_RE = /^[a-z][a-z0-9_]{2,60}$/;

function assertTable(table: string): void {
  if (!TABLE_RE.test(table)) {
    throw new Error(`[commerce-kit] invalid orders table name "${table}"`);
  }
}

/** 1.63.0 core 會寫的欄位(shop migration 0005–0006)。訂單表都有了之後,這個 isolate 不再問。 */
const NEWER_COLUMNS = ["transfer_payer", "meta"] as const;
const knownColumns = new Map<string, ReadonlySet<string>>();

/**
 * 1.63.0:訂單表有哪些欄位。部署了新版、還沒按「套用更新」的站台,訂單表還沒有 1.63.0 的欄位;寫入前先問,
 * 沒有的欄位不寫(不能讓付款方式已經建好付款、訂單卻因為寫不進去而沒成立)。
 */
export async function orderColumns(deps: CommerceDb, table: string): Promise<ReadonlySet<string>> {
  assertTable(table);
  const known = knownColumns.get(table);
  if (known) return known;
  const rows = await deps.db.all<{ name: string }>(sql`PRAGMA table_info(${sql.raw(table)})`);
  const names = new Set(rows.map((row) => row.name));
  if (NEWER_COLUMNS.every((column) => names.has(column))) knownColumns.set(table, names);
  return names;
}

interface OrderRow {
  order_no: string;
  status: string;
  lines: string;
  subtotal: number;
  discount: number;
  shipping: number;
  total: number;
  payment_provider: string;
  customer_name: string;
  customer_email: string;
  customer_phone: string | null;
  ship_address: string | null;
  region: string | null;
  shipping_method: string | null;
  promo_code: string | null;
  transfer_last5: string | null;
  transfer_reported_at: number | null;
  /** 1.63.0(migration 0005);還沒套用更新的表沒有這一欄。 */
  transfer_payer?: string | null;
  /** 1.63.0(migration 0006):結帳欄位的值(JSON)。 */
  meta?: string | null;
  note: string | null;
  created_at: number;
  updated_at: number;
}

/** meta 欄 → 物件;沒有、壞掉或不是字串對字串的部分都略過。 */
export function parseOrderMeta(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

function rowToOrder(row: OrderRow): CommerceOrder {
  let lines: OrderLine[] = [];
  try {
    const parsed: unknown = JSON.parse(row.lines);
    if (Array.isArray(parsed)) lines = parsed as OrderLine[];
  } catch {
    // 快照壞掉不該讓整頁炸掉;金額欄位仍在,lines 顯示為空。
  }
  return {
    orderNo: row.order_no,
    status: isOrderStatus(row.status) ? row.status : "pending_payment",
    lines,
    amounts: {
      subtotal: row.subtotal,
      discount: row.discount,
      shipping: row.shipping,
      total: row.total,
    },
    paymentProvider: row.payment_provider,
    customerName: row.customer_name,
    customerEmail: row.customer_email,
    customerPhone: row.customer_phone,
    shipAddress: row.ship_address,
    region: row.region,
    shippingMethod: row.shipping_method,
    promoCode: row.promo_code,
    transferReference: row.transfer_last5,
    transferPayer: row.transfer_payer ?? null,
    transferLast5: row.transfer_last5,
    transferReportedAt: row.transfer_reported_at,
    meta: parseOrderMeta(row.meta),
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateOrderInput {
  orderNo: string;
  lines: OrderLine[];
  amounts: OrderAmounts;
  paymentProvider: string;
  customerName: string;
  customerEmail: string;
  customerPhone?: string;
  shipAddress?: string;
  region?: string;
  /** 配送方式名稱快照(設定之後改名不影響已成立訂單)。 */
  shippingMethod?: string;
  promoCode?: string;
  /**
   * 1.63.0:結帳欄位的值(validateCheckoutFields 的 meta)。空的不寫;表還沒有 meta 欄(還沒套用更新)也不寫,
   * 記一行,訂單照樣成立。
   */
  meta?: Readonly<Record<string, string>>;
}

/** 建立訂單(status = pending_payment)。orderNo 撞號會 throw(PK)。 */
export async function createOrder(
  deps: CommerceDb,
  table: string,
  input: CreateOrderInput,
): Promise<void> {
  assertTable(table);
  const now = Date.now();
  let meta = input.meta && Object.keys(input.meta).length > 0 ? JSON.stringify(input.meta) : null;
  if (meta && !(await orderColumns(deps, table)).has("meta")) {
    console.warn(`[commerce-kit] ${table} has no meta column yet (apply the update); order ${input.orderNo} is saved without its checkout fields`);
    meta = null;
  }
  const metaColumn = meta ? sql.raw(", meta") : sql.raw("");
  const metaValue = meta ? sql`, ${meta}` : sql.raw("");
  await deps.db.run(sql`
    INSERT INTO ${sql.raw(table)}
      (order_no, status, lines, subtotal, discount, shipping, total,
       payment_provider, customer_name, customer_email, customer_phone,
       ship_address, region, shipping_method, promo_code, created_at, updated_at${metaColumn})
    VALUES
      (${input.orderNo}, 'pending_payment', ${JSON.stringify(input.lines)},
       ${input.amounts.subtotal}, ${input.amounts.discount},
       ${input.amounts.shipping}, ${input.amounts.total},
       ${input.paymentProvider}, ${input.customerName}, ${input.customerEmail},
       ${input.customerPhone ?? null}, ${input.shipAddress ?? null},
       ${input.region ?? null}, ${input.shippingMethod ?? null},
       ${input.promoCode ?? null}, ${now}, ${now}${metaValue})
  `);
}

export async function getOrder(
  deps: CommerceDb,
  table: string,
  orderNo: string,
): Promise<CommerceOrder | null> {
  assertTable(table);
  const row = await deps.db.get<OrderRow>(sql`
    SELECT * FROM ${sql.raw(table)} WHERE order_no = ${orderNo}
  `);
  return row ? rowToOrder(row) : null;
}

/**
 * 1.40.0:訂單表的可搜欄位(core 的 record-search 組 SQL)。客人報得出來的線索:
 * 名字、Email、電話、訂單編號,加上下單期間。接管訂單的插件讀同一張表時
 * 用同一份,搜尋規則不會分岔。
 */
export const ORDER_SEARCH_FIELDS: RecordSearchFields = {
  text: ["order_no", "customer_name", "customer_email"],
  phone: ["customer_phone"],
  date: "created_at",
};

/** `?` 佔位的 SQL 片段 → drizzle SQL(片段是常數與宣告過的欄位名,值走參數)。 */
function bindPlaceholders(fragment: string, args: readonly (string | number)[]): SQL {
  const parts = fragment.split("?");
  const chunks: SQL[] = [];
  parts.forEach((part, i) => {
    chunks.push(sql.raw(part));
    if (i < parts.length - 1) chunks.push(sql`${args[i]}`);
  });
  return sql.join(chunks, sql.raw(""));
}

export async function listOrders(
  deps: CommerceDb,
  table: string,
  opts: { status?: OrderStatus; limit?: number; search?: RecordSearch; orderNos?: readonly string[] } = {},
): Promise<CommerceOrder[]> {
  assertTable(table);
  // orderNos:只要這幾張(出貨單)。空的 = 一張都不要,不是全部。一次最多 90 張(D1 一句最多 100 個參數)。
  if (opts.orderNos && opts.orderNos.length === 0) return [];
  const orderNos = opts.orderNos?.slice(0, 90) ?? [];
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  // 1.40.0:加上搜尋(名字/電話/Email/訂單編號 + 期間,規則在 ext/record-search.ts)。
  const search = recordSearchClauses(ORDER_SEARCH_FIELDS, opts.search ?? {});
  const clauses = [
    ...(opts.status ? ["status = ?"] : []),
    ...(orderNos.length ? [`order_no IN (${orderNos.map(() => "?").join(", ")})`] : []),
    ...search.clauses,
  ];
  const args = [...(opts.status ? [opts.status] : []), ...orderNos, ...search.args];
  const where = clauses.length
    ? sql`WHERE ${bindPlaceholders(clauses.join(" AND "), args)}`
    : sql.raw("");
  const rows = await deps.db.all<OrderRow>(sql`
    SELECT * FROM ${sql.raw(table)}
    ${where}
    ORDER BY created_at DESC LIMIT ${limit}
  `);
  return rows.map(rowToOrder);
}

/** 各狀態訂單數(admin 佇列 badge 用)。表未建好 → 空物件,別讓整頁炸掉。 */
export async function countByStatus(
  deps: CommerceDb,
  table: string,
): Promise<Partial<Record<OrderStatus, number>>> {
  assertTable(table);
  try {
    const rows = await deps.db.all<{ status: string; n: number }>(sql`
      SELECT status, COUNT(*) AS n FROM ${sql.raw(table)} GROUP BY status
    `);
    const out: Partial<Record<OrderStatus, number>> = {};
    for (const r of rows) {
      if (isOrderStatus(r.status)) out[r.status] = r.n;
    }
    return out;
  } catch {
    return {};
  }
}

export interface TransitionExtras {
  /**
   * 一併寫入的匯款回報(report-transfer 用)。1.63.0:付款人回報的參考碼,存在 transfer_last5 欄。
   * 給了(含 null)就取代上一次的;沒給 = 不動。
   */
  transferReference?: string | null;
  /** 1.63.0:匯款人姓名(transfer_payer 欄)。給了(含 null)就取代上一次的;沒給 = 不動這一欄。 */
  transferPayer?: string | null;
  /** @deprecated 1.63.0 — remove in a later major version. Use transferReference. */
  transferLast5?: string;
  transferReportedAt?: number;
  /** 動作附註(核帳紀錄等)。**追加**到 note 欄(換行分隔)—— note 是審計
   *  軌跡,後面的動作不得抹掉前面的紀錄(實測抓到:「標記完成」曾把
   *  核帳紀錄蓋掉)。 */
  note?: string;
}

/** 匯款回報要寫的欄位。只寫給了的:沒有匯款人姓名的回報不碰 transfer_payer(舊表沒有這一欄)。 */
function reportAssignments(extras: TransitionExtras): SQL[] {
  const reference =
    extras.transferReference !== undefined ? extras.transferReference : extras.transferLast5;
  return [
    ...(reference !== undefined ? [sql`transfer_last5 = ${reference}`] : []),
    ...(extras.transferPayer !== undefined ? [sql`transfer_payer = ${extras.transferPayer}`] : []),
    ...(extras.transferReportedAt !== undefined
      ? [sql`transfer_reported_at = ${extras.transferReportedAt}`]
      : []),
  ];
}

/**
 * 狀態機轉移:單一條件式 UPDATE `WHERE status IN (合法來源)` 爭取轉移權 ——
 * race-safe(兩個並發動作只有一個成立)且冪等(已在目標狀態 / 非法來源 → false)。
 * 合法來源由 types.ts 的 ORDER_TRANSITIONS 反查,這裡不長第二份規則。
 *
 * 1.63.0:訂單管理插件接手的訂單交給它(OrderManager.transition);插件停用時丟 OrderManagedError
 * (core 不碰別人的訂單)。
 */
export async function transitionOrder(
  deps: CommerceDb,
  table: string,
  orderNo: string,
  to: OrderStatus,
  extras: TransitionExtras = {},
): Promise<boolean> {
  assertTable(table);
  const owner = await resolveOrderOwner(deps, table, orderNo);
  if (owner.kind === "managed") return owner.manager.transition(orderNo, to, extras);
  if (owner.kind === "unavailable") throw new OrderManagedError(owner.name);
  const sources = transitionSources(to);
  if (sources.length === 0) return false; // 防禦:目前每個狀態都有至少一個來源
  const sourceList = sql.join(
    sources.map((s) => sql`${s}`),
    sql`, `,
  );
  const assignments = sql.join(
    [
      sql`status = ${to}`,
      ...reportAssignments(extras),
      sql`note = CASE
        WHEN ${extras.note ?? null} IS NULL THEN note
        ELSE COALESCE(note || char(10), '') || ${extras.note ?? null}
      END`,
      sql`updated_at = ${Date.now()}`,
    ],
    sql`, `,
  );
  const rows = await deps.db.all<{ orderNo: string }>(sql`
    UPDATE ${sql.raw(table)} SET ${assignments}
    WHERE order_no = ${orderNo} AND status IN (${sourceList})
    RETURNING order_no AS orderNo
  `);
  if (rows.length === 0) return false;
  // 2.0:訂單狀態一變,公開頁可能跟著變 —— 宣告式 script 的「最近成交」feed(publicFeeds)、賣出的件數。
  // 訂單表是 kit 定義的表,預設帶著 visitorFacing 記號(./visitor-facing.ts)。轉移是狀態機唯一的寫入口,
  // 所以只在這裡交一次;受管訂單(上面交給 OrderManager 的)由接手的插件自己的寫入決定。
  kitTableWritten(table);
  return true;
}

/**
 * 重寫匯款回報欄位 —— **狀態不動**,只在訂單仍為 awaiting_verify 時成立。
 *
 * 為什麼不能用 transitionOrder 做這件事:它的 `WHERE status IN (合法來源)` 是由
 * ORDER_TRANSITIONS 反查的,而能轉去 awaiting_verify 的來源只有 pending_payment
 * (awaiting_verify 不在自己的來源清單裡,那是刻意的 —— 自我轉移一旦合法,狀態機
 * 對每一個狀態都鬆一格)。所以「客人打錯末五碼、在 admin 核帳前重報一次」這條路
 * 用 transitionOrder 必然命中 0 列:新的末五碼被安靜丟掉,admin 對帳時看到的還是
 * 舊的錯號碼。修法是給它一條不經過狀態機的專屬 UPDATE,而不是把 awaiting_verify
 * 加進自己的來源清單。
 *
 * 回傳「有沒有真的改到」。呼叫端**必須**看這個值 —— 這個 bug 的另一半就是原本的
 * 程式碼不看回傳值,對著沒改到的資料回報成功。
 */
export async function rewriteTransferReport(
  deps: CommerceDb,
  table: string,
  orderNo: string,
  extras: Pick<
    TransitionExtras,
    "transferReference" | "transferPayer" | "transferLast5" | "transferReportedAt"
  >,
): Promise<boolean> {
  assertTable(table);
  const assignments = sql.join(
    [...reportAssignments(extras), sql`updated_at = ${Date.now()}`],
    sql`, `,
  );
  const rows = await deps.db.all<{ orderNo: string }>(sql`
    UPDATE ${sql.raw(table)} SET ${assignments}
    WHERE order_no = ${orderNo} AND status = 'awaiting_verify'
    RETURNING order_no AS orderNo
  `);
  return rows.length > 0;
}

/** 追加訂單附註(核帳紀錄等;換行分隔,同 transitionOrder 的追加語意)。
 *  不動狀態,查無此單靜默略過。 */
export async function setOrderNote(
  deps: CommerceDb,
  table: string,
  orderNo: string,
  note: string,
): Promise<void> {
  assertTable(table);
  await deps.db.run(sql`
    UPDATE ${sql.raw(table)}
    SET note = COALESCE(note || char(10), '') || ${note}, updated_at = ${Date.now()}
    WHERE order_no = ${orderNo}
  `);
}

/**
 * payment:succeeded 的統一監聽器 —— extension 在 hooks 綁定
 * `(payload) => markOrderPaid(services…, payload)`。刷卡回呼與匯款核帳都走這裡
 * (payment-kit settle.ts 統一帶 orderNo);查無此單 = 不是本商店的付款
 * (如 admin 測試付款),靜默略過。
 */
export async function markOrderPaid(
  deps: CommerceDb,
  table: string,
  payload: unknown,
): Promise<void> {
  const orderNo =
    payload !== null &&
    typeof payload === "object" &&
    "orderNo" in payload &&
    typeof (payload as { orderNo: unknown }).orderNo === "string"
      ? (payload as { orderNo: string }).orderNo
      : null;
  if (!orderNo) return;
  await transitionOrder(deps, table, orderNo, "paid");
}
