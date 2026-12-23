"use client";

import Link from "next/link";
import { AlertTriangle } from "lucide-react";
import { ThinkingOrb } from "thinking-orbs";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n/I18nProvider";
import { usePrefersReducedMotion } from "@/lib/dotmatrix-hooks";
import type { TransportError } from "./chat-client";
import type { StreamingState } from "./stream";

// 對話裡不是「誰說了什麼」的那幾行:正在做什麼、為什麼停下來、為什麼沒送成。

/** AI 設定在設定頁的那一區(?section= 是那一區的 id,見 components/admin/settings-nav.ts)。 */
const AI_SETTINGS_HREF = "/admin/settings?section=core-ai";

/**
 * 串流中的狀態行。
 *
 * 動效紅線(docs/admin-design-language.md)禁的是**閒置時還在動的裝飾** ——
 * pulsing 狀態點、呼吸光暈、閃爍游標。這顆 orb 不是那個:它只在模型真的在跑的
 * 那幾秒存在,`streaming.status` 一變回 null 就整行消失,而且它動的內容有意義
 * (`working` 在想、`searching` 在用工具)。所以規則是三條,不是「可以動」:
 *   · 只在 status 非 null 時掛載 —— 它不是常駐的裝飾;
 *   · 永遠不用 `breathing` 那個 state,那正是紅線本人;
 *   · prefers-reduced-motion 時 `paused` —— 定格成一顆靜態點陣球,與 RingDot 同義。
 *
 * theme 釘死 light:後台是白紙黑字,auto 會去讀 ancestor 的 dark class 而這一頁
 * 沒有,多一條會在別人加深色模式時默默改變的路徑。
 */
export function StreamStatus({
  status,
  step,
}: {
  status: NonNullable<StreamingState["status"]>;
  step: number;
}) {
  const t = useT();
  const reducedMotion = usePrefersReducedMotion();
  const label =
    status.kind === "tool"
      ? t("agent.stream.usingTool", { name: status.label ?? status.name })
      : step > 1
        ? t("agent.stream.thinkingStep", { step })
        : t("agent.stream.thinking");
  return (
    <p className="flex items-center gap-2 text-[12.5px] text-ink/40">
      <ThinkingOrb
        aria-hidden
        size={20}
        state={status.kind === "tool" ? "searching" : "working"}
        theme="light"
        paused={reducedMotion}
        className="shrink-0"
      />
      <span className="truncate">{label}</span>
    </p>
  );
}

/** 沒做完就停下來的說明:哪一種上限、人按的停止、或上游錯誤。原因決定文案,不是一句通用錯誤(spec §4.5)。 */
export function Notice({ tone, detail }: { tone: "limit" | "stopped" | "error"; detail?: string }) {
  const t = useT();

  if (tone !== "error") {
    const reason = detail === "tokens" || detail === "repeat" || detail === "length" ? detail : "steps";
    return (
      <p className="rounded-[calc(10px*var(--admin-radius-scale,1))] bg-ink/[0.03] px-3 py-2 text-[12.5px] text-ink/50">
        {tone === "stopped" ? t("agent.stopped") : t(`agent.limit.${reason}`)}
      </p>
    );
  }

  const notConfigured = detail === "not_configured";
  const body =
    detail === "tool_use_not_supported"
      ? t("agent.error.toolUseNotSupported")
      : notConfigured
        ? t("agent.error.notConfigured")
        : detail === "timeout"
          ? t("agent.error.timeout")
          : detail === "output_truncated"
            ? t("agent.error.outputTruncated")
            : detail === "empty_response"
              ? t("agent.error.emptyResponse")
              : detail === "run_unavailable"
                ? t("agent.error.runUnavailable")
                : t("agent.error.generic", { detail: detail ?? "" });

  return (
    <div
      className={cn(
        "flex max-w-[36rem] flex-col gap-2 rounded-[calc(10px*var(--admin-radius-scale,1))] bg-red-50 px-3 py-2.5",
        "shadow-[0_0_0_1px_rgba(220,38,38,0.15)]",
      )}
    >
      <p className="flex items-start gap-2 text-[12.5px] leading-relaxed text-red-700">
        <AlertTriangle className="mt-px size-3.5 shrink-0" />
        {body}
      </p>
      {notConfigured && (
        <Link
          href={AI_SETTINGS_HREF}
          className="w-fit rounded-[calc(8px*var(--admin-radius-scale,1))] bg-surface px-2.5 py-1 text-[12px] font-medium text-ink/75 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.07))] transition-colors duration-150 hover:text-ink"
        >
          {t("agent.error.notConfiguredCta")}
        </Link>
      )}
    </div>
  );
}

/** 傳輸層失敗(HTTP 沒有成功接受這個請求)。不進 transcript —— 什麼都沒發生。 */
export function TransportNotice({ code }: { code: TransportError }) {
  const t = useT();
  const body =
    code === "rate_limited"
      ? t("agent.error.rateLimited")
      : code === "network"
        ? t("agent.error.network")
        : t("agent.error.generic", { detail: code });
  return (
    <p className="flex max-w-[36rem] items-start gap-2 rounded-[calc(10px*var(--admin-radius-scale,1))] bg-red-50 px-3 py-2.5 text-[12.5px] leading-relaxed text-red-700 shadow-[0_0_0_1px_rgba(220,38,38,0.15)]">
      <AlertTriangle className="mt-px size-3.5 shrink-0" />
      {body}
    </p>
  );
}
