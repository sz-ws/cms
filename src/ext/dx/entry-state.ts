// 內容在後台看起來的狀態。資料庫只有 draft / published 兩種,加上草稿可以排一個發佈時間
// (publish_at);「已排程」就是有時間的草稿。編輯看到的是三種:草稿、已排程、已發佈。
// 純函式:server 與 client 都用。

export const ENTRY_STATES = ["published", "scheduled", "draft"] as const;
export type EntryState = (typeof ENTRY_STATES)[number];

export function entryState(status: string, publishAt: number | null | undefined): EntryState {
  if (status === "published") return "published";
  return typeof publishAt === "number" ? "scheduled" : "draft";
}

/**
 * ContentQuery 的 filter.status 收得下的值(可以用逗號併成一個字串,符合任一個就算):
 *   published / draft   資料庫的狀態,draft 包含已排程的(一直以來的意思)
 *   scheduled           已排程的草稿
 *   unscheduled         沒有排程的草稿
 */
export const STATUS_FILTERS = ["published", "draft", "scheduled", "unscheduled"] as const;
export type StatusFilterValue = (typeof STATUS_FILTERS)[number];

/** 後台的狀態 → filter 的值:畫面上的「草稿」不含已排程的。 */
export const stateFilter = (state: EntryState): StatusFilterValue => (state === "draft" ? "unscheduled" : state);
