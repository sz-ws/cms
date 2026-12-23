import { and, asc, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { contents, FEED_DATE_SQL } from "@/lib/schema";
import { getSetting } from "@/lib/settings";
import { parseManifest } from "./manifest";
import { enabledCompatibleManifests } from "./enabled-manifests";
import type { DeclarativeContentType } from "./manifest";
import { displayValue, pickTitleField } from "./views/field-utils";
import { publishedDate } from "./seo-metadata";
import { allowedPublicRoutes } from "./submission";
import { detailPath } from "./route-matcher";
import { SitemapPaths } from "../core-slots";
import { isSitePath } from "../site-path";

// SEO 基礎(robots.txt / sitemap.xml / feed.xml)共用的 isolate 內 TTL cache。
// 資料分四份,各自最多舊 5 分鐘,用到哪一份才讀哪一份:
//   - 設定(core.seo.* / core.siteUrl / core.siteTitle / core.siteDescription)—— robots 只要這份;
//   - 路由(declarative manifest 掃描:哪些 content type 有 detail/list public route);
//   - sitemap(有詳情頁的類型的每一筆已發佈內容);
//   - feed(最近發佈的 50 筆)。
// 以前四份綁成一份:爬蟲每來問一次 robots.txt,冷的 isolate 就把全站內容讀兩遍。
// TTL 內重複呼叫 = 直接回傳快取物件,零 settings 讀、零 contents 查詢 —— 照 src/lib/oidc.ts
// 的 discoveryCache precedent(isolate 內變數 + at 時戳,非 next/cache)。
//
// 為何直查 `contents` 而不是走 CoreContentProvider.query():provider.query() 的
// perPage 上限是 100(單一 content type 分頁用),sitemap 需要跨多個 content type 聚合。
// 排序都在 JS 做或靠索引:SQL 自己排序的話,排的每一列 D1 會再算一次讀取。

const TTL_MS = 5 * 60 * 1000;
/** sitemap 規格上限是 50,000 URLs / 50MB；10,000 留足 URL 與 XML 體積餘裕。 */
export const SITEMAP_PAGE_SIZE = 10_000;
const FEED_MAX = 50;
/** 插槽 SitemapPaths 最多收幾個網址(站台自己寫的頁面不會多;擋住填壞的)。 */
const EXTRA_PATHS_MAX = 500;
/** 一個來源最多等多久;超過就當它沒有報(robots、sitemap、feed 共用這份快照,不能被一個來源卡住)。 */
const SOURCE_TIMEOUT_MS = 3000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

/** 站內路徑 → sitemap 裡的寫法:非 ASCII 的字 percent-encode,# 之後拿掉。 */
function sitemapPath(path: string): string {
  const url = new URL(path, "https://site.invalid");
  return `${url.pathname}${url.search}`;
}

/**
 * 站台或插件另外報的公開網址(插槽 SitemapPaths,1.75.0)。只收站內路徑;一個來源丟錯、或整個插槽填壞了,
 * 只少它報的那些,sitemap 照常。@/ext/loader 動態載入:這個檔會被 robots / sitemap / feed 的路由載入,
 * 不必在載入時就把整套插件帶進來。
 */
async function extraSitemapPaths(): Promise<string[]> {
  try {
    const { getExtRuntime } = await import("@/ext/loader");
    const sources: unknown = (await getExtRuntime()).slots.value(SitemapPaths, []);
    if (!Array.isArray(sources)) return [];
    const lists = await Promise.all(
      sources.map(async (source: unknown): Promise<unknown[]> => {
        if (typeof source !== "function") return [source];
        try {
          const reported: unknown = await withTimeout(Promise.resolve(source()), SOURCE_TIMEOUT_MS);
          return Array.isArray(reported) ? reported : [];
        } catch (error) {
          console.error("[seo] a sitemap source failed", error instanceof Error ? error.name : "error");
          return [];
        }
      }),
    );
    return lists.flat().filter(isSitePath).slice(0, EXTRA_PATHS_MAX).map(sitemapPath);
  } catch (error) {
    console.error("[seo] sitemap paths unavailable", error instanceof Error ? error.name : "error");
    return [];
  }
}

export interface SitemapUrl {
  /** 站內相對路徑(含開頭 "/",slug 段已 percent-encode)。絕對化交給呼叫端
   * (resolveSiteOrigin)。 */
  path: string;
  lastModified: number; // epoch ms
}

export interface SitemapPage {
  /** sitemap index 用的穩定 page id；同一個 TTL snapshot 內永遠對同一批 URL。 */
  id: number;
  urls: SitemapUrl[];
  lastModified: number;
}

export interface FeedItem {
  id: string;
  /** "<extId>.<typeName>" */
  type: string;
  title: string;
  path: string;
  /** epoch ms。發佈日期欄 → publishAt → 建立時間;改內容不會動它,讀者不會再收到一次。 */
  pubDate: number;
}

export interface SeoSettings {
  robotsEnabled: boolean;
  sitemapEnabled: boolean;
  rssEnabled: boolean;
  siteUrl: string;
  siteTitle: string;
  siteDescription: string;
}

export interface SeoSnapshot extends SeoSettings {
  /** 全量資料保留給既有 SEO consumer；child sitemap route 改讀 sitemapPages。 */
  sitemapUrls: SitemapUrl[];
  sitemapPages: SitemapPage[];
  feedItems: FeedItem[];
  /** 有詳情頁的型別("<extId>.<typeName>" → 宣告)。 */
  detailTypes: ReadonlyMap<string, DeclarativeContentType>;
}

interface DetailRouteInfo {
  type: string; // "<extId>.<typeName>"
  base: string; // detail pattern with the trailing :slug segment dropped
  contentType: DeclarativeContentType;
}

interface SitemapContentRow {
  id: string;
  type: string;
  slug: string;
  updatedAt: number;
}

/** pattern 字串(如 "/gallery/:slug")→ 段陣列,並回報是否含 param 段。 */
function splitPattern(pattern: string): { parts: string[]; hasParam: boolean } {
  const parts = pattern.split("/").filter((s) => s.length > 0);
  return { parts, hasParam: parts.some((s) => s.startsWith(":")) };
}

/**
 * 掃描所有 enabled declarative extension 的 manifest,收集:
 *   - detail route → per-type base path(trailing :slug 段去掉,同 relation-resolve.ts
 *     的 detailBase() 邏輯)+ 標題欄(pickTitleField)。
 *   - list route → 直接可列的靜態路徑(含 param 的 pattern 略過——sitemap 不猜值)。
 */
async function buildRouteIndex(): Promise<{
  detailRoutes: DetailRouteInfo[];
  listPaths: string[];
}> {
  // 2.0:loader 排除的插件(coreApi 不相容)的網址不進 sitemap(那些路由已經不存在)。
  const rows = await enabledCompatibleManifests();

  const detailRoutes: DetailRouteInfo[] = [];
  const listPaths: string[] = [];

  for (const row of rows) {
    let json: unknown;
    try {
      json = JSON.parse(row.manifest);
    } catch {
      continue; // §5 精神:壞資料跳過,不讓 SEO 端點連累其他 extension。
    }
    const parsed = parseManifest(json);
    if (!parsed.ok || !parsed.manifest) continue;
    const manifest = parsed.manifest;
    const typesByName = new Map(
      (manifest.contentTypes ?? []).map((ct) => [ct.name, ct] as const),
    );

    for (const pr of allowedPublicRoutes(manifest, manifest.publicRoutes ?? [])) {
      const { parts, hasParam } = splitPattern(pr.pattern);
      if (pr.view === "list") {
        if (!hasParam) listPaths.push(`/${parts.join("/")}`);
        continue;
      }
      if (pr.view !== "detail") continue;
      const ct = typesByName.get(pr.contentType);
      if (!ct) continue;
      parts.pop(); // 去掉尾端 :slug 段
      detailRoutes.push({
        type: `${row.id}.${ct.name}`,
        base: `/${parts.join("/")}`,
        contentType: ct,
      });
    }
  }
  return { detailRoutes, listPaths };
}

/**
 * 最新發佈的 FEED_MAX 筆:每個類型各拿最新的 FEED_MAX 筆(照索引 contents_feed 的順序,不必讀完整個類型),再合起來排。
 * 日期以類型現在宣告的日期欄為準;索引看的是固定的三個欄名,所以只有「欄位已經拿掉、資料裡還留著數字」的內容,
 * 兩者會不一樣 —— 它可能因此排不進這 50 筆,但日期不會寫錯。
 */
async function loadFeedItems(byType: ReadonlyMap<string, DetailRouteInfo>): Promise<FeedItem[]> {
  if (byType.size === 0) return [];
  const conn = db();
  // 述詞的 'published' 寫成字面值:綁成參數的話,partial index 用不上。
  const newest = (type: string) =>
    conn
      .select({ id: contents.id, type: contents.type, slug: contents.slug, data: contents.data, publishAt: contents.publishAt, createdAt: contents.createdAt })
      .from(contents)
      .where(and(eq(contents.type, type), sql`${contents.status} = 'published'`))
      .orderBy(sql.raw(`${FEED_DATE_SQL} DESC`))
      .limit(FEED_MAX);
  const [first, ...others] = [...byType.keys()].map(newest);
  const rows = (await conn.batch([first!, ...others]))
    .flat()
    .map((row) => {
      const data = parseEntryData(row.data);
      const pubDate = publishedDate(byType.get(row.type)!.contentType, data) ?? row.publishAt ?? row.createdAt;
      return { ...row, data, pubDate };
    })
    .sort((a, b) => b.pubDate - a.pubDate || (a.id < b.id ? -1 : 1))
    .slice(0, FEED_MAX);

  const items = new Map<string, FeedItem>(); // 多語內容可共用網址,只留一筆
  for (const row of rows) {
    const info = byType.get(row.type);
    if (!row.slug || !info) continue;
    const path = detailPath(info.base, row.slug);
    if (items.has(path)) continue;
    const titleField = pickTitleField(info.contentType.fields, info.contentType.slugField);
    const title = titleField ? displayValue(titleField, row.data[titleField.key]).trim() : "";
    items.set(path, { id: row.id, type: row.type, title: title || row.slug, path, pubDate: row.pubDate });
  }
  return [...items.values()];
}

/** 壞資料當空的:標題落回 slug。 */
export function parseEntryData(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 一個類型裡有網址的已發佈內容,照 (slug, rowid) 往後翻:contents_type_slug 就是這個順序,不必排序,也不用 OFFSET。 */
function sitemapRows(type: string, after: { slug: string; rowid: number } | null) {
  const conditions: SQL[] = [eq(contents.type, type), isNotNull(contents.slug), sql`${contents.status} = 'published'`];
  if (after) conditions.push(sql`(${contents.slug}, rowid) > (${after.slug}, ${after.rowid})`);
  return db()
    .select({ id: contents.id, slug: contents.slug, updatedAt: contents.updatedAt, rowid: sql<number>`rowid` })
    .from(contents)
    .where(and(...conditions))
    .orderBy(asc(contents.slug), sql`rowid`)
    .limit(SITEMAP_PAGE_SIZE);
}

/** 有詳情頁的類型的每一筆已發佈內容,最近改的在前。 */
async function publishedEntries(types: readonly string[]): Promise<SitemapContentRow[]> {
  if (types.length === 0) return [];
  // 每個類型的第一頁一趟拿齊;超過一頁的類型再往後翻。
  const [first, ...others] = types.map((type) => sitemapRows(type, null));
  const firstPages = await db().batch([first!, ...others]);
  const all: SitemapContentRow[] = [];
  for (const [i, type] of types.entries()) {
    let rows = firstPages[i] ?? [];
    for (;;) {
      for (const row of rows) if (row.slug) all.push({ id: row.id, type, slug: row.slug, updatedAt: row.updatedAt });
      const tail = rows[rows.length - 1];
      if (!tail?.slug || rows.length < SITEMAP_PAGE_SIZE) break;
      rows = await sitemapRows(type, { slug: tail.slug, rowid: tail.rowid });
    }
  }
  return all.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
}

async function buildSitemap(): Promise<{ urls: SitemapUrl[]; pages: SitemapPage[] }> {
  const { byType, listPaths } = await seoRoutes();
  const sitemapUrls: SitemapUrl[] = [];
  const sitemapPathSet = new Set<string>();
  for (const row of await publishedEntries([...byType.keys()])) {
    // sitemap <loc> / RSS <link> 必須是合法 URL:中文 slug 要 percent-encode,
    // 不能原樣塞進 XML(見 detailPath)。
    const path = detailPath(byType.get(row.type)!.base, row.slug);
    // 多語內容可合法共用 slug，但目前 public detail route 不帶 locale。保留排序靠前
    // (最新) 的 lastmod，避免 sitemap 重覆同一 canonical URL。
    if (sitemapPathSet.has(path)) continue;
    sitemapPathSet.add(path);
    sitemapUrls.push({ path, lastModified: row.updatedAt });
  }

  // list route 本身也進 sitemap(不含 lastModified 語意,落 now)。首頁每個站都有
  // ((public)/page.tsx 或站台自己的首頁),也一起列進去。最後是站台或插件另外報的頁面(1.75.0)。
  const now = Date.now();
  for (const p of ["/", ...listPaths, ...(await extraSitemapPaths())]) {
    if (sitemapPathSet.has(p)) continue;
    sitemapPathSet.add(p);
    sitemapUrls.push({ path: p, lastModified: now });
  }

  const sitemapPages: SitemapPage[] = [];
  for (let start = 0; start < sitemapUrls.length; start += SITEMAP_PAGE_SIZE) {
    const urls = sitemapUrls.slice(start, start + SITEMAP_PAGE_SIZE);
    // 內容已按 updatedAt DESC 走，list route 則是 snapshot 的 now；取 max 可涵蓋兩者。
    let lastModified = 0;
    for (const url of urls) lastModified = Math.max(lastModified, url.lastModified);
    sitemapPages.push({ id: sitemapPages.length, urls, lastModified });
  }
  return { urls: sitemapUrls, pages: sitemapPages };
}

const clearers: (() => void)[] = [];

/** TTL 內回傳同一個物件;過了才重算。 */
function memo<T>(compute: () => Promise<T>): () => Promise<T> {
  let cached: { at: number; value: T } | null = null;
  clearers.push(() => {
    cached = null;
  });
  return async () => {
    const now = Date.now();
    if (cached && now - cached.at < TTL_MS) return cached.value;
    const value = await compute();
    cached = { at: now, value };
    return value;
  };
}

/** robots.txt 只要這一份:不讀任何內容。 */
export const getSeoSettings = memo(async (): Promise<SeoSettings> => {
  const [robotsEnabled, sitemapEnabled, rssEnabled, siteUrl, siteTitle, siteDescription] =
    await Promise.all([
      getSetting<boolean>("core.seo.robots", true),
      getSetting<boolean>("core.seo.sitemap", true),
      getSetting<boolean>("core.seo.rss", true),
      getSetting<string>("core.siteUrl", ""),
      getSetting<string>("core.siteTitle", "My Site"),
      getSetting<string>("core.siteDescription", ""),
    ]);
  return { robotsEnabled, sitemapEnabled, rssEnabled, siteUrl, siteTitle, siteDescription };
});

const seoRoutes = memo(async () => {
  const { detailRoutes, listPaths } = await buildRouteIndex();
  return {
    listPaths,
    byType: new Map(detailRoutes.map((r) => [r.type, r] as const)),
    detailTypes: new Map(detailRoutes.map((r) => [r.type, r.contentType] as const)),
  };
});

const sitemapData = memo(buildSitemap);
const feedData = memo(async () => loadFeedItems((await seoRoutes()).byType));

export type SitemapSnapshot = SeoSettings & Pick<SeoSnapshot, "sitemapPages">;
export type FeedSnapshot = SeoSettings & Pick<SeoSnapshot, "feedItems" | "detailTypes">;

/** sitemap 的 route 用。關掉 sitemap 時不讀內容。 */
export async function getSitemapSnapshot(): Promise<SitemapSnapshot> {
  const settings = await getSeoSettings();
  return { ...settings, sitemapPages: settings.sitemapEnabled ? (await sitemapData()).pages : [] };
}

/** feed.xml 用。關掉 RSS 時不讀內容。 */
export async function getFeedSnapshot(): Promise<FeedSnapshot> {
  const settings = await getSeoSettings();
  if (!settings.rssEnabled) return { ...settings, feedItems: [], detailTypes: new Map() };
  return { ...settings, feedItems: await feedData(), detailTypes: (await seoRoutes()).detailTypes };
}

let whole: { parts: readonly unknown[]; value: SeoSnapshot } | null = null;

/** 四份合起來。核心自己的 route 用上面比較小的那幾支;每一份都沒重算時回傳同一個物件。 */
export async function getSeoSnapshot(): Promise<SeoSnapshot> {
  const settings = await getSeoSettings();
  const { detailTypes } = await seoRoutes();
  const feedItems = settings.rssEnabled ? await feedData() : [];
  const sitemap = await sitemapData();
  const parts = [settings, detailTypes, settings.rssEnabled && feedItems, sitemap];
  if (whole?.parts.every((part, i) => part === parts[i])) return whole.value;
  whole = {
    parts,
    value: { ...settings, sitemapUrls: sitemap.urls, sitemapPages: sitemap.pages, feedItems, detailTypes },
  };
  return whole.value;
}

/** 測試用:清 isolate 內 SEO cache(同 oidc.ts __clearOidcCaches precedent)。 */
export function __clearSeoCache(): void {
  for (const clear of clearers) clear();
  whole = null;
}

/**
 * 絕對 URL 的 origin:core.siteUrl 有效時優先(https/http),否則退回本次 request
 * 的 host header(next/headers,僅在有 request context 的 route 內可用)。三個 SEO
 * 端點都走這支,確保「擇一並一致」。取不到任何 origin(無 siteUrl 且測試/無 host
 * header 情境)回傳空字串,呼叫端自行決定 fallback(相對路徑)。
 */
export async function resolveSiteOrigin(siteUrl: string): Promise<string> {
  if (siteUrl) {
    try {
      const u = new URL(siteUrl);
      if (u.protocol === "https:" || u.protocol === "http:") return u.origin;
    } catch {
      // 忽略無效 siteUrl,退回 request host。
    }
  }
  try {
    const { headers } = await import("next/headers");
    const h = await headers();
    const host = h.get("host");
    return host ? `https://${host}` : "";
  } catch {
    return ""; // 無 request context(如非 route 環境的單元測試)。
  }
}
