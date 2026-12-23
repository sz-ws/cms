// 狀態 pill 的樣式。admin.tsx(server,碰資料庫)與 client 元件(訂單明細)共用,所以單獨一個檔。

export const PILL =
  "inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium";
export const PILL_GREEN =
  "bg-[rgba(16,145,90,0.10)] text-[rgb(18,124,88)] shadow-[inset_0_0_0_1px_rgba(16,145,90,0.16)]";
export const PILL_AMBER =
  "bg-amber-500/10 text-amber-700 shadow-[inset_0_0_0_1px_rgba(217,119,6,0.18)]";
export const PILL_RED =
  "bg-red-600/10 text-red-700 shadow-[inset_0_0_0_1px_rgba(220,38,38,0.16)]";
export const PILL_NEUTRAL = "bg-black/[0.04] text-black/55";
