import { cache } from "react";
import type { ContentEntry } from "../capabilities";
import { getContentProvider } from "./runtime";

/**
 * 公開詳情頁讀的那一筆(不看狀態,呼叫端自己擋草稿)。頁面本身、它的 metadata 與結構化資料各問一次,
 * 同一次渲染裡只查一次 D1。
 */
export const publicEntryBySlug = cache(
  async (type: string, slug: string): Promise<ContentEntry | null> =>
    (await getContentProvider()).getBySlug(type, slug),
);
