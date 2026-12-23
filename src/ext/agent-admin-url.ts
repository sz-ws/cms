// 工具結果裡的後台網址(`adminUrl`)會變成面板上的一個連結,而結果可能帶著別人寫的內容,
// 所以只收站內的 /admin/…。server 與面板共用,不相依任何東西。

/** 是不是站內的後台網址。 */
export function adminPath(url: unknown): string | undefined {
  return typeof url === "string" && /^\/admin\/[\w\-./?=&%]*$/.test(url) && !url.includes("..") ? url : undefined;
}

/** 結果的 adminUrl。站台設了網址時工具回的是完整網址:只留路徑,連結一定留在現在這個後台。 */
export function adminUrlOf(result: unknown): string | undefined {
  const url = typeof result === "object" && result !== null ? (result as { adminUrl?: unknown }).adminUrl : undefined;
  if (typeof url !== "string") return undefined;
  if (!/^https?:\/\//.test(url)) return adminPath(url);
  try {
    const { pathname, search } = new URL(url);
    return adminPath(pathname + search);
  } catch {
    return undefined;
  }
}
