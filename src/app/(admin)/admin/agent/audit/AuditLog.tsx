"use client";

import { useState } from "react";
import { AdminLink } from "@/components/admin/AdminLink";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { useT, useLocale } from "@/lib/i18n/I18nProvider";
import { relativeTimeWords } from "@/lib/relative-time";
import { useDateFormatter } from "@/components/DateTimeProvider";
import type { DateFormatter } from "@/lib/datetime";
import { StatusDot } from "@/components/admin/dashboard/StatusDot";
import { ToolName } from "@/components/admin/agent/ToolName";
import type { AgentAuditRow } from "@/ext/agent-audit";
import { auditHref, type AuditView } from "./audit-filter";
import { AuditUndo } from "./AuditUndo";

// 稽核列表。視覺沿用面板內的 ToolCallsSection(同一種資料,同一種讀法):白底
// rounded-[calc(12px*var(--admin-radius-scale,1))] 容器、每列一個 ring-dot、做了什麼一句話、失敗紅字。
// tool 名在展開之後(0031 之前、推不出那句話的列才直接顯示)。
// 這裡多了三樣面板沒有的東西 —— 誰(email)、什麼時候、以及展開後的
// args / result / error 全文(截斷版,上限見 src/ext/agent-audit.ts)。
//
// 展開是純條件渲染,不動 height(layout-bound 屬性,規則明列不動它)。
// 一次只展開一列不是限制,是沒必要:稽核是逐列讀的。

interface AuditLogProps {
  rows: AgentAuditRow[];
  /** server 算好的時間,SSR/CSR 一致(同 /admin/users)。 */
  now: number;
  view: AuditView;
  tool: string | null;
  empty: string;
}

/** 截斷後的 JSON 文字可能不再是合法 JSON(尾端有「…」);能 parse 就排版,不能就原樣。 */
function pretty(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function absoluteTime(epochMs: number, dates: DateFormatter): string {
  return dates.format(epochMs, { dateStyle: "medium", timeStyle: "medium" });
}

/** 來源標籤。1.59.0:經 AI 連線執行的列寫出是哪個 App(確認發生在那個 App 裡)。 */
function sourceLabel(row: AgentAuditRow, t: ReturnType<typeof useT>): string {
  if (row.source === "mcp") {
    return t("agent.audit.source.mcp", { app: row.app || t("aiConnect.unnamed") });
  }
  return t(row.source === "execute" ? "agent.audit.source.execute" : "agent.audit.source.chat");
}

export function AuditLog({ rows, now, view, tool, empty }: AuditLogProps) {
  const t = useT();
  const locale = useLocale();
  const dates = useDateFormatter();
  const [openId, setOpenId] = useState<string | null>(null);

  if (rows.length === 0) {
    return (
      <p className="rounded-[calc(12px*var(--admin-radius-scale,1))] bg-surface px-4 py-8 text-center text-[13px] text-ink/35 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.05),0_1px_2px_-1px_rgba(20,18,22,0.05))]">
        {empty}
      </p>
    );
  }

  return (
    <ul className="flex flex-col gap-px rounded-[calc(12px*var(--admin-radius-scale,1))] bg-surface p-1.5 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.05),0_1px_2px_-1px_rgba(20,18,22,0.05))]">
      {rows.map((row) => {
        const open = openId === row.id;
        return (
          <li key={row.id} className="flex flex-col">
            <button
              type="button"
              onClick={() => setOpenId(open ? null : row.id)}
              aria-expanded={open}
              className={cn(
                "group/row flex w-full items-center gap-2.5 rounded-[calc(8px*var(--admin-radius-scale,1))] px-2 py-2 text-left transition-colors duration-150 hover:bg-ink/[0.025]",
                open && "bg-ink/[0.025]",
              )}
            >
              <StatusDot tone={row.ok ? "good" : "draft"} className="shrink-0" />
              {row.summary ? (
                <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink/80">{row.summary}</span>
              ) : (
                <ToolName name={row.tool} className="min-w-0 flex-1 truncate" />
              )}
              <span
                className={cn(
                  "hidden shrink-0 rounded-[calc(5px*var(--admin-radius-scale,1))] px-1.5 py-px text-[10.5px] sm:inline",
                  row.kind === "write"
                    ? "bg-(--admin-accent)/[0.08] text-(--admin-accent)"
                    : "bg-ink/[0.045] text-ink/45",
                )}
              >
                {t(row.kind === "write" ? "agent.audit.kind.write" : "agent.audit.kind.read")}
              </span>
              {!row.ok && (
                <span className="max-w-[12rem] shrink-0 truncate text-[10.5px] text-red-700/80">
                  {row.error ?? t("agent.toolFailed")}
                </span>
              )}
              <span className="hidden max-w-[11rem] shrink-0 truncate text-[11px] text-ink/40 md:inline">
                {row.userEmail}
              </span>
              <time
                dateTime={new Date(row.at).toISOString()}
                title={absoluteTime(row.at, dates)}
                className="shrink-0 text-[11px] tabular-nums text-ink/35"
              >
                {relativeTimeWords(row.at, now, locale, dates.timeZone)}
              </time>
              <ChevronRight
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 text-ink/25 transition-transform duration-150 ease-out",
                  open && "rotate-90",
                )}
              />
            </button>

            {open && (
              <div className="flex flex-col gap-2.5 px-2 pt-1 pb-2.5">
                {/* 中繼資料一行:來源(自動 / 經確認)、誰(窄視窗時列頭放不下才在這裡補)、
                    絕對時間。都是短句,用 flex 排開就好,不套 dl 語意 —— 沒有真正的
                    term/description 配對。 */}
                {/* 列上的字放不下會截斷,這裡給完整的。 */}
                {row.summary && <p className="text-[12.5px] leading-relaxed break-words text-ink/75">{row.summary}</p>}
                <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[11px] text-ink/45">
                  <span
                    className={cn(
                      "rounded-[calc(5px*var(--admin-radius-scale,1))] px-1.5 py-px text-[10.5px]",
                      row.source === "chat"
                        ? "bg-ink/[0.045] text-ink/45"
                        : "bg-(--admin-accent)/[0.08] text-(--admin-accent)",
                    )}
                  >
                    {sourceLabel(row, t)}
                  </span>
                  {row.summary && <ToolName name={row.tool} className="break-all" />}
                  <span className="truncate md:hidden">{row.userEmail}</span>
                  <span className="tabular-nums">{absoluteTime(row.at, dates)}</span>
                  {tool !== row.tool && (
                    <AdminLink
                      href={auditHref({ view, tool: row.tool })}
                      className="ml-auto text-[11px] text-ink/40 underline-offset-2 transition-colors duration-150 hover:text-ink/75 hover:underline"
                    >
                      {t("agent.audit.showTool")}
                    </AdminLink>
                  )}
                </div>
                <Block label={t("agent.audit.args")} body={pretty(row.args)} />
                {row.ok && row.result !== null && (
                  <Block label={t("agent.audit.result")} body={pretty(row.result)} />
                )}
                {!row.ok && row.error && (
                  <Block label={t("agent.audit.error")} body={row.error} danger />
                )}
                {row.undo && <AuditUndo undo={row.undo} />}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Block({ label, body, danger }: { label: string; body: string; danger?: boolean }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="font-mono text-[10.5px] lowercase text-ink/35">{label}</span>
      <pre
        className={cn(
          "max-h-56 overflow-auto rounded-[calc(8px*var(--admin-radius-scale,1))] px-2.5 py-2 font-mono text-[10.5px] leading-relaxed break-words whitespace-pre-wrap",
          danger ? "bg-red-50 text-red-700" : "bg-ink/[0.035] text-ink/55",
        )}
      >
        {body}
      </pre>
    </div>
  );
}
