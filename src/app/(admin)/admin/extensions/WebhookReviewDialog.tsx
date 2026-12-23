"use client";

import { AlertCircle, Loader2, Send } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/I18nProvider";
import type { WebhookTarget } from "@/ext/dx/webhook-targets";

// 插件會把站上的資料送到別的伺服器(manifest.on)時的確認:安裝路由回 409 與一份清單,這裡講清楚
// 送什麼、送到哪個主機,同意後帶著那份清單的 hash 再送一次。商店安裝、換回上一版、開發模式的
// From JSON 共用;插件詳情用同一份清單(WebhookTargets)。

export interface WebhookReview {
  hash: string;
  targets: WebhookTarget[];
  /** 同意過的那份清單已經變了,這是新的一份。 */
  stale: boolean;
}

/** 安裝路由的錯誤是不是「要先同意送出資料」;不是就回 null。 */
export function webhookReviewOf(body: Record<string, unknown>): WebhookReview | null {
  if (body.error !== "webhooks_review_required" && body.error !== "webhooks_changed") return null;
  if (typeof body.hash !== "string" || !Array.isArray(body.webhooks)) return null;
  return { hash: body.hash, targets: body.webhooks as WebhookTarget[], stale: body.error === "webhooks_changed" };
}

export function WebhookTargets({ targets }: { targets: WebhookTarget[] }) {
  const t = useT();
  return (
    <ul className="flex flex-col divide-y divide-ink/[0.06] rounded-[calc(10px*var(--admin-radius-scale,1))] border border-ink/[0.08]">
      {targets.map((target) => (
        <li key={target.url} className="flex items-start gap-2.5 px-3.5 py-2.5">
          <Send aria-hidden className="mt-0.5 size-3.5 shrink-0 text-ink/40" />
          <span className="flex min-w-0 flex-col gap-1">
            <span className="text-[13px] font-medium text-ink/80 [overflow-wrap:anywhere]">
              {t("webhooks.to", { host: target.host })}
            </span>
            {target.sends.map((data) => (
              <span key={data} className="text-[12.5px] leading-relaxed text-ink/60">
                {t(`webhooks.sends.${data}`)}
              </span>
            ))}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function WebhookReviewDialog({
  extensionName,
  review,
  submitting,
  error,
  onCancel,
  onConfirm,
}: {
  extensionName: string;
  review: WebhookReview;
  submitting: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  const problem = error ?? (review.stale ? t("webhooks.stale") : null);

  return (
    <Dialog open onOpenChange={(open) => !open && !submitting && onCancel()}>
      <DialogContent className="max-w-lg rounded-[calc(20px*var(--admin-radius-scale,1))] p-0 shadow-[var(--admin-shadow-panel,0_16px_48px_-12px_rgba(30,20,50,0.18))]">
        <div className="flex max-h-[85vh] flex-col gap-4 p-5">
          <DialogHeader>
            <DialogTitle>{t("webhooks.title", { name: extensionName })}</DialogTitle>
            <DialogDescription className="text-[13px] leading-relaxed text-ink/55">{t("webhooks.lead")}</DialogDescription>
          </DialogHeader>

          <div className="min-h-0 flex-1 overflow-y-auto">
            <WebhookTargets targets={review.targets} />
          </div>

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
              {t("webhooks.allow")}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
