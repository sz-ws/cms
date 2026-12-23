"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n/I18nProvider";

// commerce-kit 後台的「複製」:地址、電話、購物車連結。回饋是靜態的字,兩秒後換回來。

const RESET_MS = 2000;
const BTN =
  "inline-flex h-7 shrink-0 items-center rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] px-2.5 text-[12px] font-medium text-black/70 admin:text-ink/70 " +
  "shadow-[inset_0_0_0_1px_rgba(0,0,0,0.12)] transition-colors duration-150 hover:bg-black/[0.04] admin:hover:bg-ink/[0.04] disabled:opacity-40";

export function CopyButton({
  value,
  label,
  className,
  disabled,
}: {
  value: string;
  /** 複製的是什麼(給螢幕報讀器),如「地址」。 */
  label: string;
  className?: string;
  disabled?: boolean;
}) {
  const t = useT();
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  async function copy() {
    let next: "copied" | "failed" = "copied";
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // 不是 https、或瀏覽器不給:字還在畫面上,可以自己選取。
      next = "failed";
    }
    setState(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), RESET_MS);
  }

  return (
    <button type="button" disabled={disabled} onClick={() => void copy()} className={className ?? BTN}>
      <span aria-live="polite">{t(`orders.copy.${state}`)}</span>
      <span className="sr-only">{label}</span>
    </button>
  );
}
