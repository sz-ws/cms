// SEO feed(RSS 2.0)XML 跳脫。title/link/description/guid 皆為 text node,需跳脫
// `& < > " '`;XML 1.0 不准出現的控制字元拿掉(一個就讓整份 feed 讀不了)。
// 純函式,無 I/O——獨立於 seo-cache.ts,方便單元測試。
export function escapeXml(input: string): string {
  return input
    // eslint-disable-next-line no-control-regex -- 就是要找控制字元
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
