/**
 * 內文看起來是空的:編輯器把字刪光之後留下的是「一個空段落」的 Tiptap 文件,不是沒有值。
 * 只有空的段落與標題才算;圖片、分隔線、清單都是內容。零相依(dirty 比較與存檔共用)。
 */
export function isBlankRichtext(value: unknown): boolean {
  if (typeof value !== "object" || value === null || (value as { type?: unknown }).type !== "doc") return false;
  const { content } = value as { content?: unknown };
  if (!Array.isArray(content)) return true;
  return content.every((node: { type?: unknown; content?: unknown } | null) => {
    if (node?.type !== "paragraph" && node?.type !== "heading") return false;
    return !Array.isArray(node.content) || node.content.length === 0;
  });
}
