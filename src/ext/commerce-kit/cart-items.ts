import { hitRateLimit } from "@/lib/rate-limit";
import type { ApiCtx } from "../types";
import type { ContentEntry, ContentProvider } from "../capabilities";
import { CART_LINK_MAX_ITEMS, isProductId } from "./cart-link";

// commerce-kit:購物車連結要的商品名稱與價格(公開,唯讀)。
//
//   GET cart-items?ids=<商品>,<商品>  →  { ok: true, items: [{ productId, name, unitPrice }], missing: [id…] }
//
// 只回能買的商品(已發布、有整數價格,同結帳的規則);其餘一律在 missing,不說是草稿還是不存在。

export interface CartProduct {
  productId: string;
  name: string;
  /** 整數,顯示用;結帳時伺服器再算一次。 */
  unitPrice: number;
}

/** 這一筆內容能不能放進購物車:已發布、有名字、價格是不小於 0 的整數。不能是 null。 */
export function cartProduct(entry: ContentEntry | null): CartProduct | null {
  if (!entry || entry.status !== "published") return null;
  const { name, price } = entry.data;
  if (typeof name !== "string" || !name || typeof price !== "number" || !Number.isInteger(price) || price < 0) return null;
  return { productId: entry.id, name, unitPrice: price };
}

const HEADERS = { "cache-control": "private, no-store" };
const fail = (status: number, error: string) => Response.json({ ok: false, error }, { status, headers: HEADERS });

export function createCartItemsHandler(opts: { productType?: string } = {}) {
  const productType = opts.productType ?? "catalog.product";
  return async function cartItemsHandler(req: Request, _params: Record<string, string>, ctx: ApiCtx): Promise<Response> {
    const ids = [...new Set((new URL(req.url).searchParams.get("ids") ?? "").split(",").filter(Boolean))];
    if (ids.length === 0 || ids.length > CART_LINK_MAX_ITEMS || !ids.every(isProductId)) return fail(400, "invalid_input");
    const ip = req.headers.get("cf-connecting-ip") ?? "local";
    if (await hitRateLimit(ip, { namespace: "commerce-cart-items", limit: 60, windowMs: 15 * 60 * 1000 })) {
      return fail(429, "rate_limited");
    }
    const content = ctx.services.providers.get<ContentProvider>("content");
    const found = await Promise.all(ids.map(async (id) => cartProduct(await content.get(productType, id))));
    return Response.json(
      {
        ok: true,
        items: found.filter((product) => product !== null),
        missing: ids.filter((_, i) => found[i] === null),
      },
      { headers: HEADERS },
    );
  };
}
