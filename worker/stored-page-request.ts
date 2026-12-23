import { ROUTES } from "./stored-routes.generated";

// 公開頁與 /login 算一次、整頁存起來給每個訪客(頁面檔的 `dynamic = "error"`)。快取的 key 只有路徑,所以查詢字串
// 不會多存一份;但第一次算這一頁的那個請求,Next 會把它的網址寫進存起來的 HTML 與 RSC payload(app-render 的
// `c`、`q`),之後每個訪客的頁面原始碼都帶著那個人的 utm、優惠碼、連結裡的識別碼。所以交給 OpenNext 之前先把
// 查詢字串拿掉。
//
// 頁面不會少東西:這些頁面在伺服器上讀 searchParams 本來就會報錯,要看網址的都在瀏覽器裡讀,而瀏覽器的網址不變。
// 哪些路徑是存起來的頁面,由建置時掃 src/app 得到(scripts/lib/stored-routes.mjs):站台自己加的逐請求頁面、
// API、檔案都原樣放行。
//
// 只動 GET / HEAD。`_rsc` 是 Next 自己的參數(換頁時的請求),留著。結尾多一條斜線的網址會先被轉址到沒有斜線的,
// 查詢字串要跟著轉過去,所以那一次不動。

const NEXT_PARAM = "_rsc";

interface Route {
  path: string;
  stored: boolean;
}

/** 一段有多具體:固定的字 < [x] < [...x] < [[...x]]。Next 選路由也是照這個順序,由左到右。 */
const rank = (segment: string) => (segment.startsWith("[[") ? 3 : segment.startsWith("[...") ? 2 : segment.startsWith("[") ? 1 : 0);

const split = (path: string) => path.split("/").filter(Boolean);

function matches(pattern: readonly string[], path: readonly string[]): boolean {
  for (const [i, segment] of pattern.entries()) {
    const kind = rank(segment);
    if (kind === 3) return true;
    if (kind === 2) return path.length > i;
    if (path.length <= i || (kind === 0 && segment !== path[i])) return false;
  }
  return pattern.length === path.length;
}

function moreSpecific(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (rank(a[i]) !== rank(b[i])) return rank(a[i]) - rank(b[i]);
  }
  // 前面都一樣:/shop 比 /shop/[[...x]] 具體,/shop/[id] 與 /shop 長度不同、不會同時相符。
  return a.length - b.length;
}

/** 這個路徑由存起來的頁面回答。 */
export function storedPageMatcher(routes: readonly Route[]): (pathname: string) => boolean {
  const table = routes
    .map((route) => ({ stored: route.stored, segments: split(route.path) }))
    .sort((a, b) => moreSpecific(a.segments, b.segments));
  return (pathname) => {
    const path = split(pathname);
    // Next 與 Cloudflare 自己的網址(圖片最佳化的參數就在查詢字串裡)不是 src/app 的路由。
    if (path[0] === "_next" || path[0] === "cdn-cgi") return false;
    return table.find((route) => matches(route.segments, path))?.stored === true;
  };
}

const isStoredPage = storedPageMatcher(ROUTES);

export function storedPageRequest(request: Request, stored: (pathname: string) => boolean = isStoredPage): Request {
  if (request.method !== "GET" && request.method !== "HEAD") return request;
  const url = new URL(request.url);
  if (!url.search || (url.pathname !== "/" && url.pathname.endsWith("/")) || !stored(url.pathname)) return request;
  const rsc = url.searchParams.get(NEXT_PARAM);
  url.search = rsc === null ? "" : `?${NEXT_PARAM}=${encodeURIComponent(rsc)}`;
  if (url.toString() === request.url) return request;
  return new Request(url.toString(), request);
}

/**
 * 拿掉查詢字串的請求得到轉址時(站台在 next.config 設的,或頁面自己的:文章換了網址),把訪客的查詢字串接回去,
 * 廣告連結的 `utm_…` 不會在轉址時不見。轉址自己帶了查詢字串、或轉到別的網站的,不動。
 */
export function keepQueryOnRedirect(request: Request, forNext: Request, response: Response): Response {
  if (request === forNext || response.status < 301 || response.status > 308) return response;
  const location = response.headers.get("location");
  if (!location) return response;
  const url = new URL(request.url);
  const target = new URL(location, url);
  if (target.search || target.origin !== url.origin) return response;
  url.searchParams.delete(NEXT_PARAM);
  target.search = url.search;
  const out = new Response(response.body, response);
  out.headers.set("location", /^https?:/i.test(location) ? target.toString() : target.pathname + target.search + target.hash);
  return out;
}
