"use client";

import { Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n/I18nProvider";
import { RingDot } from "@/components/admin/dashboard/RingDot";
import type { AgentPlanStep } from "@/ext/agent-loop";

// 任務清單:助理自己列的步驟,固定在輸入框上方,隨執行即時更新。
//
// 收起來時是一行「第幾步、正在做什麼」,打開才是整份 —— 手機上對話區本來就不高。標記是
// 靜態的:正在做的那一步是 RingDot,不會動(admin-design-language.md 的動效紅線)。
// 內容是模型寫的字,只當純文字畫。

export function PlanCard({ steps }: { steps: readonly AgentPlanStep[] }) {
  const t = useT();
  const done = steps.filter((step) => step.status === "done").length;
  const current = steps.find((step) => step.status === "in_progress") ?? steps.find((step) => step.status === "pending");
  return (
    <details className="rounded-[calc(14px*var(--admin-radius-scale,1))] bg-surface px-3.5 py-2.5 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.05),0_1px_2px_-1px_rgba(20,18,22,0.05))]">
      <summary className="flex cursor-pointer list-none items-center gap-2.5 text-[12.5px]">
        <span className="shrink-0 text-ink/40 tabular-nums">
          {t("agent.plan.progress", { done, total: steps.length })}
        </span>
        <span className="min-w-0 flex-1 truncate text-ink/75">
          {current ? current.text : t("agent.plan.done")}
        </span>
      </summary>
      <ol className="mt-2 flex max-h-44 flex-col gap-1.5 overflow-y-auto">
        {steps.map((step, index) => (
          <li key={index} className="flex items-start gap-2 text-[12.5px] leading-relaxed">
            <span className="mt-[3px] flex size-3.5 shrink-0 items-center justify-center">
              {step.status === "done" ? (
                <Check className="size-3.5 text-ink/45" aria-label={t("agent.plan.status.done")} />
              ) : (
                <RingDot accent={step.status === "in_progress"} />
              )}
            </span>
            <span
              className={cn(
                "min-w-0 break-words",
                step.status === "in_progress" ? "text-ink/85" : "text-ink/45",
              )}
            >
              {step.text}
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}
