"use client";

import { useEffect, useRef } from "react";
import type { MessageKey } from "@/lib/i18n/index";
import { useExtT } from "../ext-locale";
import type { ImagePasteStatus } from "./richtext-image-paste";
import { PASTE_IMAGES_MAX } from "./richtext-image-paste";
import type { ImageUploadFailure } from "./upload-image";

// 內文編輯器上方的一行:正在上傳第幾張,以及沒加進去的圖片與原因。
//
// 上傳到一半就按儲存的話,那張圖不會在存進去的內容裡。所以上傳期間放一個填不滿的欄位,
// 表單用瀏覽器自己的驗證擋下送出並說明 —— FormView 與各版面都不必知道編輯器裡在做什麼。

const REASON: Record<ImageUploadFailure, MessageKey> = {
  unsupported: "dxField.richtext.imageFail.unsupported",
  too_large: "dxField.richtext.imageFail.tooLarge",
  too_many: "dxField.richtext.imageFail.tooMany",
  unreachable: "dxField.richtext.imageFail.unreachable",
  rate_limited: "dxField.richtext.imageFail.rateLimited",
  expired: "dxField.richtext.imageFail.expired",
  forbidden: "dxField.richtext.imageFail.forbidden",
  network: "dxField.richtext.imageFail.network",
  failed: "dxField.richtext.imageFail.failed",
};

function SubmitGate({ message }: { message: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.setCustomValidity(message), [message]);
  return (
    <input
      ref={ref}
      tabIndex={-1}
      aria-hidden="true"
      value=""
      onChange={() => {}}
      className="pointer-events-none absolute inset-x-0 bottom-0 h-px opacity-0"
    />
  );
}

export function ImagePasteNotice({ status, onDismiss }: { status: ImagePasteStatus; onDismiss: () => void }) {
  const t = useExtT();
  const { done, total, failures } = status;
  const reasons = [...new Set(failures.map((f) => f.reason))];

  return (
    <div className="relative" aria-live="polite">
      {total > 0 && (
        <p className="border-b border-black/[0.06] admin:border-ink/[0.06] px-4 py-2 text-[12px] tabular-nums text-black/55 admin:text-ink/55">
          {total > 1
            ? t("dxField.richtext.imagesUploading", { n: Math.min(done + 1, total), total })
            : t("dxField.richtext.imageUploading")}
          <SubmitGate message={t("dxField.richtext.imageWait")} />
        </p>
      )}
      {failures.length > 0 && (
        <div
          role="alert"
          className="flex items-start gap-3 border-b border-red-600/15 bg-red-50 px-4 py-2 text-[12px] leading-relaxed text-red-800"
        >
          <div className="min-w-0 flex-1">
            {reasons.map((reason) => {
              const of = failures.filter((f) => f.reason === reason);
              const names = of.flatMap((f) => (f.name ? [f.name] : [])).slice(0, 3);
              return (
                <p key={reason} className="break-words">
                  {t("dxField.richtext.imageFail.count", { n: of.length })}
                  {names.length > 0 && ` (${names.join(", ")})`} {t(REASON[reason], { max: PASTE_IMAGES_MAX })}
                </p>
              );
            })}
          </div>
          <button type="button" onClick={onDismiss} className="shrink-0 font-medium underline-offset-2 hover:underline">
            {t("dxField.richtext.imageDismiss")}
          </button>
        </div>
      )}
    </div>
  );
}
