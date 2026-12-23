import { cache } from "react";
import type { Metadata } from "next";
import { draftMode } from "next/headers";
import { getSetting } from "@/lib/settings";
import { getSiteCurrency } from "@/lib/units-server";
import { originOf } from "@/lib/site-origins";
import { getLocale } from "@/lib/i18n/server";
import { resolveLocalizedString, type LocalizedString } from "@/lib/i18n/localized";
import { format, getMessages } from "@/lib/i18n/index";
import type { DeclarativeContentType } from "./manifest";
import { publicAuthorName } from "./public-author";
import { publicEntryBySlug } from "./public-entry";
import { listPagePath } from "./route-matcher";
import {
  breadcrumbJsonLd,
  entryDescription,
  entryImageKey,
  entryJsonLd,
  entryKind,
  entryMetadata,
  entryPrice,
  entryTitle,
  jsonLdText,
  pageTitle,
  plainMetadata,
  publishedDate,
  shareImage,
  type Crumb,
  type EntrySeo,
  type SeoSite,
} from "./seo-metadata";
import { loadMediaDims } from "./views/media-dims";

// 公開頁的 metadata 與 JSON-LD:讀資料的那一半(怎麼組在 seo-metadata.ts)。interpret.tsx 把它們掛在
// 宣告式插件的公開路由上。跟頁面一起算、一起存,所以同樣不讀 cookies()、headers()。
//
// 站台要改,走原本的路:值的插槽 PublicMetadata 在這之後跑,拿到的就是這裡給的 metadata。登記了自己的
// 詳情 / 列表元件(overrides.ts)的插件,metadata 照給,JSON-LD 不自動印 —— 它可能已經印了更完整的一份;
// 要用核心這一份的話在元件裡放 <EntryJsonLd>。

/** 每一頁都一樣的部分。同一次渲染只讀一次。 */
export const getSeoSite = cache(async (): Promise<SeoSite> => {
  const [title, siteUrl, currency, feed] = await Promise.all([
    getSetting<unknown>("core.siteTitle", ""), // 沒設過就是空的:預設的產品名不是這個站的名字
    getSetting<unknown>("core.siteUrl", ""),
    getSiteCurrency(),
    getSetting<boolean>("core.seo.rss", true),
  ]);
  return { origin: originOf(siteUrl), title: typeof title === "string" ? title.trim() : "", currency, feed: feed !== false };
});

export interface DetailSeoRoute {
  extId: string;
  contentType: DeclarativeContentType;
  /** 同一個型別的列表頁(麵包屑的中間那一層);沒有就沒有那一層。 */
  list: { path: string; label: LocalizedString } | null;
  /** manifest 有宣告分享圖模板(沒有封面的內容用它)。 */
  ogTemplate: boolean;
}

/** 訪客看得到的那一筆;沒有、或是草稿(而且不是在預覽)就是 null,頁面自己會是 404 或轉址。 */
async function loadEntrySeo(route: DetailSeoRoute, slug: string, path: string): Promise<{ seo: EntrySeo; draft: boolean } | null> {
  const { extId, contentType: ct } = route;
  const entry = await publicEntryBySlug(`${extId}.${ct.name}`, slug);
  if (!entry) return null;
  const draft = entry.status !== "published";
  if (draft && !(await draftMode()).isEnabled) return null;

  const imageKey = entryImageKey(ct, entry.data);
  const [site, author, dims] = await Promise.all([
    getSeoSite(),
    publicAuthorName(entry.data["author"]),
    loadMediaDims(imageKey ? [imageKey] : []),
  ]);
  const ogImage = {
    url: `${site.origin}/api/og/${extId}/${ct.name}/${encodeURIComponent(slug)}?v=${entry.updatedAt}`,
    width: 1200,
    height: 630,
  };
  return {
    draft,
    seo: {
      kind: entryKind(ct),
      path,
      title: entryTitle(ct, entry),
      description: entryDescription(ct, entry.data),
      image: imageKey ? shareImage(site.origin, imageKey, dims.get(imageKey)) : route.ogTemplate ? ogImage : null,
      author,
      publishedAt: publishedDate(ct, entry.data),
      modifiedAt: entry.updatedAt,
      price: entryPrice(ct, entry.data, site.currency),
    },
  };
}

export async function detailMetadata(route: DetailSeoRoute, slug: string, path: string): Promise<Metadata> {
  const found = await loadEntrySeo(route, slug, path);
  if (!found) return {};
  const metadata = entryMetadata(found.seo, await getSeoSite());
  return found.draft ? { ...metadata, robots: { index: false, follow: false } } : metadata;
}

/** 麵包屑的第一層:站名,還沒取名就用網域。 */
function homeCrumb(site: SeoSite): Crumb {
  return { name: site.title || new URL(site.origin).host, path: "/" };
}

function JsonLd({ data }: { data: readonly unknown[] }) {
  return data.map((item, i) => (
    <script key={i} type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdText(item) }} />
  ));
}

/** 一筆已發佈內容的結構化資料(Article / Product 與麵包屑)。伺服器元件。 */
export async function EntryJsonLd({ route, slug, path }: { route: DetailSeoRoute; slug: string; path: string }) {
  const [found, site, locale] = await Promise.all([loadEntrySeo(route, slug, path), getSeoSite(), getLocale()]);
  if (!found || found.draft || !site.origin) return null;
  const crumbs = [
    homeCrumb(site),
    ...(route.list
      ? [{ name: resolveLocalizedString(route.list.label, locale) ?? route.contentType.name, path: route.list.path }]
      : []),
    { name: found.seo.title, path },
  ];
  return <JsonLd data={entryJsonLd(found.seo, crumbs, site)} />;
}

/** 列表頁與表單頁:型別的名稱當標題;第 2 頁起標題帶頁碼,canonical 是那一頁自己。 */
export async function typePageMetadata(ct: DeclarativeContentType, path: string, page = 1): Promise<Metadata> {
  const [site, locale] = await Promise.all([getSeoSite(), getLocale()]);
  const label = resolveLocalizedString(ct.label, locale) ?? ct.name;
  const title = page > 1 ? format(getMessages(locale)["publicList.pageTitle"], { title: label, page }) : label;
  return plainMetadata({ title, path: listPagePath(path, page) }, site);
}

export async function ListJsonLd({ contentType, path }: { contentType: DeclarativeContentType; path: string }) {
  const [site, locale] = await Promise.all([getSeoSite(), getLocale()]);
  if (!site.origin) return null;
  const name = resolveLocalizedString(contentType.label, locale) ?? contentType.name;
  return <JsonLd data={[breadcrumbJsonLd([homeCrumb(site), { name, path }], site)]} />;
}

/**
 * 首頁沒有 route 接(filter:publicHome 或歡迎頁)時的預設:canonical 與分享卡。不給 title:根 layout 本來就
 * 給站名,而站台的 PublicMetadata 可能拿「沒有 title」認首頁。
 */
export async function homeMetadata(): Promise<Metadata> {
  const [site, description] = await Promise.all([getSeoSite(), getSetting<unknown>("core.siteDescription", "")]);
  if (!site.origin || !site.title) return {};
  const { title: _title, ...metadata } = plainMetadata(
    { title: site.title, path: "/", ...(typeof description === "string" && description.trim() ? { description: description.trim() } : {}) },
    site,
  );
  void _title;
  return metadata;
}

/**
 * 宣告式插件的頁面標題後面接上站名(「標題 | 站名」),在 PublicMetadata 的每一步之後才接:站台自己的步驟
 * 改過標題(多半就是加後綴)就用它的,不再接一次。
 */
export async function withSiteTitle(metadata: Metadata, base: Metadata): Promise<Metadata> {
  if (typeof metadata.title !== "string" || metadata.title !== base.title) return metadata;
  return { ...metadata, title: pageTitle(metadata.title, await getSeoSite()) };
}
