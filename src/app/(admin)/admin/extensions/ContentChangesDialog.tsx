"use client";

import { AlertCircle, Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useLocale, useT } from "@/lib/i18n/I18nProvider";
import type { MessageKey } from "@/lib/i18n";
import { resolveLocalizedString } from "@/lib/i18n/localized";
import type { ContentChange } from "@/ext/dx/content-contract";

// 更新(或換回上一版)會讓既有內容看不到、存不回去時的確認:安裝路由回 409 與一份清單,
// 這裡逐項講白話與影響的筆數,確認後帶著那份清單的 hash 再送一次。商店安裝、換回上一版、
// 開發模式的 From JSON 共用。

export interface ContentReview {
  hash: string;
  changes: ContentChange[];
  /** 要換成的版本。 */
  version: string;
  /** 確認過的那份清單已經變了,這是新的一份。 */
  stale: boolean;
}

/** 安裝路由的錯誤是不是「要先確認內容影響」;不是就回 null。 */
export function contentReviewOf(body: Record<string, unknown>): ContentReview | null {
  if (body.error !== "content_changes_review_required" && body.error !== "content_changes_changed") return null;
  if (typeof body.hash !== "string" || !Array.isArray(body.changes)) return null;
  return {
    hash: body.hash,
    changes: body.changes as ContentChange[],
    version: typeof body.toVersion === "string" ? body.toVersion : "",
    stale: body.error === "content_changes_changed",
  };
}

const MESSAGES: Record<ContentChange["kind"], MessageKey> = {
  type_removed: "contentChanges.typeRemoved",
  field_removed: "contentChanges.fieldRemoved",
  field_type_changed: "contentChanges.typeChanged",
  options_removed: "contentChanges.optionsRemoved",
  block_removed: "contentChanges.blockRemoved",
  limit_lowered: "contentChanges.limitLowered",
  field_required: "contentChanges.required",
};

export function ContentChangesDialog({
  extensionName,
  review,
  confirmLabel,
  submitting,
  error,
  onCancel,
  onConfirm,
}: {
  extensionName: string;
  review: ContentReview;
  confirmLabel: string;
  submitting: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const problem = error ?? (review.stale ? t("contentChanges.stale") : null);

  function where(change: ContentChange): string {
    const names = [change.typeLabel ?? change.type, ...(change.labels ?? [])];
    return names.map((name) => resolveLocalizedString(name, locale) ?? "").join(" › ");
  }

  function message(change: ContentChange): string {
    const key =
      change.kind === "field_removed" && change.nested ? "contentChanges.nestedFieldRemoved" : MESSAGES[change.kind];
    return t(key, {
      options: (change.options ?? []).join(locale === "zh-Hant" ? "、" : ", "),
      max: change.max ?? 0,
    });
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !submitting && onCancel()}>
      <DialogContent className="max-w-lg rounded-[calc(20px*var(--admin-radius-scale,1))] p-0 shadow-[var(--admin-shadow-panel,0_16px_48px_-12px_rgba(30,20,50,0.18))]">
        <div className="flex max-h-[85vh] flex-col gap-4 p-5">
          <DialogHeader>
            <DialogTitle>{t("contentChanges.title", { name: extensionName, version: review.version })}</DialogTitle>
            <DialogDescription className="text-[13px] leading-relaxed text-ink/55">
              {t("contentChanges.lead")}
            </DialogDescription>
          </DialogHeader>

          <ul className="flex min-h-0 flex-1 flex-col divide-y divide-ink/[0.06] overflow-y-auto rounded-[calc(10px*var(--admin-radius-scale,1))] border border-ink/[0.08]">
            {review.changes.map((change) => (
              <li key={`${change.kind}:${change.type}:${change.path ?? ""}`} className="flex flex-col gap-0.5 px-3.5 py-2.5">
                <span className="flex items-baseline justify-between gap-3">
                  <span className="text-[13px] font-medium text-ink/80 [overflow-wrap:anywhere]">{where(change)}</span>
                  <span className="shrink-0 text-[12px] text-ink/50 tabular-nums">
                    {t("contentChanges.entries", { count: change.entries })}
                  </span>
                </span>
                <span className="text-[12.5px] leading-relaxed text-ink/60 [overflow-wrap:anywhere]">{message(change)}</span>
              </li>
            ))}
          </ul>

          {problem && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-[calc(8px*var(--admin-radius-scale,1))] bg-red-50 px-3 py-2 text-[13px] text-red-700"
            >
              <AlertCircle className="size-4 shrink-0" />
              {problem}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-1">
            <Button type="button" variant="outline" onClick={onCancel} disabled={submitting}>
              {t("extensions.cancel")}
            </Button>
            <Button type="button" onClick={onConfirm} disabled={submitting} className="gap-1.5">
              {submitting && <Loader2 className="size-3.5 animate-spin" />}
              {confirmLabel}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
