import { cartProduct, type CartProduct } from "@/ext/commerce-kit";
import { CartLinkBuilder } from "@/ext/commerce-kit/CartLinkBuilder";
import type { ContentProvider } from "@/ext/capabilities";
import { shareOrigin } from "@/lib/site-origins";
import { shopProviders } from "./shop-providers";

// 商店 adminPage:購物車連結 —— 挑商品與數量、複製連結。畫面在 commerce-kit(CartLinkBuilder),這裡只載商品。
// 不存任何東西:連結本身就是全部,所以只能看這一頁的角色也能用。

const PRODUCT_TYPE = "catalog.product";
const PAGE = 100; // content query 一次的上限
const MAX_PRODUCTS = 500;

/** 能買的商品(已發布、有價格),照名稱排。more = 還有沒列出來的。 */
async function loadProducts(): Promise<{ products: CartProduct[]; more: boolean }> {
  const content = (await shopProviders()).get<ContentProvider>("content");
  const products: CartProduct[] = [];
  for (let page = 1; page <= MAX_PRODUCTS / PAGE; page += 1) {
    const { items, total } = await content.query(PRODUCT_TYPE, {
      filter: { status: "published" },
      sort: { field: "name", dir: "asc" },
      page,
      perPage: PAGE,
    });
    products.push(...items.flatMap((entry) => cartProduct(entry) ?? []));
    if (page * PAGE >= total) return { products, more: false };
  }
  return { products, more: true };
}

export async function ShopCartLinkPage() {
  const [{ products, more }, origin] = await Promise.all([loadProducts(), shareOrigin()]);
  return <CartLinkBuilder products={products} limited={more} origin={origin} />;
}
