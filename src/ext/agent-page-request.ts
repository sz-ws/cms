// 助理是從哪一頁打開的:瀏覽器與 server 之間的約定。零相依,後台每一頁的頂欄都會載入它。
// 認出那一頁是什麼在 dx/agent-page.ts(server)。

export interface AgentPage {
  kind: "entry" | "new" | "list" | "page";
  /** 認得的那個路徑(後台編輯頁只留 id)。 */
  path: string;
  /** "<extId>.<typeName>"。kind = page 沒有。 */
  type?: string;
  /** 型別的名稱(後台語言)。 */
  typeLabel?: string;
  id?: string;
  /** 那一筆的標題,或後台頁的名稱。 */
  title?: string;
  status?: "draft" | "published";
  /** 收件匣:別人寄來的訊息。 */
  inbox?: boolean;
}

/** 瀏覽器送的只有這兩樣:路徑,與人在那一頁選取的字。 */
export interface AgentPageRequest {
  path?: string;
  selection?: string;
}

export const AGENT_PAGE_PATH_MAX = 1000;
/** 一次帶多少選取的字。 */
export const AGENT_SELECTION_MAX = 2000;

/** 打開面板、帶著目前這一頁。 */
export const agentPageHref = (path: string): string => `/admin/agent?page=${encodeURIComponent(path)}`;
