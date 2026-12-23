import type { CartLinkRequest } from "@/ext/commerce-kit/cart-link";
import type { CartProduct } from "@/ext/commerce-kit/cart-items";
import type { CartItem } from "./cart-store";
import { say, type Say } from "@/lib/i18n/localized";

// 購物車連結(?add=)打開之後要做什麼、怎麼說。沒有 React,畫面在 CartLinkIntake.tsx。

export type CartItemsReply = { ok: true; items: CartProduct[]; missing: string[] } | { ok: false; error: string };

export type IntakePlan =
  /** 直接放進購物車(原本是空的,或本來就一樣)。 */
  | { kind: "fill"; items: CartItem[]; skipped: number }
  /** 購物車裡已經有別的東西:先問。 */
  | { kind: "ask"; items: CartItem[]; skipped: number }
  /** 連結裡沒有一項能買:購物車不動。 */
  | { kind: "nothing"; skipped: number };

const sameCart = (a: readonly CartItem[], b: readonly CartItem[]) =>
  a.length === b.length && a.every((item) => b.some((other) => other.productId === item.productId && other.qty === item.qty));

/** 名稱與價格照伺服器回的;連結上有、伺服器沒回的就是買不到。 */
export function planIntake(link: CartLinkRequest, products: readonly CartProduct[], cart: readonly CartItem[]): IntakePlan {
  const byId = new Map(products.map((product) => [product.productId, product]));
  const items = link.items.flatMap(({ productId, qty }) => {
    const product = byId.get(productId);
    return product ? [{ productId, name: product.name, unitPrice: product.unitPrice, qty }] : [];
  });
  const skipped = link.dropped + link.items.length - items.length;
  if (items.length === 0) return { kind: "nothing", skipped };
  return { kind: cart.length === 0 || sameCart(cart, items) ? "fill" : "ask", items, skipped };
}

/** 有幾項沒放進去;都放了是 ""。t 沒給是中文。 */
export function skippedText(skipped: number, t: Say = say("zh-Hant")): string {
  return skipped > 0 ? t(`${skipped} ${skipped === 1 ? "item" : "items"} in the link could not be added: no longer sold, not found, or over the limit for one link.`, `連結裡有 ${skipped} 項沒有放進來：商品已下架、找不到，或超過一次能放的項數。`) : "";
}
