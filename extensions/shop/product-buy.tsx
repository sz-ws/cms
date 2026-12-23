import type { ReactNode } from "react";
import { Slot } from "@/components/Slot";
import type { PublicDetailFieldProps } from "@/ext/core-slots";
import { cartProduct } from "@/ext/commerce-kit/cart-items";
import { formatMoney } from "@/ext/commerce-kit/money";
import { getSiteCurrency } from "@/lib/units-server";
import { ProductBuyBox } from "./ProductBuyBox";
import { ShopProductBuy } from "./slots";

// 預設商品頁的購買區:填在核心泛用詳情頁的價格底下(core-slots.ts 的 publicDetailFieldSlot,接線在 index.ts)。
// 買得到的時候價格照站台幣別寫(NT$ 480),跟購物車、結帳頁同一個寫法;不包起來的話是欄位的原值 480。
// 站台有自己的商品頁(overrideRegistry 或自己的 publicRoutes)時核心不放那個插槽,所以不會有兩個按鈕。
//
// 能不能買和結帳同一個規則(cartProduct:已發布、有名字、價格是不小於 0 的整數);不能買就什麼都不畫。商品是
// 那一頁已經讀好的,這裡不再查資料庫,也不看訪客是誰(那一頁存起來給每個人)。
// 庫存不在商店裡:管庫存的插件用插槽 ShopProductBuy 換成「售完」。

export async function ProductBuy({ entry, field, children }: PublicDetailFieldProps & { children: ReactNode }) {
  if (field !== "price") return children;
  const product = cartProduct(entry);
  if (!product) return children;
  return (
    <>
      {formatMoney(product.unitPrice, await getSiteCurrency())}
      <Slot of={ShopProductBuy} props={product}>
        <ProductBuyBox {...product} />
      </Slot>
    </>
  );
}
