"use client";

import { useState } from "react";
import { ChevronRight, Wrench } from "lucide-react";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n/I18nProvider";
import { StatusDot } from "@/components/admin/dashboard/StatusDot";
import type { AgentToolCallLog } from "@/ext/agent-loop";
import { ToolName } from "./ToolName";

// docs/spec-admin-agent.md §5:GAIA UI 的 Tool Calls Section 在這裡的角色 ——
// 「agent 這一輪實際查了什麼」的摺疊顯示。
//
// 結構取自 GAIA(ui.heygaia.io/r/tool-calls-section.json,MIT):摺疊標頭 +
// 「用了 N 個工具」+ 逐筆展開。三處改寫:
//   · 圖示改 lucide(repo 的既定 icon library),不引入 hugeicons 這個新相依;
//   · 疊放旋轉的 icon 堆換成一個安靜的 caption 列 —— 這個後台的層次來自留白,
//     不來自裝飾密度(admin-design-language.md「Character (use with restraint)」);
//   · 高度動畫改成單純的條件渲染。height 是 layout-bound 屬性,規則明列不動它;
//     動的只有 chevron 的 transform。
//
// 預設收合是刻意的:read 工具的執行結果對 admin 是**佐證**,不是主線。要看的時候
// 一定看得到(失敗與截斷在收合狀態下就有標記),不看的時候不佔版面。

interface ToolCallsSectionProps {
  calls: readonly AgentToolCallLog[];
}

/** 做了什麼;tool 的正名停在上面看得到。以前存下來的對話沒有這句話,照舊顯示正名。 */
function CallName({ call }: { call: AgentToolCallLog }) {
  const [first, ...rest] = call.changes ?? [];
  const text = first ? `${first.summary}${rest.length > 0 ? ` × ${rest.length + 1}` : first.title ? ` · ${first.title}` : ""}` : call.label;
  if (!text) return <ToolName name={call.toolName} className="min-w-0 flex-1 truncate" />;
  return (
    <span title={call.toolName} className="min-w-0 flex-1 truncate text-[12px] text-ink/70">
      {text}
    </span>
  );
}

/** 收著也看得出做了什麼:「搜尋食譜 · 讀取食譜 ×10」。同一種只寫一次,依先後。 */
function whatItDid(calls: readonly AgentToolCallLog[]): string {
  const counts = new Map<string, number>();
  for (const { label } of calls) if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts].map(([label, count]) => (count > 1 ? `${label} ×${count}` : label)).join(" · ");
}

export function ToolCallsSection({ calls }: ToolCallsSectionProps) {
  const t = useT();
  const [open, setOpen] = useState(false);

  if (calls.length === 0) return null;

  const failed = calls.filter((c) => !c.ok).length;
  const truncated = calls.some((c) => c.truncated);
  const did = whatItDid(calls);

  return (
    <div className="flex flex-col gap-1.5">
      <button
        type="button"
        onClick={() => setOpen((was) => !was)}
        aria-expanded={open}
        className="group/tools flex w-fit max-w-full items-center gap-1.5 rounded-[calc(8px*var(--admin-radius-scale,1))] py-1 pr-2 pl-1 text-[11.5px] text-ink/40 transition-colors duration-150 hover:bg-ink/[0.03] hover:text-ink/70"
      >
        <Wrench className="size-3.5 shrink-0 text-ink/25 transition-colors group-hover/tools:text-ink/45" />
        <span className="shrink-0 tabular-nums">
          {calls.length === 1
            ? t("agent.toolCountOne")
            : t("agent.toolCount", { count: calls.length })}
        </span>
        {did && <span className="min-w-0 truncate text-ink/55">{did}</span>}
        {failed > 0 && (
          <span className="shrink-0 rounded-[calc(5px*var(--admin-radius-scale,1))] bg-red-50 px-1.5 py-px text-[10.5px] text-red-700 shadow-[0_0_0_1px_rgba(220,38,38,0.15)]">
            {t("agent.toolFailed")}
          </span>
        )}
        {truncated && (
          <span className="shrink-0 rounded-[calc(5px*var(--admin-radius-scale,1))] bg-ink/[0.045] px-1.5 py-px text-[10.5px] text-ink/45">
            {t("agent.toolTruncated")}
          </span>
        )}
        <ChevronRight
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-ink/25 transition-transform duration-150 ease-out",
            open && "rotate-90",
          )}
        />
      </button>

      {open && (
        <ul className="flex flex-col gap-px rounded-[calc(12px*var(--admin-radius-scale,1))] bg-surface p-1.5 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.05),0_1px_2px_-1px_rgba(20,18,22,0.05))]">
          {calls.map((call, index) => (
            <li
              key={`${call.toolName}-${index}`}
              className="flex items-center gap-2.5 rounded-[calc(8px*var(--admin-radius-scale,1))] px-2 py-1.5"
            >
              <StatusDot tone={call.ok ? "good" : "draft"} className="shrink-0" />
              <CallName call={call} />
              {call.truncated && (
                <span className="shrink-0 text-[10.5px] text-ink/35">
                  {t("agent.toolTruncated")}
                </span>
              )}
              {!call.ok && (
                <span className="max-w-[14rem] shrink-0 truncate text-[10.5px] text-red-700/80">
                  {call.error ?? t("agent.toolFailed")}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
