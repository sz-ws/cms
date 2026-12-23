import { cache } from "react";
import { getSetting } from "@/lib/settings";
import type { ContentEntry } from "../capabilities";
import { matchPublicRoute } from "../public-pages";
import type { DeclarativeManifest } from "./manifest";
import { getContentProvider } from "./runtime";

// 公開列表的分頁。網址是 `<列表>/page/<N>`(N ≥ 2;第一頁就是列表自己的網址):存起來的公開頁讀不到
// query string。哪些 N 認得在 route-matcher.ts;超過最後一頁是 404,所以隨便打的頁碼不會多存一份列表。

/** 插件沒有宣告 `perPage` 設定時,一頁幾筆。 */
export const DEFAULT_LIST_PAGE_SIZE = 20;
const LIST_PAGE_SIZE_MAX = 100; // provider.query 的上限

/** 一頁幾筆:manifest 宣告了數字設定 `perPage` 就照它(商品目錄的「每頁商品數」),否則是預設。 */
export async function publicPageSize(extId: string, settings: DeclarativeManifest["settings"]): Promise<number> {
  const field = (settings ?? []).find((f) => f.key === "perPage" && f.type === "number");
  if (!field) return DEFAULT_LIST_PAGE_SIZE;
  const usable = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 1;
  const stored = await getSetting<unknown>(`ext.${extId}.perPage`, field.default);
  const size = usable(stored) ? stored : usable(field.default) ? field.default : DEFAULT_LIST_PAGE_SIZE;
  return Math.min(Math.floor(size), LIST_PAGE_SIZE_MAX);
}

/** 某個型別已發佈的第 page 頁,新的在前。頁面與它的 metadata 各問一次,同一次渲染裡只查一次。 */
export const loadPublicList = cache(
  async (type: string, page: number, perPage: number): Promise<{ items: ContentEntry[]; total: number }> =>
    (await getContentProvider()).query(type, {
      filter: { status: "published" },
      sort: { field: "createdAt", dir: "desc" },
      page,
      perPage,
    }),
);

/**
 * 列表的第一頁現在是不是還由這個插件回答。站台可以用自己的 route 換掉或藏起 `/products`;那時
 * `/products/page/2` 也不該冒出來。
 */
export async function ownsPublicPath(extId: string, segments: readonly string[]): Promise<boolean> {
  const { getExtRuntime } = await import("../loader"); // 動態載入:loader → interpret → 這裡
  return matchPublicRoute((await getExtRuntime()).enabled, segments)?.ext.id === extId;
}
