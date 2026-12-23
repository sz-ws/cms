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
  type PaymentIssue,
  type PaymentIssueKind,
} from "./types";
import { promoEligible, promoGiveBack } from "./promo-use";
import { batchSql } from "./sql-batch";
import { siteSay } from "./site-say";
import { say, type Say } from "@/lib/i18n/localized";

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
//   request_id TEXT UNIQUE, request_hash TEXT   -- 結帳那次送出的編號與內容指紋(0008;見 order-request.ts)
//   promo_returned_at INTEGER           -- 取消時還回優惠碼用量的時間(0008)
//   payment_issue TEXT                  -- types.ts PaymentIssueKind,NULL = 沒有等著處理的事(0008)
//   payment_issue_log TEXT              -- JSON 陣列:對不上的付款與處理紀錄(0008;見 payment-issues.ts)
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

/** 1.63.0 起 core 會寫的欄位(shop migration 0005–0008)。訂單表都有了之後,這個 isolate 不再問。 */
const NEWER_COLUMNS = ["transfer_payer", "meta", "managed_by", "request_id", "payment_issue_log"] as const;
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

export interface OrderRow {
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
  /** migration 0008。 */
  payment_issue?: string | null;
  payment_issue_log?: string | null;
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

const PAYMENT_ISSUES: readonly string[] = ["cancelled", "duplicate", "unsettled"] satisfies PaymentIssueKind[];

/** 還沒收到錢的狀態。 */
const UNPAID: readonly string[] = ["pending_payment", "awaiting_verify"] satisfies OrderStatus[];

/** payment_issue 欄 → 等著處理的事。unsettled 在訂單後來付款成立之後就不是問題了(同 payment-issues.ts 的 openIssue)。 */
function rowIssue(row: OrderRow): PaymentIssue | null {
  const kind = row.payment_issue;
  if (!kind || !PAYMENT_ISSUES.includes(kind)) return null;
  if (kind === "unsettled" && !UNPAID.includes(row.status) && row.status !== "cancelled") return null;
  let log: unknown = [];
  try {
    log = JSON.parse(row.payment_issue_log ?? "[]");
  } catch {
    // 紀錄壞掉時,有事要處理這件事還是要看得到。
  }
  const payments = (Array.isArray(log) ? log : []).flatMap((entry: Record<string, unknown> | null) =>
    entry?.kind === "payment"
      ? [{ providerId: String(entry.providerId ?? ""), tradeNo: typeof entry.tradeNo === "string" ? entry.tradeNo : null, at: Number(entry.at) || 0 }]
      : [],
  );
  return { kind: kind as PaymentIssueKind, payments };
}

export function rowToOrder(row: OrderRow): CommerceOrder {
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
    paymentIssue: rowIssue(row),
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

/** 要寫的欄位名與值(兩邊同一個順序)。meta 只在表上有那一欄時才寫。 */
async function orderFields(deps: CommerceDb, table: string, input: CreateOrderInput): Promise<[string, SQL][]> {
  const now = Date.now();
  let meta = input.meta && Object.keys(input.meta).length > 0 ? JSON.stringify(input.meta) : null;
  if (meta && !(await orderColumns(deps, table)).has("meta")) {
    console.warn(`[commerce-kit] ${table} has no meta column yet (apply the update); order ${input.orderNo} is saved without its checkout fields`);
    meta = null;
  }
  return [
    ["order_no", sql`${input.orderNo}`],
    ["status", sql`'pending_payment'`],
    ["lines", sql`${JSON.stringify(input.lines)}`],
    ["subtotal", sql`${input.amounts.subtotal}`],
    ["discount", sql`${input.amounts.discount}`],
    ["shipping", sql`${input.amounts.shipping}`],
    ["total", sql`${input.amounts.total}`],
    ["payment_provider", sql`${input.paymentProvider}`],
    ["customer_name", sql`${input.customerName}`],
    ["customer_email", sql`${input.customerEmail}`],
    ["customer_phone", sql`${input.customerPhone ?? null}`],
    ["ship_address", sql`${input.shipAddress ?? null}`],
    ["region", sql`${input.region ?? null}`],
    ["shipping_method", sql`${input.shippingMethod ?? null}`],
    ["promo_code", sql`${input.promoCode ?? null}`],
    ["created_at", sql`${now}`],
    ["updated_at", sql`${now}`],
    ...(meta ? [["meta", sql`${meta}`] satisfies [string, SQL]] : []),
  ];
}

const names = (fields: readonly [string, SQL][]) => sql.raw(fields.map(([name]) => name).join(", "));
const values = (fields: readonly [string, SQL][]) => sql.join(fields.map(([, value]) => value), sql`, `);

/** 建立訂單(status = pending_payment)。orderNo 撞號會 throw(PK)。 */
export async function createOrder(
  deps: CommerceDb,
  table: string,
  input: CreateOrderInput,
): Promise<void> {
  assertTable(table);
  const fields = await orderFields(deps, table, input);
  await deps.db.run(sql`INSERT INTO ${sql.raw(table)} (${names(fields)}) VALUES (${values(fields)})`);
}

export interface PlaceOrderClaims {
  /** 結帳那次送出的編號與內容指紋;同一個編號只會有一筆訂單(唯一索引)。表要有 request_id 欄。 */
  request?: { id: string; hash: string } | null;
  /** 要佔用的優惠碼用量:資格照樣檢查,而且折扣內容還是試算時的那一份(訂單金額是照它算的)。 */
  promo?: { table: string; code: string; subtotal: number; type: string; value: number } | null;
}

/**
 * 建立訂單,連同它佔用的優惠碼用量,同一個 batch:兩個都成立,或都沒發生。回 false = 沒有成立:這個請求編號
 * 已經有訂單了,或優惠碼剛被用完、改掉(呼叫端各查一次就知道是哪一種)。
 */
export async function placeOrder(
  deps: CommerceDb,
  table: string,
  input: CreateOrderInput,
  { request, promo }: PlaceOrderClaims,
): Promise<boolean> {
  assertTable(table);
  const fields = await orderFields(deps, table, input);
  if (request) fields.push(["request_id", sql`${request.id}`], ["request_hash", sql`${request.hash}`]);
  const orders = sql.raw(table);
  const insert = sql`
    INSERT INTO ${orders} (${names(fields)})
    SELECT ${values(fields)}
    WHERE ${promo ? promoEligible(promo) : sql`1 = 1`}
    ${request ? sql`ON CONFLICT(request_id) DO NOTHING` : sql.raw("")}
    RETURNING order_no
  `;
  if (!promo) return (await deps.db.all(insert)).length > 0;
  const [placed] = await batchSql(deps, [
    insert,
    sql`
      UPDATE ${sql.raw(promo.table)} SET used = used + 1, updated_at = ${Date.now()}
      WHERE code = ${promo.code} AND EXISTS (SELECT 1 FROM ${orders} WHERE order_no = ${input.orderNo})
    `,
  ]);
  return placed.length > 0;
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

export interface OrderListOptions {
  status?: OrderStatus;
  /** 收款的 payment providerId;可以是幾個(空陣列 = 一張都沒有)。 */
  provider?: string | readonly string[];
  search?: RecordSearch;
  /** 只要這幾張(出貨單),最多 90 張。 */
  orderNos?: readonly string[];
}

export async function listOrders(
  deps: CommerceDb,
  table: string,
  opts: OrderListOptions & { limit?: number; offset?: number } = {},
): Promise<CommerceOrder[]> {
  assertTable(table);
  // orderNos:只要這幾張(出貨單)。空的 = 一張都不要,不是全部。一次最多 90 張(D1 一句最多 100 個參數)。
  if (opts.orderNos && opts.orderNos.length === 0) return [];
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);
  const rows = await deps.db.all<OrderRow>(sql`
    SELECT * FROM ${sql.raw(table)}
    ${orderListWhere(opts)}
    ORDER BY created_at DESC, order_no DESC LIMIT ${limit} OFFSET ${offset}
  `);
  return rows.map(rowToOrder);
}

/** 符合條件的訂單有幾筆(分頁用;條件同 listOrders)。 */
export async function countOrders(deps: CommerceDb, table: string, opts: OrderListOptions = {}): Promise<number> {
  assertTable(table);
  const row = await deps.db.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM ${sql.raw(table)} ${orderListWhere(opts)}`);
  return row?.n ?? 0;
}

function orderListWhere(opts: OrderListOptions): SQL {
  // 1.40.0:加上搜尋(名字/電話/Email/訂單編號 + 期間,規則在 ext/record-search.ts)。
  const search = recordSearchClauses(ORDER_SEARCH_FIELDS, opts.search ?? {});
  const own: [string, string][] = [
    ...(opts.status ? [["status = ?", opts.status] satisfies [string, string]] : []),
    ...(typeof opts.provider === "string" ? [["payment_provider = ?", opts.provider] satisfies [string, string]] : []),
  ];
  const providers = Array.isArray(opts.provider) ? (opts.provider as readonly string[]) : null;
  const orderNos = opts.orderNos?.slice(0, 90);
  const only = !orderNos ? [] : orderNos.length === 0 ? ["1 = 0"] : [`order_no IN (${orderNos.map(() => "?").join(", ")})`];
  const oneOf = !providers ? [] : providers.length === 0 ? ["1 = 0"] : [`payment_provider IN (${providers.map(() => "?").join(", ")})`];
  const clauses = [...own.map(([clause]) => clause), ...oneOf, ...only, ...search.clauses];
  const args = [...own.map(([, arg]) => arg), ...(providers ?? []), ...(orderNos ?? []), ...search.args];
  return clauses.length ? sql`WHERE ${bindPlaceholders(clauses.join(" AND "), args)}` : sql.raw("");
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

export interface TransitionOptions {
  /** 優惠碼表:取消訂單時,它佔的那一次用量在同一個 batch 還回去。沒給 = 不動優惠碼。 */
  promoTable?: string;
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
 *
 * 取消(options.promoTable 有給):還回優惠碼用量的那一句排在前面、條件和取消同一組來源狀態,兩句同一個 batch ——
 * 兩個同時的取消只有先到的看得到「還沒取消」,所以剛好還一次。
 */
export async function transitionOrder(
  deps: CommerceDb,
  table: string,
  orderNo: string,
  to: OrderStatus,
  extras: TransitionExtras = {},
  options: TransitionOptions = {},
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
  const now = Date.now();
  const promoTable = to === "cancelled" ? options.promoTable : undefined;
  const marksReturn = promoTable !== undefined && (await orderColumns(deps, table)).has("promo_returned_at");
  const assignments = sql.join(
    [
      sql`status = ${to}`,
      ...reportAssignments(extras),
      ...(marksReturn ? [sql`promo_returned_at = CASE WHEN promo_code IS NOT NULL THEN ${now} END`] : []),
      sql`note = CASE
        WHEN ${extras.note ?? null} IS NULL THEN note
        ELSE COALESCE(note || char(10), '') || ${extras.note ?? null}
      END`,
      sql`updated_at = ${now}`,
    ],
    sql`, `,
  );
  const where = sql`order_no = ${orderNo} AND status IN (${sourceList})`;
  const update = sql`
    UPDATE ${sql.raw(table)} SET ${assignments}
    WHERE ${where}
    RETURNING order_no
  `;
  const rows = promoTable
    ? (await batchSql(deps, [promoGiveBack(promoTable, table, where, now), update]))[1]
    : await deps.db.all(update);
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

export interface PaymentEvent {
  providerId: string;
  orderNo: string;
  tradeNo: string | null;
  /** payment:repeated:先前讓付款列變成 paid 的那一筆。 */
  firstTradeNo: string | null;
}

/** payment:succeeded / payment:repeated 的 payload;沒有 orderNo = 和訂單無關,null。 */
export function paymentEvent(payload: unknown): PaymentEvent | null {
  if (payload === null || typeof payload !== "object") return null;
  const raw = payload as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  const orderNo = text(raw.orderNo);
  if (!orderNo) return null;
  return { providerId: text(raw.providerId) ?? "", orderNo, tradeNo: text(raw.tradeNo), firstTradeNo: text(raw.firstTradeNo) };
}

/** 讓付款列變成 paid 的那一筆付款在紀錄裡的 key;之後的每一筆用自己的交易序號。 */
const FIRST_PAYMENT = "first";

/**
 * 記下一筆和訂單對不上的付款,回傳有沒有記(同一筆只記一次:通知會重送)。單一條件式 UPDATE:`when` 是訂單要
 * 符合的狀態。不動 status,也不動 updated_at(出貨後幾天內可以退貨是看它)。note 只寫在 core 自己的訂單上。
 */
export async function recordPaymentIssue(
  deps: CommerceDb,
  table: string,
  issue: { orderNo: string; kind: PaymentIssueKind; providerId: string; tradeNo: string | null; duplicate?: boolean; note?: string; when: SQL },
): Promise<boolean> {
  assertTable(table);
  if (!(await orderColumns(deps, table)).has("payment_issue_log")) {
    console.error(`[commerce-kit] ${table} has no payment_issue column yet (apply the update); order ${issue.orderNo} received a payment it cannot take (${issue.kind}, ${issue.providerId}, trade ${issue.tradeNo ?? "?"})`);
    return false;
  }
  const key = issue.duplicate && issue.tradeNo ? `trade:${issue.tradeNo}` : FIRST_PAYMENT;
  const entry = JSON.stringify({ kind: "payment", key, providerId: issue.providerId, tradeNo: issue.tradeNo, at: Date.now() });
  const rows = await deps.db.all<{ orderNo: string }>(sql`
    UPDATE ${sql.raw(table)} SET
      payment_issue = CASE WHEN payment_issue IS NULL OR payment_issue = 'unsettled' THEN ${issue.kind} ELSE payment_issue END,
      payment_issue_log = json_insert(COALESCE(payment_issue_log, '[]'), '$[#]', json(${entry})),
      note = CASE
        WHEN ${issue.note ?? null} IS NULL OR managed_by IS NOT NULL THEN note
        ELSE COALESCE(note || char(10), '') || ${issue.note ?? null}
      END
    WHERE order_no = ${issue.orderNo} AND (${issue.when})
      AND NOT EXISTS (
        SELECT 1 FROM json_each(COALESCE(payment_issue_log, '[]')) AS seen
        WHERE json_extract(seen.value, '$.key') = ${key}
      )
    RETURNING order_no AS orderNo
  `);
  return rows.length > 0;
}

/** 附註裡指名一筆付款:「newebpay，交易序號 123」。t 沒給是中文。 */
export function paymentLabel(payment: { providerId: string; tradeNo: string | null }, t: Say = say("zh-Hant")): string {
  return payment.tradeNo
    ? t(`${payment.providerId}, transaction ${payment.tradeNo}`, `${payment.providerId}，交易序號 ${payment.tradeNo}`)
    : payment.providerId;
}

/**
 * payment:succeeded 的統一監聽器 —— extension 在 hooks 綁定
 * `(payload) => markOrderPaid(services…, payload)`。刷卡回呼與匯款核帳都走這裡
 * (payment-kit settle.ts 統一帶 orderNo);查無此單 = 不是本商店的付款
 * (如 admin 測試付款),靜默略過。
 *
 * 訂單不能收這筆錢時不會安靜:已取消的訂單維持已取消,記成 payment_issue 讓店家處理;接手的插件停用了,
 * 記成 unsettled 之後照樣丟 OrderManagedError。
 */
export async function markOrderPaid(
  deps: CommerceDb,
  table: string,
  payload: unknown,
): Promise<void> {
  const event = paymentEvent(payload);
  if (!event) return;
  await settleOrder(deps, table, event);
}

/** 一筆付款 → 訂單改成已付款,或記下為什麼不行。可以重複執行。note 是真的改了狀態時的附註。 */
export async function settleOrder(
  deps: CommerceDb,
  table: string,
  event: Pick<PaymentEvent, "providerId" | "orderNo" | "tradeNo">,
  note?: string,
): Promise<void> {
  let moved: boolean;
  try {
    moved = await transitionOrder(deps, table, event.orderNo, "paid", note ? { note } : {});
  } catch (error) {
    if (error instanceof OrderManagedError) {
      await recordPaymentIssue(deps, table, {
        ...event,
        kind: "unsettled",
        when: sql`status IN ('pending_payment', 'awaiting_verify', 'cancelled')`,
      });
    }
    throw error;
  }
  if (moved) return;
  const t = await siteSay();
  const paid = paymentLabel(event, t);
  const received = t(`Paid after the order was cancelled (${paid})`, `訂單取消後收到付款（${paid}）`);
  if (!(await orderColumns(deps, table)).has("payment_issue_log")) {
    // 還沒按「套用更新」的表:至少寫在附註上(同一句只寫一次)。
    const order = await getOrder(deps, table, event.orderNo);
    if (order?.status === "cancelled" && !order.note?.includes(received)) await setOrderNote(deps, table, event.orderNo, received);
    return;
  }
  await recordPaymentIssue(deps, table, {
    ...event,
    kind: "cancelled",
    note: received,
    when: sql`status = 'cancelled' AND managed_by IS NULL`,
  });
}
