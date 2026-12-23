"use client";

import { useEffect } from "react";

// 有還沒存檔的內容時,離開之前先問一聲。關分頁與重新整理有 beforeunload;後台的連結是前端
// 換頁,瀏覽器不會問,所以在 window 的 capture 階段攔點擊(比 next/link 早)。程式自己換頁
// (搜尋、登出)的地方先呼叫 confirmLeave()。瀏覽器的上一頁攔不住,靠本機副本找回來。

let unsaved: string | null = null;
/** 剛剛已經答應離開:整頁換頁的連結不要再跳一次 beforeunload。 */
let allowed = false;

/** 沒有未存的內容,或使用者答應離開 → true。`message` 換掉預設的問法。 */
export function confirmLeave(message?: string): boolean {
  if (unsaved === null) return true;
  if (!window.confirm(message ?? unsaved)) return false;
  allowed = true;
  window.setTimeout(() => {
    allowed = false;
  }, 1000);
  return true;
}

/** 這次點擊會不會讓目前這一頁消失。 */
export function leavesPage(event: MouseEvent, here: string): boolean {
  if (event.defaultPrevented || event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  const link = (event.target as Element | null)?.closest?.("a[href]");
  if (!link) return false;
  const target = link.getAttribute("target");
  if ((target && target !== "_self") || link.hasAttribute("download")) return false;
  const from = new URL(here);
  const to = new URL(link.getAttribute("href") ?? "", from);
  // 別的網站是整頁換頁,beforeunload 會問;同一頁的 #錨點 不算離開。
  return to.origin === from.origin && (to.pathname !== from.pathname || to.search !== from.search);
}

export function useLeaveGuard(active: boolean, message: string): void {
  useEffect(() => {
    if (!active) return;
    unsaved = message;
    const onClick = (event: MouseEvent) => {
      if (!leavesPage(event, window.location.href) || confirmLeave()) return;
      event.preventDefault();
      event.stopPropagation();
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (allowed) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("click", onClick, true);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      unsaved = null;
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [active, message]);
}
