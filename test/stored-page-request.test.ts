import { describe, expect, it } from "vitest";
import { keepQueryOnRedirect, storedPageMatcher, storedPageRequest } from "../worker/stored-page-request";

// 存起來的頁面不該帶著第一個訪客的查詢字串。真的路由表來自 src/app(scripts/ensure-dev-env.mjs)。
const after = (path: string) => {
  const url = new URL(storedPageRequest(new Request(`https://s.example${path}`)).url);
  return url.pathname + url.search;
};

describe("stored pages lose the query, everything else keeps it", () => {
  it.each([
    ["/?utm_source=line&promo=VIP", "/"],
    ["/blog/%E6%98%A5?fbclid=abc", "/blog/%E6%98%A5"],
    ["/shop/checkout?promo=VIP", "/shop/checkout"],
    ["/blog?utm_source=x&_rsc=1a2b", "/blog?_rsc=1a2b"],
    ["/login?next=%2Fadmin%2Fusers", "/login"],
  ])("%s → %s", (from, to) => expect(after(from)).toBe(to));

  it.each([
    "/admin?page=2",
    "/admin/ext/blog/edit?id=abc",
    "/setup?token=t",
    "/oauth/authorize?client_id=x",
    "/api/search?q=x",
    "/api/files/a/b.png?w=640",
    "/_next/image?url=%2Fa.png&w=640&q=75",
    "/feed.xml?x=1",
    "/blog/?utm_source=x", // 會先轉址到 /blog?utm_source=x
  ])("%s is untouched", (path) => expect(after(path)).toBe(path));
});

describe("a site's own routes", () => {
  const stored = storedPageMatcher([
    { path: "/[[...slug]]", stored: true },
    { path: "/member", stored: false },
    { path: "/book/[id]", stored: false },
    { path: "/book/about", stored: true },
    { path: "/files/[...path]", stored: false },
  ]);
  it.each([
    ["/", true],
    ["/member", false],
    ["/member/orders", true],
    ["/book", true],
    ["/book/7", false],
    ["/book/about", true],
    ["/book/7/x", true],
    ["/files", true],
    ["/files/a/b", false],
  ])("%s is answered by a stored page: %s", (path, expected) => expect(stored(path)).toBe(expected));
});

describe("a redirect keeps the visitor's query", () => {
  const redirected = (path: string, location: string, status = 308) => {
    const request = new Request(`https://s.example${path}`);
    const response = new Response(null, { status, headers: { location } });
    return keepQueryOnRedirect(request, storedPageRequest(request), response).headers.get("location");
  };
  it.each([
    ["/old?utm_source=x", "/new", "/new?utm_source=x"],
    ["/old?utm_source=x", "https://s.example/new", "https://s.example/new?utm_source=x"],
    ["/old?utm_source=x&_rsc=1", "/new#top", "/new?utm_source=x#top"],
    ["/old?utm_source=x", "/new?ref=y", "/new?ref=y"],
    ["/old?utm_source=x", "https://other.example/", "https://other.example/"],
    ["/admin?utm_source=x", "/login", "/login"],
  ])("%s → %s gives %s", (from, to, expected) => expect(redirected(from, to)).toBe(expected));

  it("leaves other answers alone", () => {
    const request = new Request("https://s.example/a?x=1");
    const response = new Response("ok", { headers: { location: "/b" } });
    expect(keepQueryOnRedirect(request, storedPageRequest(request), response)).toBe(response);
  });
});
