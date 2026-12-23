"use client";

import Link from "next/link";
import { useState } from "react";
import { useSay } from "@/components/SiteLocaleProvider";
import type { CartProduct } from "@/ext/commerce-kit/cart-items";
import { AddToCartButton } from "./AddToCartButton";

// 商品頁的購買區(client):數量、「加入購物車」,放進去之後多一個「查看購物車」。商品頁是存起來的公開頁,
// 每個訪客拿到同一份,所以這裡不顯示購物車裡已經有什麼;購物車在瀏覽器裡(cart-store.ts)。

/** 同 cart-store 的上限。 */
const MAX_QTY = 99;
const STEP =
  "grid h-11 w-11 place-items-center text-[16px] text-black/60 hover:bg-black/[0.04] disabled:opacity-35 disabled:hover:bg-transparent";

export function ProductBuyBox({ productId, name, unitPrice }: CartProduct) {
  const t = useSay();
  const [qty, setQty] = useState(1);
  const [added, setAdded] = useState(false);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <div
        role="group"
        aria-label={t("Quantity", "數量")}
        className="flex items-center overflow-hidden rounded-[12px] shadow-[inset_0_0_0_1px_rgba(0,0,0,0.14)]"
      >
        <button type="button" aria-label={t("One less", "減少一件")} className={STEP} disabled={qty <= 1} onClick={() => setQty(qty - 1)}>
          −
        </button>
        <span aria-live="polite" className="w-7 text-center text-[14.5px] tabular-nums text-black/85">
          {qty}
        </span>
        <button type="button" aria-label={t("One more", "增加一件")} className={STEP} disabled={qty >= MAX_QTY} onClick={() => setQty(qty + 1)}>
          +
        </button>
      </div>
      <AddToCartButton
        productId={productId}
        name={name}
        unitPrice={unitPrice}
        qty={qty}
        onAdded={() => setAdded(true)}
        className="grid h-11 min-w-[11rem] place-items-center rounded-[12px] bg-black px-6 text-[14.5px] font-medium text-white hover:bg-black/85"
      />
      {added ? (
        <Link href="/shop/cart" className="px-1 py-2 text-[14px] text-black/70 underline underline-offset-4">
          {t("View cart", "查看購物車")}
        </Link>
      ) : null}
    </div>
  );
}
