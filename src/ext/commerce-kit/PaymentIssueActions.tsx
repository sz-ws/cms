"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useSay } from "@/components/SiteLocaleProvider";
import type { Say } from "@/lib/i18n/localized";
import { refreshAdminAttention } from "@/components/admin/attention";
import type { PaymentIssueAction } from "./payment-issues";
import type { PaymentIssueKind } from "./types";

// commerce-kit:處理一筆「錢和訂單對不上」的按鈕(client)。POST orders/:orderNo/payment-issue 之後 router.refresh()。
// 這裡沒有一個按鈕會替店家退款:退款一律在金流或銀行那邊做。

const BTN =
  "rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] px-2.5 py-1 text-[12px] font-medium shadow-[inset_0_0_0_1px_rgba(0,0,0,0.12)] " +
  "text-black/70 admin:text-ink/70 hover:bg-black/[0.04] admin:hover:bg-ink/[0.04] disabled:opacity-50";

const actionsByKind = (t: Say): Record<PaymentIssueKind, { action: PaymentIssueAction; label: string; confirm: string }[]> => ({
  cancelled: [
    { action: "reopen", label: t("Reopen order", "重新成立訂單"), confirm: t("The order becomes paid and ships as usual. Reopen it?", "這筆訂單會改成已付款，照常出貨。確定重新成立？") },
    { action: "refunded", label: t("Mark as refunded", "標記已退款"), confirm: t("This is only a record: make the refund at your payment provider or bank first. Mark as refunded?", "這只是記帳：退款請先在金流或銀行那邊完成。確定標記為已退款？") },
  ],
  duplicate: [
    { action: "handled", label: t("Mark as handled", "標記已處理"), confirm: t("This only hides the notice: refund the extra payment at your payment provider or bank first. Mark as handled?", "這只會收起提示：多收的款項請先在金流或銀行那邊退還。確定已處理？") },
  ],
  unsettled: [
    { action: "handled", label: t("Mark as handled", "標記已處理"), confirm: t("This only hides the notice and does not change the order. Mark as handled?", "這只會收起提示，不會更改訂單。確定已處理？") },
  ],
});

export function PaymentIssueActions({ endpoint, orderNo, kind }: { endpoint: string; orderNo: string; kind: PaymentIssueKind }) {
  const router = useRouter();
  const t = useSay();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: PaymentIssueAction, confirm: string) {
    if (busy || !window.confirm(confirm)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${endpoint}/orders/${orderNo}/payment-issue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!data.ok) {
        setError(data.error === "illegal_transition" ? t("This order was already handled. Please reload.", "這筆訂單已經處理過了，請重新整理。") : t("That did not work. Please try again.", "處理失敗，請再試一次。"));
        return;
      }
      refreshAdminAttention();
      router.refresh();
    } catch {
      setError(t("Network error", "網路錯誤"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {actionsByKind(t)[kind].map(({ action, label, confirm }) => (
        <button key={action} type="button" disabled={busy} onClick={() => void run(action, confirm)} className={BTN}>
          {busy ? t("Working…", "處理中…") : label}
        </button>
      ))}
      {error ? <span role="alert" className="text-[11px] text-red-700">{error}</span> : null}
    </span>
  );
}
