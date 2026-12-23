import { AGENT_SELECTION_MAX } from "@/ext/agent-page-request";
import { AGENT_SELECTION_KEY, withStorage } from "./persist-keys";

// 從一頁打開助理時,人在那一頁選取的字怎麼帶過去。路徑在網址裡(?page=),選取的字不放網址
// (會留在瀏覽紀錄與伺服器的紀錄裡),放這台電腦的 localStorage:助理多半開在新分頁。
// 登出時跟對話一起清掉(persist-keys.ts)。

/** 放超過這麼久就不算「剛剛選的」。 */
const MAX_AGE_MS = 60 * 60_000;

const clip = (text: string): string => [...text.trim()].slice(0, AGENT_SELECTION_MAX / 2).join("");

/** 現在選取的字。輸入框裡的選取不在 window.getSelection() 裡(各家瀏覽器不同),另外問;密碼欄不讀。 */
export function currentSelection(): string {
  const active = document.activeElement;
  if (active instanceof HTMLTextAreaElement || (active instanceof HTMLInputElement && active.type !== "password")) {
    const { selectionStart: start, selectionEnd: end, value } = active;
    return start !== null && end !== null && end > start ? clip(value.slice(start, end)) : "";
  }
  return clip(window.getSelection()?.toString() ?? "");
}

export function storeSelection(path: string, text: string): void {
  withStorage(undefined, (storage) => {
    if (text) storage.setItem(AGENT_SELECTION_KEY, JSON.stringify({ path, text, at: Date.now() }));
    else storage.removeItem(AGENT_SELECTION_KEY);
  });
}

/** 為這一頁留下的選取。別頁的、太久的、讀不懂的都當作沒有。 */
export function readSelection(path: string, now = Date.now()): string | null {
  return withStorage(null, (storage) => {
    const raw = storage.getItem(AGENT_SELECTION_KEY);
    const saved = raw ? (JSON.parse(raw) as { path?: unknown; text?: unknown; at?: unknown } | null) : null;
    if (!saved || saved.path !== path || typeof saved.text !== "string" || typeof saved.at !== "number") return null;
    return now - saved.at < MAX_AGE_MS && now >= saved.at ? clip(saved.text) || null : null;
  });
}
