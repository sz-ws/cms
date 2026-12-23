// Range 與條件請求的解析(RFC 9110 §13、§14)。純函式;/api/files 用它。

export type ByteRange = { offset: number; length?: number } | { suffix: number };

const NUMBER = /^\d{1,15}$/;

/**
 * Range 標頭 → 一段位元組。只認單一段;沒帶、看不懂、好幾段(伺服器可以不理 Range)都回 null,照整份送。
 */
export function parseRange(header: string | null): ByteRange | null {
  const spec = /^bytes=([^,]+)$/i.exec(header?.trim() ?? "")?.[1]?.trim();
  if (!spec) return null;
  const dash = spec.indexOf("-");
  if (dash < 0) return null;
  const from = spec.slice(0, dash).trim();
  const to = spec.slice(dash + 1).trim();
  if (from === "") return NUMBER.test(to) ? { suffix: Number(to) } : null;
  if (!NUMBER.test(from)) return null;
  const offset = Number(from);
  if (to === "") return { offset };
  if (!NUMBER.test(to) || Number(to) < offset) return null;
  return { offset, length: Number(to) - offset + 1 };
}

/** 這一段在長度 size 的檔案裡是哪裡到哪裡(含頭尾);不在檔案裡是 null(416)。 */
export function resolveRange(range: ByteRange, size: number): { start: number; end: number } | null {
  if ("suffix" in range) {
    return range.suffix === 0 || size === 0 ? null : { start: Math.max(0, size - range.suffix), end: size - 1 };
  }
  if (range.offset >= size) return null;
  const end = range.length === undefined ? size - 1 : Math.min(range.offset + range.length, size) - 1;
  return { start: range.offset, end };
}

/** If-None-Match 有沒有對上這個 ETag(弱比較)。 */
export function etagMatches(header: string | null, etag: string): boolean {
  if (header === null) return false;
  const bare = (tag: string) => tag.trim().replace(/^W\//, "");
  return header.trim() === "*" || header.split(",").some((tag) => bare(tag) === bare(etag));
}
