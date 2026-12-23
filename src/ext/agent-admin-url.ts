/**
 * 工具結果裡的後台網址(`adminUrl`)。只收站內的 /admin/…:結果可能帶著別人寫的內容,而
 * 這會變成面板上的一個連結。server 與面板共用,所以不相依任何東西。
 */
export function adminUrlOf(result: unknown): string | undefined {
  const url = typeof result === "object" && result !== null ? (result as { adminUrl?: unknown }).adminUrl : undefined;
  return typeof url === "string" && /^\/admin\/[\w\-./?=&%]*$/.test(url) && !url.includes("..") ? url : undefined;
}
