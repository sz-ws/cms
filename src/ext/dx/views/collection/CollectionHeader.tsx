"use client";

import type { ReactNode } from "react";
import { AdminLink } from "@/components/admin/AdminLink";
import { StatNumber } from "@/components/admin/StatNumber";
import { useT, useLocale } from "@/lib/i18n/I18nProvider";
import { inlineLabel } from "../field-utils";

// Collection 頁首:標題(Paper & Ink 標題級距,非 text-2xl)+ 計數 + 右對齊主要
// 「New」按鈕。計數走 NumberFlow(隨 filter 變動)。沒有 createHref(只能檢視這一頁)
// 就不畫按鈕。

interface CollectionHeaderProps {
  title: string;
  typeLabel: string;
  total: number;
  createHref?: string;
  /** 頁首右邊、新增鈕之前的東西(垃圾桶連結)。 */
  aside?: ReactNode;
}

export function CollectionHeader({
  title,
  typeLabel,
  total,
  createHref,
  aside,
}: CollectionHeaderProps) {
  const t = useT();
  const locale = useLocale();
  return (
    <div className="flex items-end justify-between gap-4">
      <div className="flex flex-col gap-1">
        <h1 className="text-[20px] font-semibold tracking-[-0.01em] text-black/90 admin:text-ink/90">
          {title}
        </h1>
        <p className="text-[12px] text-black/40 admin:text-ink/40">
          <StatNumber value={total} className="text-black/55 admin:text-ink/55" />
          <span className="pl-1">
            {total === 1 ? t("collection.entry") : t("collection.entries")}
          </span>
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {aside}
        {createHref && (
          <AdminLink
            href={createHref}
            className="inline-flex h-10 items-center gap-2 rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] bg-black admin:bg-ink px-4 text-[14px] font-medium text-white transition-[background,transform] active:scale-[0.96] hover:bg-black/85 admin:hover:bg-ink/85"
          >
            {t("collection.new", { type: inlineLabel(typeLabel, locale) })}
            <span className="text-white/70">→</span>
          </AdminLink>
        )}
      </div>
    </div>
  );
}
