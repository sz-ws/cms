import type { KeyboardEvent } from "react";

const PRESSABLE = new Set(["submit", "button", "reset", "image", "file"]);

/**
 * 掛在編輯表單的 onKeyDown:單行輸入框按 Enter 不送出表單。瀏覽器預設會送,標題打到一半按
 * 一下就存檔,已發佈的文章直接上線。輸入法選字的 Enter 也一併擋掉(Safari 在組字結束之後
 * 才送 keydown,分不出來);擋的只是送出,選字照常。
 *
 * 只管真的在這個表單裡的輸入框:對話框是 portal,React 事件會冒泡到這裡,但它們有自己的表單。
 */
export function stopEnterSubmit(event: KeyboardEvent<HTMLFormElement>): void {
  if (event.key !== "Enter" && event.keyCode !== 13) return;
  const target = event.target as HTMLElement;
  if (target.tagName !== "INPUT" || PRESSABLE.has((target as HTMLInputElement).type)) return;
  if (event.currentTarget.contains(target)) event.preventDefault();
}
