"use client";

import { TextMorph } from "torph/react";
import { useDateFormatter } from "@/components/DateTimeProvider";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n/I18nProvider";
import { entryState } from "../entry-state";

// Status pill for collection rows. The status word (draft ⇄ published) swaps in
// place, so it animates via torph per the project motion policy. torph honours
// prefers-reduced-motion when respectReducedMotion is set.
// 排了發佈時間的草稿是自己的一種狀態:「已排程 · 時間」,時間是站台時區的。

interface StatusBadgeProps {
  status: string;
  /** 排定的發佈時間(epoch ms);沒有排程不給。 */
  publishAt?: number | null;
}

const TONE = {
  published: "bg-chart-2/15 text-chart-2",
  scheduled: "bg-(--admin-accent)/10 text-[color-mix(in_srgb,var(--admin-accent)_88%,black)]",
  draft: "bg-muted text-muted-foreground",
};

export function StatusBadge({ status, publishAt = null }: StatusBadgeProps) {
  const t = useT();
  const dates = useDateFormatter();
  const state = entryState(status, publishAt);
  // status 本身(published/draft)是內部值,不是顯示字串——顯示走 i18n;非預期值
  // (理論上不會發生,provider 只寫 draft/published)原樣顯示,不吞掉資訊。
  const label =
    state === "scheduled" && publishAt !== null
      ? `${t("collection.status.scheduled")} · ${dates.dateTime(publishAt)}`
      : status === "published" || status === "draft"
        ? t(`collection.status.${status}`)
        : status;
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap transition-colors duration-150 ease-out",
        TONE[state],
      )}
    >
      <TextMorph respectReducedMotion>{label}</TextMorph>
    </span>
  );
}
