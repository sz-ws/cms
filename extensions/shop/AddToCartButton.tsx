"use client";

import { useRef, useState } from "react";
import { useSay } from "@/components/SiteLocaleProvider";
import { addToCart } from "./cart-store";

// 加入購物車按鈕(client)。預設的商品頁由 ProductBuy.tsx 掛上(加上數量與「查看購物車」);站台自己的
// 商品版面直接放這一顆。回饋為靜態文字切換(無 pulsing —— 專案紅線)。

export function AddToCartButton({
  productId,
  name,
  unitPrice,
  qty = 1,
  className,
  onAdded,
}: {
  productId: string;
  name: string;
  /** 顯示用單價;結帳時伺服器重讀 catalog 計價。 */
  unitPrice: number;
  /** 按一次放幾件(預設 1)。 */
  qty?: number;
  className?: string;
  /** 放進購物車之後。 */
  onAdded?: () => void;
}) {
  const t = useSay();
  const [added, setAdded] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  function onClick() {
    addToCart({ productId, name, unitPrice }, qty);
    setAdded(true);
    onAdded?.();
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setAdded(false), 1600);
  }

  return (
    <button
      type="button"
      onClick={onClick}
      aria-live="polite"
      className={
        className ??
        "grid h-11 w-full place-items-center rounded-[12px] bg-black text-[14.5px] font-medium text-white hover:bg-black/85"
      }
    >
      {added ? t("Added to cart ✓", "已加入購物車 ✓") : t("Add to cart", "加入購物車")}
    </button>
  );
}
