import type { CommerceOrder, OrderLine } from "./types";

// commerce-kit:出貨單與揀貨單的規則。沒有 React、不碰伺服器,訂單頁(client)與列印頁(server)共用。

/** 列印頁的網址參數:訂單頁帶 ?pack=<編號>,<編號>。同一頁、同一份角色規則,不另開後台頁。 */
export const PACK_PARAM = "pack";
/** 一次最多印幾張。 */
export const MAX_PACK_ORDERS = 50;

const ORDER_NO_RE = /^[A-Za-z0-9_-]{1,60}$/;

/** ?pack= → 訂單編號:去掉重複與不像編號的,最多 MAX_PACK_ORDERS 張。 */
export function parsePackParam(raw: string | string[] | undefined): string[] {
  const text = Array.isArray(raw) ? raw.join(",") : (raw ?? "");
  const nos = text.split(",").map((no) => no.trim()).filter((no) => ORDER_NO_RE.test(no));
  return [...new Set(nos)].slice(0, MAX_PACK_ORDERS);
}

export function packHref(ordersPage: string, orderNos: readonly string[]): string {
  return `${ordersPage}?${PACK_PARAM}=${orderNos.map(encodeURIComponent).join(",")}`;
}

/** 收了錢、還沒寄出的才要包。 */
export const isPackable = (order: Pick<CommerceOrder, "status">): boolean => order.status === "paid";

export interface PackBatch {
  /** 要印的訂單,照網址上的順序。 */
  orders: CommerceOrder[];
  /** 選了但不能包的(狀態已經變了),列出來讓店家知道少印了哪幾張。 */
  skipped: CommerceOrder[];
  /** 找不到的編號。 */
  missing: string[];
}

export function packBatch(orderNos: readonly string[], found: readonly CommerceOrder[]): PackBatch {
  const byNo = new Map(found.map((order) => [order.orderNo, order]));
  const known = orderNos.flatMap((no) => byNo.get(no) ?? []);
  return {
    orders: known.filter(isPackable),
    skipped: known.filter((order) => !isPackable(order)),
    missing: orderNos.filter((no) => !byNo.has(no)),
  };
}

export type PickRow = Pick<OrderLine, "productId" | "name" | "qty">;

/**
 * 合併的揀貨清單:每項商品總共幾件,件數多的在前。品名是下單當下的快照,同一個商品改過名就分兩列
 * (改名常常是換了內容,合在一起會拿錯)。
 */
export function pickList(orders: readonly Pick<CommerceOrder, "lines">[]): PickRow[] {
  const rows = new Map<string, PickRow>();
  for (const line of orders.flatMap((order) => order.lines)) {
    const key = JSON.stringify([line.productId, line.name]);
    const row = rows.get(key);
    if (row) row.qty += line.qty;
    else rows.set(key, { productId: line.productId, name: line.name, qty: line.qty });
  }
  return [...rows.values()].sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name));
}

export const pieces = (lines: readonly { qty: number }[]): number => lines.reduce((sum, line) => sum + line.qty, 0);

/** 收件地區 + 地址,寫成一行。客人在地址裡又寫了一次地區時不重複。都沒填是 ""。 */
export function shipTo(order: Pick<CommerceOrder, "region" | "shipAddress">): string {
  const region = order.region?.trim() ?? "";
  const address = order.shipAddress?.trim() ?? "";
  if (!region || address.startsWith(region)) return address;
  return address ? `${region} ${address}` : region;
}

/** 訂單的處理紀錄:note 欄是一行一筆、舊的在上(orders.ts 的追加規則)。 */
export const noteTrail = (note: string | null): string[] =>
  (note ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
