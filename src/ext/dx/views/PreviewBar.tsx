"use client";

import { useEffect, useState } from "react";
import { AskAssistantLink } from "@/components/admin/agent/AskAssistantLink";

// 草稿預覽時,網站底部的一列:現在看的是預覽、怎麼回編輯器、怎麼結束。只在 draft mode 的那次
// 逐請求渲染裡出現(DetailView.tsx),存起來給訪客的頁面沒有它。
//
// 能不能編輯、有沒有小幫手跟登入的人有關。公開頁渲染時不能讀 session,所以出現之後再問
// (src/ext/META.md「Public pages」)。問不到就只有「結束預覽」。

interface PreviewLinks {
  edit: string | null;
  agent: boolean;
  /** 這一頁還沒發佈:結束預覽後看不到它。 */
  draft: boolean;
}

export interface PreviewBarLabels {
  label: string;
  note: string;
  edit: string;
  exit: string;
  ask: string;
}

const LINK = "inline-flex h-9 items-center rounded-lg px-3 text-[13px] font-medium text-white/80 transition-colors duration-150 hover:bg-white/10 hover:text-white";

/** `path`:這一頁在網站上的路徑。 */
export function PreviewBar({ path, labels }: { path: string; labels: PreviewBarLabels }) {
  const [found, setFound] = useState<{ path: string; links: PreviewLinks } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/preview/links?path=${encodeURIComponent(path)}`, { signal: controller.signal })
      .then((res) => (res.ok ? (res.json() as Promise<PreviewLinks>) : null))
      .then((links) => {
        if (links) setFound({ path, links });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [path]);

  const links = found?.path === path ? found.links : null;
  return (
    <aside
      aria-label={labels.label}
      className="fixed inset-x-3 bottom-3 z-50 mx-auto flex w-fit max-w-[calc(100vw-1.5rem)] flex-wrap items-center justify-center gap-x-1 gap-y-0.5 rounded-xl bg-neutral-900 p-1.5 text-white shadow-lg"
    >
      <p className="w-full px-2.5 py-1 text-center text-[12.5px] text-white/70 sm:w-auto">{labels.note}</p>
      {links?.edit && (
        <a href={links.edit} className={LINK}>
          {labels.edit}
        </a>
      )}
      {links?.agent && <AskAssistantLink path={path} label={labels.ask} newTab className={LINK} />}
      <a href={`/api/preview?exit=1&path=${encodeURIComponent(links?.draft ? "/" : path)}`} className={LINK}>
        {labels.exit}
      </a>
    </aside>
  );
}
