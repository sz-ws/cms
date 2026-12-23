import { and, asc, desc, eq, gt, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { contents } from "@/lib/schema";
import { getSetting } from "@/lib/settings";
import { parseManifest } from "./manifest";
import { enabledCompatibleManifests } from "./enabled-manifests";
import type { DeclarativeContentType } from "./manifest";
import { displayValue, pickTitleField } from "./views/field-utils";
import { publishedDateKeys } from "./seo-metadata";
import { allowedPublicRoutes } from "./submission";
import { detailPath } from "./route-matcher";
import { SitemapPaths } from "../core-slots";
import { isSitePath } from "../site-path";

// SEO 基礎(robots.txt / sitemap.xml / feed.xml)共用的 isolate 內 TTL cache。
// 三個公開端點都經 getSeoSnapshot() 讀資料:settings(core.seo.* / core.siteUrl /
// core.siteTitle / core.siteDescription)+ declarative manifest 掃描(哪些 content
// type 有 detail/list public route)+ 一輪 keyset paged `contents` 查詢,全部包進同一份
// snapshot。TTL(5 分鐘)內重複呼叫 = 直接回傳快取物件,零 settings 讀、零 contents
// 查詢——照 src/lib/oidc.ts 的 discoveryCache precedent(isolate 內 Map + at 時戳,
// 非 next/cache,worker isolate 存活期間有效)。
//
// 為何直查 `contents` 而不是走 CoreContentProvider.query():provider.query() 的
// perPage 上限是 100(單一 content type 分頁用),sitemap 需要跨多個 content type 聚合，
// 所以用 `type IN (...)` 的 keyset 掃描。sitemap 的每個 child page 直接讀同一份
// snapshot，不會因為 crawler 請了第 N 個 child 就重做第 N 次 D1 掃描。RSS 的最近 50
// 筆照發佈日期排(不是最後修改),另外查一次。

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

export interface SeoSnapshot {
  robotsEnabled: boolean;
  sitemapEnabled: boolean;
  rssEnabled: boolean;
  siteUrl: string;
  siteTitle: string;
  siteDescription: string;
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
  slug: string | null;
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

/** 最新發佈的 FEED_MAX 筆。 */
async function loadFeedItems(byType: ReadonlyMap<string, DetailRouteInfo>): Promise<FeedItem[]> {
  if (byType.size === 0) return [];
  // 每個型別的發佈日期欄不一樣,所以依 type 分支;不是數字的值(壞資料)當沒填。
  const fallback = sql`coalesce(${contents.publishAt}, ${contents.createdAt})`;
  const branches = [...byType.values()].flatMap(({ type, contentType }) => {
    const keys = publishedDateKeys(contentType);
    if (keys.length === 0) return [];
    const stored = keys.map((key) => {
      const path = `$.${key}`;
      return sql`CASE WHEN json_type(${contents.data}, ${path}) IN ('integer', 'real') THEN json_extract(${contents.data}, ${path}) END`;
    });
    return [sql`WHEN ${type} THEN coalesce(${sql.join([...stored, fallback], sql`, `)})`];
  });
  const publishedAt = branches.length > 0
    ? sql<number>`CASE ${contents.type} ${sql.join(branches, sql` `)} ELSE ${fallback} END`
    : sql<number>`${fallback}`;
  const rows = await db()
    .select({ id: contents.id, type: contents.type, slug: contents.slug, data: contents.data, publishedAt: publishedAt.as("published_at") })
    .from(contents)
    .where(and(inArray(contents.type, [...byType.keys()]), eq(contents.status, "published")))
    .orderBy(sql`published_at DESC`, asc(contents.id))
    .limit(FEED_MAX);

  const items = new Map<string, FeedItem>(); // 多語內容可共用網址,只留一筆
  for (const row of rows) {
    const info = byType.get(row.type);
    if (!row.slug || !info) continue;
    const path = detailPath(info.base, row.slug);
    if (items.has(path)) continue;
    const titleField = pickTitleField(info.contentType.fields, info.contentType.slugField);
    const title = titleField ? displayValue(titleField, parseEntryData(row.data)[titleField.key]).trim() : "";
    items.set(path, { id: row.id, type: row.type, title: title || row.slug, path, pubDate: row.publishedAt });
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

async function computeSnapshot(): Promise<SeoSnapshot> {
  const [robotsEnabled, sitemapEnabled, rssEnabled, siteUrl, siteTitle, siteDescription] =
    await Promise.all([
      getSetting<boolean>("core.seo.robots", true),
      getSetting<boolean>("core.seo.sitemap", true),
      getSetting<boolean>("core.seo.rss", true),
      getSetting<string>("core.siteUrl", ""),
      getSetting<string>("core.siteTitle", "My Site"),
      getSetting<string>("core.siteDescription", ""),
    ]);

  const { detailRoutes, listPaths } = await buildRouteIndex();
  const byType = new Map(detailRoutes.map((r) => [r.type, r] as const));
  const types = [...byType.keys()];

  const sitemapUrls: SitemapUrl[] = [];
  const feedItems = rssEnabled ? await loadFeedItems(byType) : [];
  const sitemapPathSet = new Set<string>();

  // updated_at 相同在實務很常見，必須再以 id 打破平手；兩個欄位組成 cursor，才不會
  // 在下一個 D1 page 漏列或重列。絕不用 OFFSET，避免頁數愈深掃描愈慢。
  let after: { updatedAt: number; id: string } | null = null;
  if (types.length > 0) {
    for (;;) {
      const conditions: SQL[] = [
        inArray(contents.type, types),
        eq(contents.status, "published"),
      ];
      if (after) {
        conditions.push(
          or(
            lt(contents.updatedAt, after.updatedAt),
            and(eq(contents.updatedAt, after.updatedAt), gt(contents.id, after.id)),
          )!,
        );
      }
      const rows: SitemapContentRow[] = await db()
        .select({
          id: contents.id,
          type: contents.type,
          slug: contents.slug,
          updatedAt: contents.updatedAt,
        })
        .from(contents)
        .where(and(...conditions))
        .orderBy(desc(contents.updatedAt), asc(contents.id))
        .limit(SITEMAP_PAGE_SIZE);

      if (rows.length === 0) break;
      for (const row of rows) {
        if (!row.slug) continue;
        const info = byType.get(row.type);
        if (!info) continue;
        // sitemap <loc> / RSS <link> 必須是合法 URL:中文 slug 要 percent-encode,
        // 不能原樣塞進 XML(見 detailPath)。
        const path = detailPath(info.base, row.slug);
        // 多語內容可合法共用 slug，但目前 public detail route 不帶 locale。保留排序靠前
        // (最新) 的 lastmod，避免 sitemap 重覆同一 canonical URL。
        if (!sitemapPathSet.has(path)) {
          sitemapPathSet.add(path);
          sitemapUrls.push({ path, lastModified: row.updatedAt });
        }
      }

      const tail: SitemapContentRow = rows[rows.length - 1]!;
      after = { updatedAt: tail.updatedAt, id: tail.id };
      if (rows.length < SITEMAP_PAGE_SIZE) break;
    }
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
    sitemapPages.push({
      id: sitemapPages.length,
      urls,
      // rows 已按 updatedAt DESC 走，list route 則是 snapshot 的 now；取 max 可涵蓋兩者。
      lastModified: Math.max(...urls.map((url) => url.lastModified)),
    });
  }

  return {
    robotsEnabled,
    sitemapEnabled,
    rssEnabled,
    siteUrl,
    siteTitle,
    siteDescription,
    sitemapUrls,
    sitemapPages,
    feedItems,
    detailTypes: new Map(detailRoutes.map((r) => [r.type, r.contentType])),
  };
}

let cache: { at: number; value: SeoSnapshot } | null = null;

/** robots.ts / sitemap routes / feed.xml route 共用的入口。TTL 內回傳同一個快取物件
 * (referential equality——測試靠這點驗證「零重算」,不必額外 mock DB 呼叫計數)。 */
export async function getSeoSnapshot(): Promise<SeoSnapshot> {
  const now = Date.now();
  if (cache && now - cache.at < TTL_MS) return cache.value;
  const value = await computeSnapshot();
  cache = { at: now, value };
  return value;
}

/** 測試用:清 isolate 內 SEO snapshot cache(同 oidc.ts __clearOidcCaches precedent)。 */
export function __clearSeoCache(): void {
  cache = null;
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
