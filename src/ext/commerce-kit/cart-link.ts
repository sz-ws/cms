import { PROMO_LINK_PARAM, promoLink } from "./promo-link";
import { normalizePromoCode, PROMO_CODE_RE } from "./promo-code";

// commerce-kit:購物車連結 —— /shop/cart?add=<商品>:2,<商品>:1&promo=代碼,打開就是裝好的購物車。
//
// 連結裡只有商品 id 與數量,沒有價格:名稱與價格由伺服器回(cart-items.ts),結帳時伺服器再算一次。
// 沒有 React、不碰伺服器:後台組連結與購物車頁讀連結共用同一份規則。

export const CART_PATH = "/shop/cart";
export const CART_LINK_PARAM = "add";
/** 一個連結最多幾項商品。每一項是伺服器的一次查詢,網址也不能無限長。 */
export const CART_LINK_MAX_ITEMS = 20;
/** 一項最多幾件(同購物車與結帳的上限)。 */
export const CART_LINK_MAX_QTY = 99;

const PRODUCT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface CartLinkItem {
  productId: string;
  qty: number;
}

export interface CartLinkRequest {
  items: CartLinkItem[];
  /** 看不懂、或超過上限而沒收的有幾項。 */
  dropped: number;
}

export const isProductId = (value: string): boolean => PRODUCT_ID_RE.test(value);

function parseEntry(entry: string): CartLinkItem | null {
  const [productId, rawQty, ...rest] = entry.split(":").map((part) => part.trim());
  if (!isProductId(productId) || rest.length > 0) return null;
  // 沒寫數量 = 1 件。
  if (rawQty === undefined) return { productId, qty: 1 };
  if (!/^\d{1,6}$/.test(rawQty) || Number(rawQty) < 1) return null;
  return { productId, qty: Math.min(Number(rawQty), CART_LINK_MAX_QTY) };
}

/** 網址的查詢字串(location.search)→ 要放進購物車的東西;沒有 ?add= 是 null。重複的商品合併數量。 */
export function parseCartLink(search: string): CartLinkRequest | null {
  const raw = new URLSearchParams(search).getAll(CART_LINK_PARAM);
  if (raw.length === 0) return null;
  const byId = new Map<string, number>();
  let dropped = 0;
  for (const entry of raw.join(",").split(",")) {
    if (!entry.trim()) continue;
    const item = parseEntry(entry);
    if (!item || (!byId.has(item.productId) && byId.size >= CART_LINK_MAX_ITEMS)) {
      dropped += 1;
      continue;
    }
    byId.set(item.productId, Math.min((byId.get(item.productId) ?? 0) + item.qty, CART_LINK_MAX_QTY));
  }
  return { items: [...byId].map(([productId, qty]) => ({ productId, qty })), dropped };
}

/** 組連結。origin:完整網址的開頭,沒給只回路徑;promo 不像優惠碼就不放。 */
export function cartLink(items: readonly CartLinkItem[], options: { origin?: string; promo?: string } = {}): string {
  const add = items
    .filter((item) => isProductId(item.productId) && item.qty >= 1)
    .slice(0, CART_LINK_MAX_ITEMS)
    .map((item) => `${item.productId}:${Math.min(Math.floor(item.qty), CART_LINK_MAX_QTY)}`)
    .join(",");
  const path = `${CART_PATH}?${CART_LINK_PARAM}=${add}`;
  const promo = normalizePromoCode(options.promo ?? "");
  if (PROMO_CODE_RE.test(promo)) return promoLink(promo, { origin: options.origin, path });
  return `${(options.origin ?? "").replace(/\/+$/, "")}${path}`;
}

/** 處理完之後的網址:拿掉 add 與 promo,其餘參數與 # 照舊。重新整理就不會再放一次。 */
export function withoutCartLink(href: string): string {
  const url = new URL(href);
  url.searchParams.delete(CART_LINK_PARAM);
  url.searchParams.delete(PROMO_LINK_PARAM);
  return url.toString();
}
