"use client";

import { FileText, Quote, X } from "lucide-react";
import type { AgentPage } from "@/ext/agent-page-request";
import { useT } from "@/lib/i18n/I18nProvider";
import type { MessageKey } from "@/lib/i18n/index";
import { useUnsaved } from "./unsaved";

// 輸入框上面的小標籤:這次對話帶著哪一頁、哪一段選取的字。看得到才知道「這一篇」指的是什麼,
// 不要就拿掉。

function pageLabel(page: AgentPage, t: ReturnType<typeof useT>): string {
  if (page.kind === "page") return page.title ?? page.path;
  return t(`agent.page.${page.kind}`, { type: page.typeLabel ?? "", title: page.title ?? "" });
}

function Chip({ icon: Icon, hint, text, removeKey, onRemove }: {
  icon: typeof FileText;
  hint: string;
  text: string;
  removeKey: MessageKey;
  onRemove: () => void;
}) {
  const t = useT();
  return (
    <span className="inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-[calc(8px*var(--admin-radius-scale,1))] bg-ink/[0.045] pl-2.5 text-[12px] text-ink/70">
      <Icon aria-label={hint} className="size-3.5 shrink-0 text-ink/40" />
      <span title={text} className="min-w-0 truncate">{text}</span>
      <button
        type="button"
        onClick={onRemove}
        aria-label={t(removeKey)}
        title={t(removeKey)}
        className="flex size-8 shrink-0 items-center justify-center rounded-[calc(8px*var(--admin-radius-scale,1))] text-ink/35 transition-colors duration-150 hover:bg-ink/[0.05] hover:text-ink/80"
      >
        <X className="size-3.5" />
      </button>
    </span>
  );
}

export function PageChips({ userId, page, selection, onRemovePage, onRemoveSelection }: {
  userId: string;
  page: AgentPage | null;
  selection: string | null;
  onRemovePage: () => void;
  onRemoveSelection: () => void;
}) {
  const t = useT();
  const unsaved = useUnsaved(userId, page?.type && page.id ? { type: page.type, id: page.id } : undefined);
  if (!page && !selection) return null;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap gap-1.5">
        {page && <Chip icon={FileText} hint={t("agent.page.label")} text={pageLabel(page, t)} removeKey="agent.page.remove" onRemove={onRemovePage} />}
        {selection && (
          <Chip icon={Quote} hint={t("agent.page.selection")} text={selection} removeKey="agent.page.removeSelection" onRemove={onRemoveSelection} />
        )}
      </div>
      {unsaved && <p className="px-1 text-[11.5px] leading-relaxed text-amber-800">{t("agent.page.unsaved")}</p>}
    </div>
  );
}
