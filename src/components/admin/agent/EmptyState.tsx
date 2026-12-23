"use client";

import { ArrowUp } from "lucide-react";
import { useT } from "@/lib/i18n/I18nProvider";
import { RingDot } from "@/components/admin/dashboard/RingDot";
import type { AgentPage } from "@/ext/agent-page-request";

/** 站上現有的東西算出來的建議(ext/dx/agent-suggestions.ts)。page 是跟打開的那一頁有關的。 */
export interface AgentSuggestions {
  page: readonly string[];
  site: readonly string[];
}

const SUGGESTIONS_MAX = 4;

/** 選取的字 → 那一頁 → 整個網站。拿掉標籤,跟它有關的建議也一起拿掉。 */
export function shownSuggestions(
  suggestions: AgentSuggestions,
  page: AgentPage | null,
  selection: string | null,
  t: ReturnType<typeof useT>,
): string[] {
  const all = [
    ...(selection ? [t("agent.suggest.selection.improve"), t("agent.suggest.selection.shorten")] : []),
    ...(page ? suggestions.page : []),
    ...suggestions.site,
  ];
  return [...new Set(all)].slice(0, SUGGESTIONS_MAX);
}

/** 空狀態:一個安靜的 ring-dot 標記、一句話,與幾件現在就能請它做的事。 */
export function EmptyState({ suggestions, onPick }: { suggestions: readonly string[]; onPick: (text: string) => void }) {
  const t = useT();
  return (
    <div className="flex flex-col items-start gap-2 pt-6">
      <RingDot accent />
      <p className="text-[17px] font-semibold tracking-[-0.01em] text-ink/90">
        {t("agent.emptyTitle")}
      </p>
      <p className="max-w-[32rem] text-[13px] leading-relaxed text-ink/60">
        {t("agent.emptyBody")}
      </p>
      {suggestions.length > 0 && (
        <ul aria-label={t("agent.suggest.label")} className="mt-3 flex w-full max-w-[34rem] flex-col gap-1.5">
          {suggestions.map((text) => (
            <li key={text}>
              <button
                type="button"
                onClick={() => onPick(text)}
                className="group flex min-h-10 w-full items-center justify-between gap-3 rounded-[calc(10px*var(--admin-radius-scale,1))] bg-surface px-3.5 py-2 text-left text-[13.5px] leading-snug text-ink/75 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.07),0_1px_2px_-1px_rgba(20,18,22,0.06))] transition-[color,transform] duration-150 ease-out hover:text-ink active:scale-[0.99]"
              >
                {text}
                <ArrowUp aria-hidden className="size-3.5 shrink-0 text-ink/25 transition-colors duration-150 group-hover:text-ink/60" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
