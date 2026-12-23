import type { Metadata } from "next";
import type { JSONContent } from "@tiptap/core";
import { isTransformableKey, variantUrl } from "@/lib/image-variants";
import { PUBLISHED_DATE_KEYS } from "@/lib/schema";
import { isCurrencyCode } from "@/lib/units";
import type { ContentEntry } from "../capabilities";
import type { DeclarativeContentType, DeclarativeField } from "./manifest";
import { isMediaKey } from "./media-key";
import { toDoc } from "./fields/richtext-schema";
import { displayValue, pickTitleField } from "./views/field-utils";

// 公開頁的標題、描述、canonical、分享卡與結構化資料(JSON-LD)。純函式,資料由 public-seo.tsx 讀好交進來。
//
// 規則:
//   - 只寫資料裡真的有的東西。沒有摘要也沒有內文就沒有描述;沒有價格就沒有 offers;沒有發佈日期欄位就
//     沒有 datePublished(建立時間不是發佈時間);庫存、評分、品牌一律不猜。
//   - 絕對網址只從「網站網址」(core.siteUrl)來。頁面是存起來給每個人的,不能看請求的 Host;沒設就不寫
//     canonical、og:url、分享圖與 JSON-LD(它們都要絕對網址)。

/** 每一頁都一樣的部分。 */
export interface SeoSite {
  /** 網站網址的 origin;沒設是 ""。 */
  origin: string;
  title: string;
  /** 站台幣別(core.currency)。 */
  currency: string;
  /** 有開 RSS。 */
  feed: boolean;
}

export interface SeoImage {
  url: string;
  width?: number;
  height?: number;
}

export type EntryKind = "article" | "product" | "page";

/** 一筆內容給搜尋引擎與分享卡看的樣子。 */
export interface EntrySeo {
  kind: EntryKind;
  /** 站內路徑(已編碼)。 */
  path: string;
  title: string;
  description: string | null;
  image: SeoImage | null;
  author: string | null;
  publishedAt: number | null;
  modifiedAt: number;
  price: { amount: number; currency: string } | null;
}

export interface Crumb {
  name: string;
  path: string;
}

const DESCRIPTION_MAX = 160;
const SUMMARY_KEYS = ["excerpt", "summary", "description", "tagline", "subtitle"];
const BODY_KEYS = ["body", "content"];
const ARTICLE_TYPES = new Set(["post", "article", "news", "story", "blog"]);
const PRODUCT_TYPES = new Set(["product", "goods"]);
const SHARE_IMAGE_WIDTH = 1280;
const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "gif", "webp", "avif"]);

/** 只看得出來的才算:型別名稱,或內文加上作者 / 發佈日期欄位。其餘就是一般的頁面。 */
export function entryKind(ct: DeclarativeContentType): EntryKind {
  const name = ct.name.replace(/s$/, "");
  if (PRODUCT_TYPES.has(ct.name) || PRODUCT_TYPES.has(name)) return "product";
  if (ARTICLE_TYPES.has(ct.name) || ARTICLE_TYPES.has(name)) return "article";
  const has = (type: DeclarativeField["type"], key?: string) =>
    ct.fields.some((f) => f.type === type && (key === undefined || f.key === key));
  const dated = has("date", "publishedAt") || ct.fields.some((f) => f.key === "author");
  return has("richtext") && dated ? "article" : "page";
}

export function entryTitle(ct: DeclarativeContentType, entry: ContentEntry): string {
  const field = pickTitleField(ct.fields, ct.slugField);
  const title = field ? displayValue(field, entry.data[field.key]).trim() : "";
  return title || entry.slug || entry.id;
}

/** 收空白、照字(不是 UTF-16 單位)截斷,emoji 不會被切一半。 */
export function shorten(text: string, max = DESCRIPTION_MAX): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : clean;
}

/** 內文的純文字:同一段裡的字直接相連(中文粗體前後不該多空格),段與段之間才空一格。 */
function richtextSummary(value: unknown): string {
  const blocks: string[] = [];
  const inline = (node: JSONContent): string =>
    node.type === "text" ? (node.text ?? "") : node.type === "hardBreak" ? " " : (node.content ?? []).map(inline).join("");
  const walk = (node: JSONContent): void => {
    if (node.type === "codeBlock") return;
    if (node.type === "paragraph" || node.type === "heading") blocks.push(inline(node));
    else (node.content ?? []).forEach(walk);
  };
  walk(toDoc(value));
  return shorten(blocks.join(" "));
}

/** 摘要類的文字欄;沒有就取內文開頭;都沒有是 null。 */
export function entryDescription(ct: DeclarativeContentType, data: Record<string, unknown>): string | null {
  for (const key of SUMMARY_KEYS) {
    const field = ct.fields.find((f) => f.key === key && f.type === "text");
    const value = field ? data[key] : undefined;
    if (typeof value === "string" && value.trim()) return shorten(value);
  }
  const bodies = ct.fields.filter((f) => f.type === "richtext");
  const body = BODY_KEYS.map((key) => bodies.find((f) => f.key === key)).find((f) => f !== undefined) ?? bodies[0];
  return (body && richtextSummary(data[body.key])) || null;
}

/** 分享圖用的檔案:第一個有圖的 media 欄,再來是第一個有圖的 gallery。 */
export function entryImageKey(ct: DeclarativeContentType, data: Record<string, unknown>): string | null {
  const usable = (v: unknown): v is string =>
    typeof v === "string" && isMediaKey(v) && IMAGE_EXTS.has(v.slice(v.lastIndexOf(".") + 1).toLowerCase());
  for (const f of ct.fields) if (f.type === "media" && usable(data[f.key])) return data[f.key] as string;
  for (const f of ct.fields) {
    const found = f.type === "gallery" && Array.isArray(data[f.key]) ? (data[f.key] as unknown[]).find(usable) : undefined;
    if (found) return found;
  }
  return null;
}

/** 媒體檔 → 分享圖。JPEG:聊天軟體的預覽不一定看得懂 webp / avif。 */
export function shareImage(origin: string, key: string, dims?: { width?: number; height?: number }): SeoImage {
  const transformable = isTransformableKey(key);
  const url = `${origin}${transformable ? variantUrl(key, { width: SHARE_IMAGE_WIDTH, format: "jpeg" }) : variantUrl(key)}`;
  if (dims?.width === undefined || dims.height === undefined) return { url };
  const scale = transformable ? Math.min(1, SHARE_IMAGE_WIDTH / dims.width) : 1;
  return { url, width: Math.round(dims.width * scale), height: Math.round(dims.height * scale) };
}

function timestamp(value: unknown): number | null {
  const ms = typeof value === "number" ? value : typeof value === "string" && value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? ms : null;
}

/** 這個型別放發佈日期的欄位,依優先順序。 */
export function publishedDateKeys(ct: DeclarativeContentType): string[] {
  return PUBLISHED_DATE_KEYS.filter((key) => ct.fields.some((f) => f.key === key && f.type === "date"));
}

/** 店家填的發佈日期;沒有這種欄位或沒填就是 null。 */
export function publishedDate(ct: DeclarativeContentType, data: Record<string, unknown>): number | null {
  for (const key of publishedDateKeys(ct)) {
    const at = timestamp(data[key]);
    if (at !== null) return at;
  }
  return null;
}

/** `price` 數字欄。幣別看這一筆自己的 currency 欄(認得的代碼),沒有就是站台幣別。 */
export function entryPrice(
  ct: DeclarativeContentType,
  data: Record<string, unknown>,
  siteCurrency: string,
): EntrySeo["price"] {
  if (!ct.fields.some((f) => f.key === "price" && f.type === "number")) return null;
  const amount = data["price"];
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) return null;
  return { amount, currency: isCurrencyCode(data["currency"]) ? data["currency"] : siteCurrency };
}

/** 瀏覽器分頁的標題:「標題 | 站名」。什麼時候接見 public-seo.tsx 的 withSiteTitle。 */
export function pageTitle(title: string, site: Pick<SeoSite, "title">): string {
  return !site.title || title === site.title ? title : `${title} | ${site.title}`;
}

function alternates(path: string, site: SeoSite): Metadata["alternates"] {
  return {
    canonical: `${site.origin}${path}`,
    ...(site.feed ? { types: { "application/rss+xml": [{ url: `${site.origin}/feed.xml`, title: site.title }] } } : {}),
  };
}

/** 列表、表單、首頁這種沒有自己一筆資料的頁面。description 不給時沿用站台描述。 */
export function plainMetadata(page: { title: string; path: string; description?: string }, site: SeoSite): Metadata {
  return {
    title: page.title,
    ...(site.origin ? { alternates: alternates(page.path, site) } : {}),
    openGraph: {
      type: "website",
      title: page.title,
      ...(page.description ? { description: page.description } : {}),
      ...(site.title ? { siteName: site.title } : {}),
      ...(site.origin ? { url: `${site.origin}${page.path}` } : {}),
    },
  };
}

export function entryMetadata(seo: EntrySeo, site: SeoSite): Metadata {
  const shared = {
    title: seo.title,
    ...(seo.description ? { description: seo.description } : {}),
    ...(site.title ? { siteName: site.title } : {}),
    ...(site.origin ? { url: `${site.origin}${seo.path}` } : {}),
    ...(site.origin && seo.image ? { images: [{ ...seo.image, alt: seo.title }] } : {}),
  };
  return {
    title: seo.title,
    // null = 不沿用站台描述:那句話說的是整個網站,不是這一篇。
    description: seo.description,
    ...(seo.author ? { authors: [{ name: seo.author }] } : {}),
    ...(site.origin ? { alternates: alternates(seo.path, site) } : {}),
    openGraph:
      seo.kind === "article"
        ? {
            type: "article",
            ...shared,
            ...(seo.publishedAt !== null ? { publishedTime: new Date(seo.publishedAt).toISOString() } : {}),
            modifiedTime: new Date(seo.modifiedAt).toISOString(),
          }
        : { type: "website", ...shared },
  };
}

type JsonLd = Record<string, unknown>;

export function breadcrumbJsonLd(crumbs: readonly Crumb[], site: SeoSite): JsonLd {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map((crumb, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: crumb.name,
      item: `${site.origin}${crumb.path}`,
    })),
  };
}

/** 這一頁的結構化資料。沒有網站網址就沒有(每一種都要絕對網址)。 */
export function entryJsonLd(seo: EntrySeo, crumbs: readonly Crumb[], site: SeoSite): JsonLd[] {
  if (!site.origin) return [];
  const url = `${site.origin}${seo.path}`;
  const common = {
    ...(seo.description ? { description: seo.description } : {}),
    ...(seo.image ? { image: [seo.image.url] } : {}),
  };
  const out: JsonLd[] = [];
  if (seo.kind === "article") {
    out.push({
      "@context": "https://schema.org",
      "@type": "Article",
      headline: seo.title,
      ...common,
      ...(seo.publishedAt !== null ? { datePublished: new Date(seo.publishedAt).toISOString() } : {}),
      dateModified: new Date(seo.modifiedAt).toISOString(),
      ...(seo.author ? { author: { "@type": "Person", name: seo.author } } : {}),
      ...(site.title ? { publisher: { "@type": "Organization", name: site.title, url: site.origin } } : {}),
      mainEntityOfPage: url,
    });
  }
  if (seo.kind === "product") {
    out.push({
      "@context": "https://schema.org",
      "@type": "Product",
      name: seo.title,
      ...common,
      url,
      ...(seo.price
        ? { offers: { "@type": "Offer", price: seo.price.amount, priceCurrency: seo.price.currency, url } }
        : {}),
    });
  }
  out.push(breadcrumbJsonLd(crumbs, site));
  return out;
}

const ESCAPES: Record<string, string> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};

/**
 * 放進 <script type="application/ld+json"> 的字串。內容是編輯打的字,所以 `</script>`、`<!--` 都不能原樣出現:
 * 換成 JSON 的 \u 跳脫,解析出來的值一樣。
 */
export function jsonLdText(data: unknown): string {
  return JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, (c) => ESCAPES[c]!);
}
