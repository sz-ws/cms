import { CART_PATH } from "../src/ext/commerce-kit/cart-link";

// 購物車頁(/shop/cart)是存起來的公開頁:快取的 key 只有路徑,所以 ?add= 不會多存一份。但第一次算這一頁的那個
// 請求,Next 會把它的網址寫進存起來的 HTML 與 RSC payload(app-render 的 `c`、`q`),之後每個訪客的頁面原始碼都帶著
// 別人的連結與優惠碼。所以交給 OpenNext 之前先把查詢字串拿掉:頁面本來就不讀它(在瀏覽器裡讀,
// extensions/shop/CartLinkIntake.tsx),瀏覽器的網址也不變。
//
// 只動購物車頁的 GET / HEAD。`_rsc` 是 Next 自己的參數(換頁時的請求),留著。

const NEXT_PARAM = "_rsc";

export function storedPageRequest(request: Request): Request {
  if (request.method !== "GET" && request.method !== "HEAD") return request;
  const url = new URL(request.url);
  if (!url.search || url.pathname.replace(/\/+$/, "") !== CART_PATH) return request;
  const rsc = url.searchParams.get(NEXT_PARAM);
  url.search = rsc === null ? "" : `?${NEXT_PARAM}=${encodeURIComponent(rsc)}`;
  return new Request(url.toString(), request);
}
