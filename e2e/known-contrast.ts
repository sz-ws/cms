// 已知太淡的字(WCAG AA 要 4.5:1),逐頁列出:字色 on 底色: 標籤與 class。
// 這是待修清單,不是例外:修好一處就刪掉那一行,不要往上加。
export const KNOWN_CONTRAST = {
  login: [
    "#8c8c8c on #ffffff: p mt-0.5 text-[13px] text-black/45",
    "#8c8c8c on #ffffff: p text-[13px] text-black/45",
    "#999999 on #ffffff: span text-[12px] text-black/40 select-none",
  ],
  dashboard: [
    // 頁首的說明
    "#979695 on #fbfaf9: p text-[13.5px] text-ink/40",
    "#979695 on #fbfaf9: p text-[13px] text-ink/40",
    // 卡片標題
    "#808080 on #ffffff: span text-[13px] font-medium text-ink/50",
    "#808080 on #ffffff: span self-start text-[13px] font-medium text-ink/50",
    // 增減百分比旁的小字
    "#52a085 on #e7f4ef: span ml-0.5 font-normal opacity-70",
    // 卡片裡的次要文字
    "#8c8c8c on #ffffff: p text-[12px] text-ink/45",
    "#999999 on #ffffff: div text-[12.5px] text-ink/40",
    "#999999 on #ffffff: div mt-2 flex items-center gap-1.5 text-[12.5px] text-ink/40",
    "#999999 on #ffffff: div mt-0.5 text-[12.5px] text-ink/40",
    "#999999 on #ffffff: div text-[12px] text-ink/40",
    "#999999 on #ffffff: div mt-1 text-[12px] tabular-nums text-ink/40",
    "#999999 on #ffffff: span text-[12px] text-ink/40",
    "#999999 on #ffffff: p text-[12px] text-ink/40",
    // 最近內容的每一列:類型與時間
    "#999999 on #ffffff: span hidden w-[90px] shrink-0 text-[12px] text-ink/40 sm:inline",
    "#a6a6a6 on #ffffff: span w-14 shrink-0 text-right text-[12px] tabular-nums text-ink/35",
  ],
  editor: [
    // 「published」徽章:編輯頁上方,與版本記錄的表格裡
    "#009965 on #d5ebe3: span",
    "#009965 on #d9f0e8: span",
    // 欄位名稱、次要按鈕
    "#999999 on #ffffff: span font-medium",
    "#8a8a89 on #fbfaf9: button group/button inline-...",
    // 版本記錄:說明、表格標題列、「目前」的標籤
    "#a3a3a2 on #fbfaf9: p text-[11.5px] text-black/35 admin:text-ink/35",
    "#a3a3a3 on #fbfbfb: button group/th relative -my-1 inline-flex items-center gap-0.5 py-1 transition-colors hover:text-black/60 admin:hover:text-ink/60",
    "#a3a3a3 on #fbfbfb: th border-b border-black/[0.07] admin:border-ink/[0.07] px-4 py-2.5 text-[11px] font-semibold tracking-[0.06em] whitespace-nowrap text-black/35 admin:text-ink/35 uppercase select-none",
    "#5672e4 on #eef1fc: span rounded-full bg-(--admin-accent)/10 px-2 py-0.5 text-[11px] font-medium text-(--admin-accent)",
  ],
  assistant: [],
  public: [],
} satisfies Record<string, readonly string[]>;
