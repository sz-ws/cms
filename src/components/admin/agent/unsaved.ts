import { useSyncExternalStore } from "react";
import { localDraftKey, readDrafts } from "@/ext/dx/views/local-draft";

// 編輯器裡還沒存的內容,在這台電腦有一份副本(ext/dx/views/local-draft.ts)。面板看那一份,就知道
// 助理要改的那一筆是不是正開著、還有沒存的字 —— 同一個瀏覽器的另一個分頁也看得到,不必問 server。

function subscribe(notify: () => void): () => void {
  window.addEventListener("storage", notify);
  window.addEventListener("focus", notify);
  return () => {
    window.removeEventListener("storage", notify);
    window.removeEventListener("focus", notify);
  };
}

/** 這位管理員在這台電腦上,這一筆有沒有還沒儲存的修改。 */
export function useUnsaved(userId: string, entry: { type: string; id: string } | undefined): boolean {
  return useSyncExternalStore(
    subscribe,
    () => entry !== undefined && readDrafts(localDraftKey(userId, entry.type, entry.id)).length > 0,
    () => false,
  );
}
