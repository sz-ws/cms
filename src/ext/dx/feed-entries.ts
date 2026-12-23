import { and, eq, inArray } from "drizzle-orm";
import type { ReactNode } from "react";
import { db } from "@/lib/db";
import { contents } from "@/lib/schema";
import { publicAuthorName } from "./public-author";
import { parseEntryData, type FeedSnapshot } from "./seo-cache";
import { entryDescription, entryImageKey, shareImage } from "./seo-metadata";
import { renderRichtext } from "./views/richtext-render";

// feed 每一筆的內容:摘要、作者、封面、全文。清單與日期在 seo-cache.ts 的快照裡;這裡只讀要輸出的那幾筆,
// 而且再確認一次仍是已發佈(快照最多舊五分鐘,這段時間收回去的不能把全文送出去)。

/** 全文超過這麼多字就只給摘要。 */
const FULL_TEXT_MAX = 100_000;

export interface FeedEntry {
  description: string | null;
  author: string | null;
  image: string | null;
  /** 全文的 HTML,網址都是絕對的;沒有內文、或還沒設網站網址是 null。 */
  html: string | null;
}

/**
 * 頁面上的 HTML → feed 裡的 HTML:網址補成絕對的,拿掉只對頁面有意義的屬性。React 把文字與屬性值裡的
 * 引號都跳脫了,所以 `<` 開頭的標籤裡、引號包住的才會是屬性,內文寫了一樣的字不會被改到。
 */
export function feedHtml(html: string, origin: string): string {
  return html.replace(/<[a-z][^<>]*>/gi, (tag) =>
    tag
      .replace(/ (?:class|loading|decoding|srcset|sizes|target)="[^"]*"/gi, "")
      .replace(/ (src|href)="\//g, ` $1="${origin}/`),
  );
}

export async function loadFeedEntries(snap: FeedSnapshot, origin: string): Promise<Map<string, FeedEntry>> {
  const ids = snap.feedItems.map((item) => item.id);
  const out = new Map<string, FeedEntry>();
  if (ids.length === 0) return out;
  const rows = await db()
    .select({ id: contents.id, type: contents.type, data: contents.data })
    .from(contents)
    .where(and(inArray(contents.id, ids), eq(contents.status, "published")));
  // 動態載入:Next 不准 route 靜態 import react-dom/server。
  const { renderToStaticMarkup } = await import("react-dom/server");
  const authors = new Map<unknown, Promise<string | null>>();

  for (const row of rows) {
    const ct = snap.detailTypes.get(row.type);
    if (!ct) continue;
    const data = parseEntryData(row.data);
    if (!authors.has(data["author"])) authors.set(data["author"], publicAuthorName(data["author"]));
    const imageKey = origin ? entryImageKey(ct, data) : null;
    const bodies: ReactNode[] = ct.fields
      .filter((f) => f.type === "richtext")
      .map((f) => renderRichtext(data[f.key], { origins: [origin] }));
    const html = origin ? feedHtml(bodies.map((body) => renderToStaticMarkup(body)).join(""), origin) : "";
    out.set(row.id, {
      description: entryDescription(ct, data),
      author: await authors.get(data["author"])!,
      image: imageKey ? shareImage(origin, imageKey).url : null,
      html: html && html.length <= FULL_TEXT_MAX ? html : null,
    });
  }
  return out;
}
