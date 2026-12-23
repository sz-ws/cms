import { loadFeedEntries } from "@/ext/dx/feed-entries";
import { getFeedSnapshot, resolveSiteOrigin } from "@/ext/dx/seo-cache";
import { escapeXml } from "@/ext/dx/seo-xml";

export const dynamic = "force-dynamic";

// SEO 基礎:RSS 2.0 feed。core.seo.rss 關閉 → 404(視同未提供此端點)。最近
// 發佈的 50 筆:清單來自 seo-cache 的快照,全文、作者與封面由 feed-entries 讀。
// guid 是網址:換成 id 會讓每一筆在讀者那裡都變成新文章一次。這是一般 Route Handler(非 metadata route 特殊檔),可自訂
// Cache-Control——搭配 seo-cache 的 isolate TTL(5 分鐘),兩層一致。
export async function GET(): Promise<Response> {
  const snap = await getFeedSnapshot();
  if (!snap.rssEnabled) {
    return new Response("Not found", { status: 404 });
  }

  const origin = await resolveSiteOrigin(snap.siteUrl);
  const channelLink = origin || "/";

  const entries = await loadFeedEntries(snap, origin);
  const itemsXml = snap.feedItems
    .flatMap((item) => {
      const entry = entries.get(item.id);
      if (!entry) return []; // 快照之後才收回去的
      const link = `${origin}${item.path}`;
      return [
        "    <item>",
        `      <title>${escapeXml(item.title)}</title>`,
        `      <link>${escapeXml(link)}</link>`,
        `      <guid isPermaLink="true">${escapeXml(link)}</guid>`,
        `      <pubDate>${new Date(item.pubDate).toUTCString()}</pubDate>`,
        ...(entry.author ? [`      <dc:creator>${escapeXml(entry.author)}</dc:creator>`] : []),
        ...(entry.description ? [`      <description>${escapeXml(entry.description)}</description>`] : []),
        ...(entry.image ? [`      <media:content url="${escapeXml(entry.image)}" medium="image"/>`] : []),
        ...(entry.html ? [`      <content:encoded>${escapeXml(entry.html)}</content:encoded>`] : []),
        "    </item>",
      ].join("\n");
    })
    .join("\n");

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:media="http://search.yahoo.com/mrss/">',
    "  <channel>",
    `    <title>${escapeXml(snap.siteTitle)}</title>`,
    `    <link>${escapeXml(channelLink)}</link>`,
    `    <description>${escapeXml(snap.siteDescription)}</description>`,
    itemsXml,
    "  </channel>",
    "</rss>",
  ].join("\n");

  return new Response(xml, {
    headers: {
      "content-type": "application/rss+xml; charset=utf-8",
      "cache-control": "public, s-maxage=300, stale-while-revalidate=3600",
    },
  });
}
