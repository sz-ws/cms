import { sql } from "drizzle-orm";
import { orderColumns, rowToOrder, type CommerceDb, type OrderRow } from "./orders";
import { promoGiveBack } from "./promo-use";
import { batchSql } from "./sql-batch";
import type { CommerceOrder } from "./types";

// commerce-kit:結帳的一次送出(requestId)只成立一筆訂單。
//
// requestId 由結帳頁產生(extensions/shop/checkout-request.ts 的 requestFor):同一份內容重送用同一個,內容改了換
// 一個。訂單列上的 request_id 是唯一索引,兩個同時到的請求只有一個寫得進去(orders.ts 的 placeOrder),另一個回到
// 那筆訂單。request_hash 是整份內容的指紋:編號一樣、內容不一樣(改過的購物車,或拿到編號的別人)一律不給
// 那筆訂單的任何資料。

export interface CheckoutRequestClaim {
  id: string;
  hash: string;
}

/** 內容的指紋(SHA-256)。parts 由呼叫端排成固定的順序。 */
export async function requestHash(parts: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 訂單表能不能記請求編號(站台還沒按「套用更新」時沒有這一欄,照以前每次送出都是新的一筆)。 */
export async function supportsRequests(deps: CommerceDb, table: string): Promise<boolean> {
  return (await orderColumns(deps, table)).has("request_id");
}

export type RequestLookup =
  | { kind: "none" }
  /** 編號有訂單,但內容不同。 */
  | { kind: "other" }
  | { kind: "same"; order: CommerceOrder; paidWhileCancelled: boolean };

/** 這個請求編號的訂單。表名在 orderColumns 驗過(呼叫端先問 supportsRequests)。 */
export async function findRequest(deps: CommerceDb, table: string, claim: CheckoutRequestClaim): Promise<RequestLookup> {
  const row = await deps.db.get<OrderRow & { request_hash: string | null }>(
    sql`SELECT * FROM ${sql.raw(table)} WHERE request_id = ${claim.id}`,
  );
  if (!row) return { kind: "none" };
  if (row.request_hash !== claim.hash) return { kind: "other" };
  return { kind: "same", order: rowToOrder(row), paidWhileCancelled: row.status === "cancelled" && Boolean(row.payment_issue_log) };
}

/**
 * 要替一筆等付款的訂單再開一次付款之前,先標記有人在用它:discardOrder 看到就不會刪。false = 訂單已經不在、或不再等付款。
 */
export async function holdForPayment(deps: CommerceDb, table: string, orderNo: string): Promise<boolean> {
  const rows = await deps.db.all<{ orderNo: string }>(sql`
    UPDATE ${sql.raw(table)} SET updated_at = MAX(${Date.now()}, created_at + 1)
    WHERE order_no = ${orderNo} AND status IN ('pending_payment', 'awaiting_verify')
    RETURNING order_no AS orderNo
  `);
  return rows.length > 0;
}

/**
 * 剛成立的訂單開不了付款:刪掉它、還回優惠碼用量(同一個 batch)。同時有另一個重送已經接手這筆(holdForPayment)
 * 就留著 —— 那一邊可能已經把付款頁交給客人了。
 */
export async function discardOrder(deps: CommerceDb, table: string, orderNo: string, promoTable: string | undefined): Promise<void> {
  const where = sql`order_no = ${orderNo} AND status = 'pending_payment' AND updated_at = created_at`;
  const remove = sql`DELETE FROM ${sql.raw(table)} WHERE ${where}`;
  if (promoTable) await batchSql(deps, [promoGiveBack(promoTable, table, where, Date.now()), remove]);
  else await deps.db.run(remove);
}

