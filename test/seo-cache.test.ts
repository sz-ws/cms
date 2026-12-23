import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";

// SEO 基礎(robots.txt / sitemap.xml / feed.xml)binding-backed 整合測試(miniflare
// D1)。同既有慣例:mock @/lib/cf 讓 db()/getDB() 打到 env.DB。settings 用 in-memory
// map mock(照 test/oidc.test.ts 的 precedent),繞開 getSetting → getExtRuntime →
// registry 這條與本測試無關的重鏈路,同時讓 getSetting 呼叫次數可數
// (驗證「TTL 內零 settings 讀」)。

vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => (env as { STORAGE?: unknown }).STORAGE,
}));

const settingsStore = vi.hoisted(() => new Map<string, unknown>());
const getSettingCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/lib/settings", () => ({
  getSetting: async <T>(key: string, fallback?: T): Promise<T> => {
    getSettingCalls.count++;
    return settingsStore.has(key) ? (settingsStore.get(key) as T) : (fallback as T);
  },
}));

// 1.75.0:sitemap 另外收站台或插件從插槽 SitemapPaths 報的網址;這裡給一個只有插槽的 runtime。
const slotState = vi.hoisted(() => ({ sources: [] as unknown[], fail: false }));
vi.mock("@/ext/loader", async () => {
  const { SlotRegistry } = await import("../src/ext/slots");
  return {
    getExtRuntime: async () => {
      if (slotState.fail) throw new Error("runtime unavailable");
      return { slots: new SlotRegistry(slotState.sources as never) };
    },
  };
});

import {
  getSeoSnapshot,
  __clearSeoCache,
  SITEMAP_PAGE_SIZE,
} from "../src/ext/dx/seo-cache";
import { SitemapPaths, type SitemapSource } from "../src/ext/core-slots";
import { fill } from "../src/ext/slots";
import { escapeXml } from "../src/ext/dx/seo-xml";
import { GET as sitemapIndex } from "../src/app/sitemap.xml/route";
import { GET as sitemapChild } from "../src/app/sitemap/[page]/route";
import robots from "../src/app/robots";
vi.mock("@/ext/dx/public-author", () => ({ publicAuthorName: async (raw: unknown) => (raw === "u1" ? "林編輯" : null) }));
import { GET as feedXml } from "../src/app/feed.xml/route";

type TestEnv = { DB: D1Database };
const d1 = () => (env as TestEnv).DB;

const DX_DDL =
  "CREATE TABLE IF NOT EXISTS declarative_extensions (id TEXT PRIMARY KEY, manifest TEXT NOT NULL, version TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, source TEXT, stylesheet TEXT, installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, scripts_approval TEXT);";
const CONTENTS_DDL =
  "CREATE TABLE IF NOT EXISTS contents (id TEXT PRIMARY KEY, type TEXT NOT NULL, locale TEXT NOT NULL DEFAULT 'en', translation_group TEXT NOT NULL DEFAULT '', slug TEXT, status TEXT NOT NULL DEFAULT 'draft', publish_at INTEGER, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);";

beforeAll(async () => {
  await d1().exec(DX_DDL);
  await d1().exec(CONTENTS_DDL);
});

beforeEach(async () => {
  await d1().exec("DELETE FROM declarative_extensions;");
  await d1().exec("DELETE FROM contents;");
  settingsStore.clear();
  getSettingCalls.count = 0;
  slotState.sources = [];
  slotState.fail = false;
  __clearSeoCache();
});

const GALLERY_MANIFEST = {
  kind: "declarative",
  id: "gallery",
  name: "Gallery",
  version: "1.0.0",
  coreApi: ">=1.11.0",
  contentTypes: [
    {
      name: "item",
      slugField: "title",
      fields: [
        { key: "title", type: "text", label: "Title" },
        { key: "body", type: "text" },
      ],
    },
  ],
  publicRoutes: [
    { pattern: "/gallery", view: "list", contentType: "item" },
    { pattern: "/gallery/:slug", view: "detail", contentType: "item" },
  ],
};

async function insertDx(id: string, manifest: Record<string, unknown>): Promise<void> {
  const now = Date.now();
  await d1()
    .prepare(
      "INSERT INTO declarative_extensions (id, manifest, version, enabled, source, stylesheet, installed_at, updated_at) VALUES (?, ?, '1.0.0', 1, NULL, NULL, ?, ?)",
    )
    .bind(id, JSON.stringify(manifest), now, now)
    .run();
}

async function insertContent(opts: {
  id: string;
  type: string;
  slug: string;
  status?: string;
  locale?: string;
  data: Record<string, unknown>;
  createdAt?: number;
  updatedAt: number;
  publishAt?: number | null;
}): Promise<void> {
  await d1()
    .prepare(
      "INSERT INTO contents (id, type, locale, slug, status, publish_at, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      opts.id,
      opts.type,
      opts.locale ?? "en",
      opts.slug,
      opts.status ?? "published",
      opts.publishAt ?? null,
      JSON.stringify(opts.data),
      opts.createdAt ?? opts.updatedAt,
      opts.updatedAt,
    )
    .run();
}

async function insertPublishedRange(count: number): Promise<void> {
  for (let start = 0; start < count; start += 100) {
    const batch = [];
    for (let i = start; i < Math.min(start + 100, count); i++) {
      const id = `bulk-${String(i).padStart(5, "0")}`;
      batch.push(
        d1()
          .prepare(
            "INSERT INTO contents (id, type, locale, slug, status, publish_at, data, created_at, updated_at) VALUES (?, ?, 'en', ?, 'published', NULL, ?, ?, ?)",
          )
          .bind(id, "gallery.item", `item-${i}`, JSON.stringify({ title: `Item ${i}` }), 1, 1),
      );
    }
    await d1().batch(batch);
  }
}

describe("getSeoSnapshot", () => {
  it("lists published detail entries + the list route, skips drafts, and builds feed items newest-first", async () => {
    await insertDx("gallery", GALLERY_MANIFEST);
    await insertContent({
      id: "e1",
      type: "gallery.item",
      slug: "first-post",
      data: { title: "First post", body: "hello" },
      updatedAt: 1000,
    });
    await insertContent({
      id: "e2",
      type: "gallery.item",
      slug: "second-post",
      data: { title: "Second post" },
      updatedAt: 2000,
      publishAt: 1500,
    });
    await insertContent({
      id: "e3",
      type: "gallery.item",
      slug: "draft-post",
      status: "draft",
      data: { title: "Draft" },
      updatedAt: 3000,
    });

    const snap = await getSeoSnapshot();

    const paths = snap.sitemapUrls.map((u) => u.path);
    expect(paths).toEqual(
      expect.arrayContaining(["/", "/gallery/first-post", "/gallery/second-post", "/gallery"]),
    );
    expect(paths).not.toContain("/gallery/draft-post");

    // newest published first; second-post's date is its publishAt, not its last edit.
    expect(snap.feedItems).toEqual([
      { id: "e2", type: "gallery.item", title: "Second post", path: "/gallery/second-post", pubDate: 1500 },
      { id: "e1", type: "gallery.item", title: "First post", path: "/gallery/first-post", pubDate: 1000 },
    ]);
  });

  it("reflects core.seo.* flags and core.siteUrl from settings", async () => {
    settingsStore.set("core.seo.robots", false);
    settingsStore.set("core.seo.sitemap", false);
    settingsStore.set("core.seo.rss", false);
    settingsStore.set("core.siteUrl", "https://example.com");

    const snap = await getSeoSnapshot();
    expect(snap.robotsEnabled).toBe(false);
    expect(snap.sitemapEnabled).toBe(false);
    expect(snap.rssEnabled).toBe(false);
    expect(snap.siteUrl).toBe("https://example.com");
  });

  it("defaults all three publish flags to true when unset", async () => {
    const snap = await getSeoSnapshot();
    expect(snap.robotsEnabled).toBe(true);
    expect(snap.sitemapEnabled).toBe(true);
    expect(snap.rssEnabled).toBe(true);
  });

  it("caches the snapshot for the TTL window: repeat calls do zero additional settings reads and zero recompute", async () => {
    await insertDx("gallery", GALLERY_MANIFEST);
    await insertContent({
      id: "e1",
      type: "gallery.item",
      slug: "first-post",
      data: { title: "First post" },
      updatedAt: 1000,
    });

    const first = await getSeoSnapshot();
    const callsAfterFirst = getSettingCalls.count;
    expect(callsAfterFirst).toBeGreaterThan(0);

    const second = await getSeoSnapshot();
    // Referential equality is only possible on the cache-hit path (compute
    // always allocates a fresh object) — this proves no recompute happened,
    // which in turn proves zero contents/declarative_extensions queries.
    expect(second).toBe(first);
    expect(getSettingCalls.count).toBe(callsAfterFirst);
  });

  it("recomputes immediately after __clearSeoCache()", async () => {
    await insertDx("gallery", GALLERY_MANIFEST);
    const first = await getSeoSnapshot();
    const callsAfterFirst = getSettingCalls.count;

    __clearSeoCache();
    const second = await getSeoSnapshot();
    expect(second).not.toBe(first);
    expect(getSettingCalls.count).toBeGreaterThan(callsAfterFirst);
  });

  it("recomputes once the TTL window has elapsed", async () => {
    await insertDx("gallery", GALLERY_MANIFEST);
    const nowSpy = vi.spyOn(Date, "now");
    try {
      nowSpy.mockReturnValue(1_000_000);
      const first = await getSeoSnapshot();

      nowSpy.mockReturnValue(1_000_000 + 5 * 60 * 1000 - 1);
      const withinTtl = await getSeoSnapshot();
      expect(withinTtl).toBe(first);

      nowSpy.mockReturnValue(1_000_000 + 5 * 60 * 1000 + 1);
      const afterTtl = await getSeoSnapshot();
      expect(afterTtl).not.toBe(first);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("skips list routes whose pattern has a param segment (nothing to substitute for a sitemap URL)", async () => {
    await insertDx("gallery", {
      ...GALLERY_MANIFEST,
      publicRoutes: [
        { pattern: "/gallery/:category", view: "list", contentType: "item" },
        { pattern: "/gallery/:slug", view: "detail", contentType: "item" },
      ],
    });
    const snap = await getSeoSnapshot();
    expect(snap.sitemapUrls.some((u) => u.path.includes(":"))).toBe(false);
  });

  it("deduplicates the one public sitemap URL shared by two locale rows", async () => {
    await insertDx("gallery", GALLERY_MANIFEST);
    await insertContent({
      id: "en-about",
      type: "gallery.item",
      locale: "en",
      slug: "about",
      data: { title: "About" },
      updatedAt: 1000,
    });
    await insertContent({
      id: "zh-about",
      type: "gallery.item",
      locale: "zh-Hant",
      slug: "about",
      data: { title: "關於" },
      updatedAt: 2000,
    });

    const urls = (await getSeoSnapshot()).sitemapUrls.filter(
      (url) => url.path === "/gallery/about",
    );
    expect(urls).toEqual([{ path: "/gallery/about", lastModified: 2000 }]);
  });

  it("中文 slug:sitemap <loc> 與 RSS <link> 是 percent-encoded 的合法 URL", async () => {
    await insertDx("gallery", GALLERY_MANIFEST);
    await insertContent({
      id: "zh-1",
      type: "gallery.item",
      locale: "zh-Hant",
      slug: "春季新品-2026",
      data: { title: "春季新品 2026" },
      updatedAt: 1000,
    });
    settingsStore.set("core.siteUrl", "https://cms.test");
    const encoded = `https://cms.test/gallery/${encodeURIComponent("春季新品-2026")}`;

    const snap = await getSeoSnapshot();
    expect(snap.sitemapUrls.map((u) => u.path)).toContain(
      `/gallery/${encodeURIComponent("春季新品-2026")}`,
    );

    const child = await sitemapChild(new Request("https://cms.test/sitemap/0.xml"), {
      params: Promise.resolve({ page: "0.xml" }),
    });
    const childXml = await child.text();
    const locs = [...childXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(locs).toContain(encoded);

    const feed = await feedXml();
    const feedText = await feed.text();
    expect(feedText).toContain(`<link>${encoded}</link>`);
    expect(feedText).toContain(`<guid isPermaLink="true">${encoded}</guid>`);
    // 標題照原文輸出(text node,只跳脫 XML 保留字),只有網址要編碼。
    expect(feedText).toContain("<title>春季新品 2026</title>");
    // 每一個 <loc> / <link> 都只含 ASCII —— 原始中文字不會出現在網址裡。
    for (const url of [...locs, ...[...feedText.matchAll(/<link>([^<]+)<\/link>/g)].map((m) => m[1])]) {
      expect(url).toMatch(/^[\x21-\x7e]+$/);
    }
  });

  it("serves a sitemap index whose reachable child pages cover every published URL", async () => {
    await insertDx("gallery", GALLERY_MANIFEST);
    await insertPublishedRange(SITEMAP_PAGE_SIZE + 1);
    settingsStore.set("core.siteUrl", "https://cms.test");

    const index = await sitemapIndex();
    const indexXml = await index.text();
    const childLocs = [...indexXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(childLocs).toEqual([
      "https://cms.test/sitemap/0.xml",
      "https://cms.test/sitemap/1.xml",
    ]);

    const childXml = await Promise.all(
      childLocs.map(async (loc) => {
        const page = loc.match(/\/(\d+\.xml)$/)?.[1];
        expect(page).toBeTruthy();
        const response = await sitemapChild(new Request(loc), {
          params: Promise.resolve({ page: page! }),
        });
        expect(response.status).toBe(200);
        return response.text();
      }),
    );
    const urls = childXml.flatMap((xml) =>
      [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]),
    );

    // 10,001 detail pages + the home page + the static /gallery list route; no gaps or duplicate URLs.
    expect(urls).toHaveLength(SITEMAP_PAGE_SIZE + 3);
    expect(new Set(urls).size).toBe(SITEMAP_PAGE_SIZE + 3);
    expect(urls).toContain("https://cms.test/");
    expect(urls).toContain("https://cms.test/gallery/item-0");
    expect(urls).toContain("https://cms.test/gallery/item-10000");
    expect(urls).toContain("https://cms.test/gallery");
  });
});

describe("escapeXml", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("escapes all five reserved XML characters", () => {
    expect(escapeXml(`<a href="x">Tom & Jerry's "quote"</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&apos;s &quot;quote&quot;&lt;/a&gt;",
    );
  });

  it("leaves plain text untouched", () => {
    expect(escapeXml("Hello world")).toBe("Hello world");
  });
});

// 1.75.0:內容型別的頁面核心自己會列;站台或插件自己寫的頁面(核心不知道它們存在)從插槽 SitemapPaths 報。
describe("getSeoSnapshot — pages reported through the SitemapPaths slot", () => {
  const site = (...sources: SitemapSource[]) => [{ extId: "site", layer: "site", fills: [fill(SitemapPaths, (paths) => [...paths, ...sources])] }];
  const paths = async () => (await getSeoSnapshot()).sitemapUrls.map((u) => u.path);

  it("lists reported paths after the home page and list routes, once each", async () => {
    await insertDx("gallery", GALLERY_MANIFEST);
    slotState.sources = site("/privacy", "/gallery", "/privacy", async () => ["/products/mix"], () => ["/about"]);
    expect(await paths()).toEqual(["/", "/gallery", "/privacy", "/products/mix", "/about"]);
  });

  it("is unchanged when nothing is reported", async () => {
    expect(await paths()).toEqual(["/"]);
  });

  it("only takes same-site paths, and writes them as valid URL paths", async () => {
    slotState.sources = site(
      "https://elsewhere.test/x",
      "//elsewhere.test",
      "/\\elsewhere.test",
      "privacy",
      42 as never,
      "/關於?from=menu#top",
      async () => ["/ok", "https://elsewhere.test/y", null as never],
    );
    expect(await paths()).toEqual(["/", "/%E9%97%9C%E6%96%BC?from=menu", "/ok"]);
  });

  it("a source that throws, or a fill that returns something else, loses only itself", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      slotState.sources = site("/privacy", async () => { throw new Error("settings down"); }, () => "not a list" as never);
      expect(await paths()).toEqual(["/", "/privacy"]);
      __clearSeoCache();
      slotState.sources = [{ extId: "site", layer: "site", fills: [fill(SitemapPaths, () => "broken" as never)] }];
      expect(await paths()).toEqual(["/"]);
    } finally {
      logged.mockRestore();
    }
  });

  it("a source that never answers is dropped after a few seconds instead of blocking the sitemap", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      slotState.sources = site("/privacy", () => new Promise<string[]>(() => {}));
      const pending = paths();
      await vi.advanceTimersByTimeAsync(3100);
      expect(await pending).toEqual(["/", "/privacy"]);
    } finally {
      vi.useRealTimers();
      logged.mockRestore();
    }
  });

  it("still builds the sitemap when the plugin runtime cannot be loaded", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      slotState.fail = true;
      expect(await paths()).toEqual(["/"]);
    } finally {
      logged.mockRestore();
    }
  });
});

// 照 RFC 9309 判斷:對得上的規則裡最長的贏,一樣長時 allow 贏。
function crawlable(rules: { allow?: string | string[]; disallow?: string | string[] }, path: string): boolean {
  const longest = (list: string | string[] | undefined) =>
    Math.max(-1, ...[list ?? []].flat().filter((rule) => path.startsWith(rule)).map((rule) => rule.length));
  return longest(rules.allow) >= longest(rules.disallow);
}

describe("robots.txt", () => {
  it("lets crawlers fetch the images pages show, and nothing else under /api", async () => {
    const { rules } = await robots();
    const rule = [rules].flat()[0];
    for (const path of ["/", "/blog/hello", "/api/files/core/2026/01/a.jpg?w=640", "/api/og/blog/post/hello?v=1"]) {
      expect(crawlable(rule, path), path).toBe(true);
    }
    for (const path of ["/admin", "/admin/ext/blog", "/api/users", "/api/ext/blog/post", "/api/content/x"]) {
      expect(crawlable(rule, path), path).toBe(false);
    }
  });

  it("still blocks everything when search engines are not allowed", async () => {
    settingsStore.set("core.seo.robots", false);
    expect(await robots()).toEqual({ rules: { userAgent: "*", disallow: "/" } });
  });
});

describe("feed.xml", () => {
  const NEWS = {
    ...GALLERY_MANIFEST,
    id: "news",
    name: "News",
    contentTypes: [
      {
        name: "post",
        slugField: "title",
        fields: [
          { key: "title", type: "text", required: true },
          { key: "cover", type: "media" },
          { key: "author", type: "text" },
          { key: "publishedAt", type: "date" },
          { key: "body", type: "richtext" },
        ],
      },
    ],
    publicRoutes: [{ pattern: "/news/:slug", view: "detail", contentType: "post" }],
  };
  const DAY = 86_400_000;
  const paragraph = (text: string, marks?: unknown[]) => ({ type: "paragraph", content: [{ type: "text", text, ...(marks ? { marks } : {}) }] });

  it("editing an old post neither moves it nor changes its date", async () => {
    await insertDx("news", NEWS);
    await insertContent({ id: "old", type: "news.post", slug: "old", data: { title: "Old" }, createdAt: DAY, updatedAt: 90 * DAY });
    await insertContent({ id: "new", type: "news.post", slug: "new", data: { title: "New" }, createdAt: 2 * DAY, updatedAt: 2 * DAY });
    // 匯入的舊文章:今天才建立,自己寫了發佈日期。
    await insertContent({ id: "imported", type: "news.post", slug: "imported", data: { title: "Imported", author: "u1", publishedAt: DAY / 2 }, createdAt: 80 * DAY, updatedAt: 80 * DAY });
    await insertContent({ id: "bad", type: "news.post", slug: "bad", data: { title: "Bad date", publishedAt: "soon" }, createdAt: 3, updatedAt: 3 });
    expect((await getSeoSnapshot()).feedItems.map((i) => [i.id, i.pubDate])).toEqual([
      ["new", 2 * DAY], ["old", DAY], ["imported", DAY / 2], ["bad", 3],
    ]);
    expect(await (await feedXml()).text()).toContain("<dc:creator>林編輯</dc:creator>");
  });

  it("carries the full text with absolute addresses, the summary and the cover; nothing can break out of it", async () => {
    settingsStore.set("core.siteUrl", "https://cms.test");
    await insertDx("news", NEWS);
    const body = {
      type: "doc",
      content: [
        paragraph('<script>alert(1)</script> ]]> src="/x"\u0008'),
        paragraph("inside", [{ type: "link", attrs: { href: "/news/other" } }]),
        paragraph("bad", [{ type: "link", attrs: { href: "javascript:alert(1)" } }]),
        { type: "image", attrs: { src: "/api/files/core/2026/01/a.jpg", alt: "A" } },
      ],
    };
    await insertContent({ id: "p", type: "news.post", slug: "p", data: { title: "P", author: "internal-user-id", cover: "core/2026/01/c.jpg", body }, updatedAt: 1 });
    const xml = await (await feedXml()).text();
    const encoded = /<content:encoded>([^<]*)<\/content:encoded>/.exec(xml)![1]!;
    const html = encoded.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
    expect(html).toBe(
      '<p>&lt;script&gt;alert(1)&lt;/script&gt; ]]&gt; src=&quot;/x&quot;</p>' +
        '<p><a href="https://cms.test/news/other">inside</a></p><p>bad</p>' +
        '<img src="https://cms.test/api/files/core/2026/01/a.jpg" alt="A"/>',
    );
    expect(xml).toContain('<media:content url="https://cms.test/api/files/core/2026/01/c.jpg?w=1280&amp;f=jpeg" medium="image"/>');
    expect(xml).toContain("<description>&lt;script&gt;");
    expect(xml).not.toContain("internal-user-id");
  });

  it("text taken back after the list was cached is not sent", async () => {
    await insertDx("news", NEWS);
    await insertContent({ id: "p", type: "news.post", slug: "p", data: { title: "Taken back", body: "secret" }, updatedAt: 1 });
    await getSeoSnapshot();
    await d1().prepare("UPDATE contents SET status = 'draft' WHERE id = 'p'").run();
    const xml = await (await feedXml()).text();
    expect(xml).not.toContain("Taken back");
    expect(xml).not.toContain("secret");
  });
});
