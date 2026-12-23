import { beforeEach, describe, expect, it, vi } from "vitest";
import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Metadata } from "next";

// 宣告式插件的公開頁:每一頁自己的標題、描述、canonical、分享圖與 JSON-LD,以及列表的第 2 頁起。
// 從 manifest 走到真的路由(interpretManifest → matchPublicRoute → 頁面的 generateMetadata / component),
// 資料換成假的 provider。

const state = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  entries: [] as Record<string, unknown>[],
  draft: false,
  enabled: [] as unknown[],
  steps: [] as unknown[],
  dims: new Map<string, { width: number; height: number }>(),
  queries: 0,
}));

vi.mock("@/lib/settings", () => {
  const read = async (key: string, fallback: unknown) => (state.settings.has(key) ? state.settings.get(key) : fallback);
  return { getSetting: read, getPlainSetting: read };
});
vi.mock("@/lib/i18n/server", () => ({ getLocale: async () => "zh-Hant" }));
vi.mock("@/lib/datetime-server", () => ({ getSiteTimeZone: async () => "Asia/Taipei" }));
vi.mock("@/lib/forwarding-address", () => ({ currentAddress: async () => null }));
vi.mock("@/ext/dx/public-author", () => ({ publicAuthorName: async (raw: unknown) => (raw === "u1" ? "王小明" : null) }));
vi.mock("next/headers", () => ({ draftMode: async () => ({ isEnabled: state.draft }) }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/ext/dx/runtime", async (importActual) => ({
  ...(await importActual<typeof import("../src/ext/dx/runtime")>()),
  getContentProvider: async () => ({
    getBySlug: async (type: string, slug: string) => state.entries.find((e) => e.type === type && e.slug === slug) ?? null,
    query: async (type: string, q: { page: number; perPage: number }) => {
      state.queries++;
      const all = state.entries.filter((e) => e.type === type && e.status === "published");
      return { items: all.slice((q.page - 1) * q.perPage, q.page * q.perPage), total: all.length };
    },
  }),
}));
vi.mock("@/ext/dx/views/media-dims", async (importActual) => ({
  ...(await importActual<typeof import("../src/ext/dx/views/media-dims")>()),
  loadMediaDims: async () => state.dims,
}));
vi.mock("@/ext/loader", () => ({
  getExtRuntime: async () => ({
    enabled: state.enabled,
    unavailableById: new Map(),
    slots: { value: () => state.steps, view: () => ({ before: [], after: [], replace: null, wrap: [] }) },
    hooks: { applyFilters: async (_n: string, base: unknown) => base },
  }),
}));
vi.mock("@/ext/dx/theme-scope", () => ({ ExtThemeScope: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/ext/dx/views/CollectionView", () => ({ CollectionView: () => null }));
vi.mock("@/ext/dx/views/InboxView", () => ({ InboxView: () => null }));
vi.mock("@/ext/dx/views/TrashView", () => ({ TrashView: () => null }));
vi.mock("@/ext/dx/views/FormViewPage", () => ({ FormViewPage: () => null }));
vi.mock("@/ext/dx/views/FormView", () => ({ FormView: () => null }));
// client 元件:resolveTree 只走得了 server 元件。
vi.mock("@/ext/dx/views/lazy", async (actual) => ({
  ...(await actual<typeof import("../src/ext/dx/views/lazy")>()),
  PreviewBar: ({ path }: { path: string }) => <aside data-preview={path} />,
}));

import PublicPage, { generateMetadata } from "../src/app/(public)/[[...slug]]/page";
import { interpretManifest } from "../src/ext/dx/interpret";
import { overrideRegistry } from "../src/ext/overrides";
import { surfaceIds } from "../src/ext/dx/surfaces";
import { catalogManifest } from "../src/ext/commerce-kit/catalog";
import { jsonLdText, shorten } from "../src/ext/dx/seo-metadata";
import type { Extension } from "../src/ext/types";

const text = (en: string, zh: string) => ({ en, "zh-Hant": zh });
const doc = (...paragraphs: string[]) => ({
  type: "doc",
  content: paragraphs.map((t) => ({ type: "paragraph", content: [{ type: "text", text: t }] })),
});

const blog = (id = "blog", over: Record<string, unknown> = {}) => ({
  kind: "declarative",
  id,
  name: id,
  version: "1.0.0",
  coreApi: "^2.0.0",
  contentTypes: [
    {
      name: "post",
      label: text("Posts", "文章"),
      slugField: "title",
      fields: [
        { key: "title", type: "text", required: true },
        { key: "slug", type: "slug" },
        { key: "excerpt", type: "text" },
        { key: "cover", type: "media" },
        { key: "author", type: "text" },
        { key: "publishedAt", type: "date" },
        { key: "body", type: "richtext" },
      ],
    },
  ],
  publicRoutes: [
    { pattern: `/${id}`, view: "list", contentType: "post" },
    { pattern: `/${id}/:slug`, view: "detail", contentType: "post" },
  ],
  ...over,
});

function install(...manifests: Record<string, unknown>[]): Extension[] {
  const exts = manifests.map((m) => {
    const out = interpretManifest({ id: String(m.id), manifest: JSON.stringify(m), version: "1.0.0", enabled: 1 });
    if (out.status !== "ready") throw new Error(JSON.stringify(out));
    return out.extension;
  });
  state.enabled = exts;
  return exts;
}

function add(type: string, slug: string, data: Record<string, unknown>, over: Record<string, unknown> = {}) {
  state.entries.push({
    id: `${type}:${slug}`, type, slug, status: "published", data, createdAt: 1, updatedAt: Date.UTC(2026, 5, 2), ...over,
  });
}

const slugOf = (path: string) => ({ params: Promise.resolve({ slug: path === "/" ? undefined : path.slice(1).split("/") }) });
const meta = (path: string) => generateMetadata(slugOf(path));

async function resolveTree(node: ReactNode): Promise<ReactNode> {
  if (Array.isArray(node)) {
    // 一個一個來:Slot 用到才 import loader,同時 import 兩次時 vitest 會給真的那一份。
    const done: ReactNode[] = [];
    for (const child of node) done.push(await resolveTree(child));
    return done;
  }
  if (!isValidElement(node)) return node;
  const el = node as ReactElement<Record<string, unknown>>;
  if (typeof el.type === "function") return resolveTree((await (el.type as (p: unknown) => unknown)(el.props)) as ReactNode);
  return "children" in el.props && el.props.children !== undefined
    ? cloneElement(el, { children: await resolveTree(el.props.children as ReactNode) } as object)
    : el;
}
const html = async (path: string) => renderToStaticMarkup(<>{await resolveTree(await PublicPage(slugOf(path)))}</>);

/** 照瀏覽器的規則取出 JSON-LD:script 的內容到第一個 `</script` 為止。 */
function jsonLd(page: string): Record<string, unknown>[] {
  return [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script/g)].map((m) => JSON.parse(m[1]!));
}

const COVER = "core/2026/01/cover-abc.jpg";

beforeEach(() => {
  state.settings = new Map<string, unknown>([
    ["core.siteUrl", "https://books.test/"],
    ["core.siteTitle", "山海書店"],
    ["core.siteDescription", "一家書店"],
    ["core.currency", "TWD"],
  ]);
  state.entries = [];
  state.draft = false;
  state.steps = [];
  state.dims = new Map();
  state.queries = 0;
});

describe("a content page describes itself", () => {
  it("an article: title, description, canonical, feed, cover as the share image, dates and author", async () => {
    install(blog());
    state.dims = new Map([[COVER, { width: 2400, height: 1600 }]]);
    add("blog.post", "春季-新品", {
      title: "春季新品", excerpt: "三本新書", cover: COVER, author: "u1", publishedAt: Date.UTC(2026, 2, 1),
    });
    const url = `https://books.test/blog/${encodeURIComponent("春季-新品")}`;
    const image = `https://books.test/api/files/${COVER}?w=1280&f=jpeg`;
    expect(await meta(`/blog/${encodeURIComponent("春季-新品")}`)).toEqual({
      title: "春季新品 | 山海書店",
      description: "三本新書",
      authors: [{ name: "王小明" }],
      alternates: {
        canonical: url,
        types: { "application/rss+xml": [{ url: "https://books.test/feed.xml", title: "山海書店" }] },
      },
      openGraph: {
        type: "article", title: "春季新品", description: "三本新書", siteName: "山海書店", url,
        images: [{ url: image, width: 1280, height: 853, alt: "春季新品" }],
        publishedTime: "2026-03-01T00:00:00.000Z", modifiedTime: "2026-06-02T00:00:00.000Z",
      },
    });
    const [article, crumbs] = jsonLd(await html(`/blog/${encodeURIComponent("春季-新品")}`));
    expect(article).toEqual({
      "@context": "https://schema.org", "@type": "Article", headline: "春季新品", description: "三本新書", image: [image],
      datePublished: "2026-03-01T00:00:00.000Z", dateModified: "2026-06-02T00:00:00.000Z",
      author: { "@type": "Person", name: "王小明" },
      publisher: { "@type": "Organization", name: "山海書店", url: "https://books.test" },
      mainEntityOfPage: url,
    });
    expect((crumbs!.itemListElement as { name: string; item: string }[]).map((c) => [c.name, c.item])).toEqual([
      ["山海書店", "https://books.test/"], ["文章", "https://books.test/blog"], ["春季新品", url],
    ]);
  });

  it("says nothing it does not know: no date, author, image or description is made up", async () => {
    install(blog());
    add("blog.post", "bare", { title: "只有標題", author: "unknown-internal-id" });
    const m = await meta("/blog/bare");
    expect(m.description).toBeNull();
    expect(m.openGraph).not.toHaveProperty("publishedTime");
    expect(m.openGraph).not.toHaveProperty("images");
    const page = await html("/blog/bare");
    expect(page).not.toContain("unknown-internal-id");
    expect(Object.keys(jsonLd(page)[0]!)).toEqual(["@context", "@type", "headline", "dateModified", "publisher", "mainEntityOfPage"]);
  });

  it("without a summary the description is the start of the text; without a cover the share image is the drawn one", async () => {
    install(blog("blog", { og: { image: { template: "blog" } } }));
    add("blog.post", "p", { title: "P", body: doc("第一段。", "第二段。") }, { updatedAt: 42 });
    const m = await meta("/blog/p");
    expect(m.description).toBe("第一段。 第二段。");
    expect(m.openGraph?.images).toEqual([{ url: "https://books.test/api/og/blog/post/p?v=42", width: 1200, height: 630, alt: "P" }]);
  });

  it("a product: price in the site's currency when there is one, and no stock or rating claims", async () => {
    install(catalogManifest());
    add("catalog.product", "tea", { name: "春茶", price: 480, summary: "一斤裝" });
    add("catalog.product", "ask", { name: "詢價商品" });
    const [product] = jsonLd(await html("/products/tea"));
    expect(product).toEqual({
      "@context": "https://schema.org", "@type": "Product", name: "春茶", description: "一斤裝",
      url: "https://books.test/products/tea",
      offers: { "@type": "Offer", price: 480, priceCurrency: "TWD", url: "https://books.test/products/tea" },
    });
    expect(jsonLd(await html("/products/ask"))[0]).not.toHaveProperty("offers");
  });

  it("text in the data cannot close the script tag", async () => {
    install(blog());
    const nasty = `</script><script>alert(1)</script><!--\u2028`;
    add("blog.post", "x", { title: nasty });
    const page = await html("/blog/x");
    expect(page).not.toContain("<script>alert(1)");
    expect(jsonLd(page)[0]!.headline).toBe(nasty.trim());
    expect(jsonLdText({ a: "</script>&\u2029" })).toBe('{"a":"\\u003c/script\\u003e\\u0026\\u2029"}');
  });

  it("no site address: a title and description, but nothing that needs an absolute address", async () => {
    state.settings.delete("core.siteUrl");
    install(blog());
    add("blog.post", "p", { title: "P", excerpt: "E", cover: COVER });
    const m = await meta("/blog/p");
    expect(m.title).toBe("P | 山海書店");
    expect(m.alternates).toBeUndefined();
    expect(JSON.stringify(m)).not.toContain("/api/files");
    expect(jsonLd(await html("/blog/p"))).toEqual([]);
    expect(await meta("/")).toEqual({});
  });

  it("a draft gives nothing away; in preview it is described but not indexed", async () => {
    install(blog());
    add("blog.post", "soon", { title: "還沒公開" }, { status: "draft" });
    expect(await meta("/blog/soon")).toEqual({});
    await expect(html("/blog/soon")).rejects.toThrow("NEXT_NOT_FOUND");
    state.draft = true;
    expect(await meta("/blog/soon")).toMatchObject({ title: "還沒公開 | 山海書店", robots: { index: false } });
    const preview = await html("/blog/soon");
    expect(jsonLd(preview)).toEqual([]);
    expect(preview).toContain('data-preview="/blog/soon"');
  });

  it("the page stored for visitors has no preview bar", async () => {
    install(blog());
    add("blog.post", "p", { title: "P" });
    expect(await html("/blog/p")).not.toContain("data-preview");
  });

  it("descriptions are cut between characters, never inside one", () => {
    expect(shorten("😀".repeat(200), 10)).toBe(`${"😀".repeat(9)}…`);
    expect(shorten("  a \n b ")).toBe("a b");
  });
});

describe("the site still has the last word", () => {
  it("PublicMetadata steps get the plain title; one that adds its own suffix is not given a second", async () => {
    install(blog());
    add("blog.post", "p", { title: "P" });
    state.steps = [(m: Metadata) => ({ ...m, title: `${String(m.title ?? "首頁")} － 自訂` })];
    expect((await meta("/blog/p")).title).toBe("P － 自訂");
    expect((await meta("/")).title).toBe("首頁 － 自訂");
    state.steps = [(m: Metadata) => ({ ...m, robots: { index: false } })];
    expect(await meta("/blog/p")).toMatchObject({ title: "P | 山海書店", robots: { index: false } });
  });

  it("a detail page drawn by code gets the metadata but prints its own JSON-LD", async () => {
    overrideRegistry.register("owned", surfaceIds.publicDetail("owned.post"), "detail", ({ slug }) => <p>mine {slug}</p>);
    install(blog("owned"));
    add("owned.post", "p", { title: "P" });
    expect((await meta("/owned/p")).title).toBe("P | 山海書店");
    const page = await html("/owned/p");
    expect(page).toContain("<p>mine p</p>");
    expect(page).not.toContain("ld+json");
  });

  it("the home page gets a canonical and a share card, and its title stays the site's own", async () => {
    install(blog());
    expect(await meta("/")).toMatchObject({
      alternates: { canonical: "https://books.test/" },
      openGraph: { type: "website", title: "山海書店", description: "一家書店" },
    });
    expect(await meta("/")).not.toHaveProperty("title");
  });
});

describe("further pages of a list", () => {
  const posts = (n: number, id = "blog") => {
    for (let i = 1; i <= n; i++) add(`${id}.post`, `p${i}`, { title: `第 ${i} 篇` });
  };
  const hrefs = (page: string) => [...page.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

  it("reach every entry through plain links, each page canonical to itself", async () => {
    install(blog());
    posts(45);
    const first = await html("/blog");
    expect(hrefs(first)).toContain("/blog/page/2");
    expect(hrefs(first)).not.toContain("/blog/page/1");
    const third = await html("/blog/page/3");
    expect(hrefs(third)).toContain("/blog/p45");
    expect(hrefs(third)).toContain("/blog/page/2");
    expect(hrefs(third)).not.toContain("/blog/page/4");
    expect(hrefs(await html("/blog/page/2"))).toContain("/blog"); // 第一頁只有一個網址
    expect(await meta("/blog/page/2")).toMatchObject({
      title: "文章（第 2 頁） | 山海書店",
      alternates: { canonical: "https://books.test/blog/page/2" },
    });
    expect((await meta("/blog")).alternates?.canonical).toBe("https://books.test/blog");
  });

  it("made-up numbers are a 404, and most never reach the database", async () => {
    install(blog());
    posts(25);
    await expect(html("/blog/page/3")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(await meta("/blog/page/3")).toEqual({});
    state.queries = 0;
    for (const n of ["0", "1", "02", "-1", "501", "99999999999", "2x", "%EF%BC%92", ""]) {
      await expect(html(`/blog/page/${n}`), n).rejects.toThrow("NEXT_NOT_FOUND");
    }
    expect(state.queries).toBe(0);
  });

  it("a list that fits on one page has no pager; an entry called `page` keeps its address", async () => {
    install(blog());
    posts(3);
    add("blog.post", "page", { title: "叫做 page 的文章" });
    expect(await html("/blog")).not.toContain("<nav");
    expect(await html("/blog/page")).toContain("叫做 page 的文章");
  });

  it("the catalog follows its own products-per-page setting", async () => {
    install(catalogManifest());
    for (let i = 1; i <= 13; i++) add("catalog.product", `t${i}`, { name: `T${i}` });
    expect(hrefs(await html("/products")).filter((h) => /\/t\d+$/.test(h!))).toHaveLength(12);
    expect(hrefs(await html("/products/page/2"))).toContain("/products/t13");
    state.settings.set("ext.catalog.perPage", 5);
    expect(hrefs(await html("/products")).filter((h) => /\/t\d+$/.test(h!))).toHaveLength(5);
    state.settings.set("ext.catalog.perPage", 0);
    expect(hrefs(await html("/products")).filter((h) => /\/t\d+$/.test(h!))).toHaveLength(12);
  });

  it("a site that replaced or hid the list has no further pages of it either", async () => {
    const exts = install(blog());
    posts(25);
    state.enabled = [
      ...exts,
      { id: "site", layer: "site", publicRoutes: [{ match: (s: string[]) => (s.length === 1 && s[0] === "blog" ? {} : null), component: () => null }] },
    ];
    await expect(html("/blog/page/2")).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("a code-drawn list gets them only when it says it can draw them", async () => {
    const List = ({ page }: { page?: number }) => <p>page {page}</p>;
    overrideRegistry.register("old", surfaceIds.publicList("old.post"), "list", List);
    overrideRegistry.register("paged", surfaceIds.publicList("paged.post"), "list", List, { pages: true });
    install(blog("old"), blog("paged"));
    posts(25, "old");
    posts(25, "paged");
    await expect(html("/old/page/2")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(await html("/paged/page/2")).toContain("<p>page 2</p>");
  });
});

describe("images and links in a page", () => {
  it("the first cover of a grid loads first, the others wait", async () => {
    install(blog("blog", { publicRoutes: [{ pattern: "/blog", view: "list", contentType: "post", layout: "grid" }] }));
    add("blog.post", "a", { title: "沒有圖" });
    add("blog.post", "b", { title: "B", cover: COVER });
    add("blog.post", "c", { title: "C", cover: COVER });
    const imgs = [...(await html("/blog")).matchAll(/<img[^>]*>/g)].map((m) => m[0]);
    expect(imgs).toHaveLength(2);
    expect(imgs[0]).toMatch(/loading="eager".*fetchPriority="high"/);
    expect(imgs[1]).toContain('loading="lazy"');
  });

  it("a detail page's cover loads first; images in the text keep room for themselves", async () => {
    install(blog());
    state.dims = new Map([[COVER, { width: 800, height: 600 }]]);
    const image = (src: string) => ({ type: "image", attrs: { src } });
    add("blog.post", "p", {
      title: "P", cover: COVER,
      body: { type: "doc", content: [image(`/api/files/${COVER}`), image("/api/files/core/2026/01/unknown.jpg")] },
    });
    const imgs = [...(await html("/blog/p")).matchAll(/<img[^>]*>/g)].map((m) => m[0]);
    expect(imgs[0]).toContain('loading="eager"');
    expect(imgs[1]).toMatch(/width="800" height="600".*loading="lazy"/);
    expect(imgs[2]).not.toContain("width=");
  });

  const link = async (href: string) => {
    install(blog());
    state.entries = [];
    add("blog.post", "p", {
      title: "P",
      body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "連結", marks: [{ type: "link", attrs: { href } }] }] }] },
    });
    return /<p>(.*?)<\/p>/.exec(await html("/blog/p"))![1];
  };

  it("links inside the site are ordinary links", async () => {
    expect(await link("/blog/post-2")).toBe('<a href="/blog/post-2">連結</a>');
    expect(await link("https://books.test/blog/post-2")).toBe('<a href="https://books.test/blog/post-2">連結</a>');
  });

  it("links that leave it are marked, and unsafe ones are not links", async () => {
    for (const href of ["https://evil.test/", "https://books.test.evil.test/", "http://books.test@evil.test/", "mailto:a@b.test"]) {
      expect(await link(href), href).toContain('rel="noopener noreferrer nofollow" target="_blank"');
    }
    for (const href of ["javascript:alert(1)", "data:text/html,x", "//evil.test", "/\\evil.test", "/\t/evil.test", "/\n/evil.test", "\\\\evil.test", "blog/x", "vbscript:x"]) {
      expect(await link(href), JSON.stringify(href)).toBe("連結");
    }
  });
});
