"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useSay } from "@/components/SiteLocaleProvider";
import type { Say } from "@/lib/i18n/localized";
import type { OrderStatus } from "./types";

// commerce-kit:訂單動作按鈕(client)。依狀態顯示可做的事,POST 到 shop
// extension 的 admin API 後 router.refresh()。
// 忙碌狀態為靜態文字(無 pulsing / 呼吸動效 —— 專案紅線)。

const BTN =
  "rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] whitespace-nowrap px-2.5 py-1 text-[12px] font-medium shadow-[inset_0_0_0_1px_rgba(0,0,0,0.12)] " +
  "text-black/70 admin:text-ink/70 hover:bg-black/[0.04] admin:hover:bg-ink/[0.04] disabled:opacity-50";
const BTN_PRIMARY =
  "rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] bg-black admin:bg-ink whitespace-nowrap px-2.5 py-1 text-[12px] font-medium text-white " +
  "hover:bg-black/85 admin:hover:bg-ink/85 disabled:opacity-50";

interface ActionDef {
  label: string;
  primary?: boolean;
  path: (orderNo: string) => string;
  body: Record<string, unknown>;
  confirm?: string;
}

/** 伺服器的錯誤代碼 → 一句話(兩個人同時處理一筆訂單時最常看到)。 */
const errorTexts = (t: Say): Record<string, string> => ({
  illegal_state: t("The status of this order has changed. Please reload.", "這筆訂單的狀態已經變了，請重新整理。"),
  illegal_transition: t("The status of this order has changed. Please reload.", "這筆訂單的狀態已經變了，請重新整理。"),
  not_found: t("This order was not found. Please reload.", "找不到這筆訂單，請重新整理。"),
  not_available: t("The shop settings have no transfer method, or that plugin is turned off. Choose one in the settings first, then come back.", "商店設定沒有選匯款方式，或那個插件沒有啟用。請先到設定選好，再回來處理。"),
  settle_failed: t("This order has no payment record, so it was not marked as paid.", "找不到這筆訂單的付款紀錄，沒有標記為已付款。"),
  forbidden: t("Your role cannot do this.", "你的角色不能做這個動作。"),
});

// 匯款訂單專屬:客人沒回報末五碼也能直接入帳(台灣無 open banking,到帳與否
// 只有店家看得到 —— 狀態切換是人工一級公民,不以客人回報為前提)。
const markPaid = (t: Say): ActionDef => ({
  label: t("Mark as received", "標記已收款"),
  primary: true,
  path: (n) => `orders/${n}/verify`,
  body: { approve: true },
  confirm: t("The customer has not reported a transfer. Is the money in your bank account, and do you want to mark the order as paid?", "客人尚未回報匯款。確認銀行已入帳，直接標記為已付款？"),
});

const actionsByStatus = (t: Say): Partial<Record<OrderStatus, ActionDef[]>> => ({
  awaiting_verify: [
    {
      label: t("Approve", "核可入帳"),
      primary: true,
      path: (n) => `orders/${n}/verify`,
      body: { approve: true },
      confirm: t("Did you find this transfer in your bank account? Approving marks the order as paid.", "確認已對到這筆匯款？核可後訂單將標記為已付款。"),
    },
    {
      label: t("Send back", "退回"),
      path: (n) => `orders/${n}/verify`,
      body: { approve: false },
      confirm: t("The order goes back to awaiting payment, and the customer can report again.", "退回後訂單回到待付款，客人可重新回報。"),
    },
  ],
  paid: [
    {
      label: t("Mark as shipped", "標記出貨"),
      primary: true,
      path: (n) => `orders/${n}/status`,
      body: { to: "shipped" },
    },
    // 純記帳:退款動作本身在銀行/金流後台完成(gateway 退款 API 刻意不做,見
    // types.ts)。這個按鈕只是把那件已經發生的事寫進訂單 —— 少了它,狀態機宣告
    // 合法的 paid → refunded 沒有任何入口,訂單會永遠停在「已付款」。
    {
      label: t("Mark as refunded", "標記已退款"),
      path: (n) => `orders/${n}/status`,
      body: { to: "refunded" },
      confirm: t("This is only a record: make the refund at your payment provider or bank first. Mark as refunded?", "這只是記帳：退款請先在金流或銀行那邊完成。確定標記為已退款？"),
    },
  ],
  shipped: [
    {
      label: t("Mark as completed", "標記完成"),
      path: (n) => `orders/${n}/status`,
      body: { to: "completed" },
    },
  ],
  pending_payment: [
    {
      label: t("Cancel order", "取消訂單"),
      path: (n) => `orders/${n}/status`,
      body: { to: "cancelled" },
      confirm: t("This cannot be undone. Cancel this order?", "取消後不可復原，確定取消這筆訂單？"),
    },
  ],
});

export function OrderActions({
  endpoint,
  orderNo,
  status,
  directPaid = false,
}: {
  /** extension API base,如 "/api/ext/shop"。 */
  endpoint: string;
  orderNo: string;
  status: OrderStatus;
  /** true = 這是匯款訂單:pending_payment 額外給「標記已收款」(直接核帳)。 */
  directPaid?: boolean;
}) {
  const router = useRouter();
  const t = useSay();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = actionsByStatus(t)[status] ?? [];
  const actions =
    directPaid && status === "pending_payment" ? [markPaid(t), ...base] : base;
  if (actions.length === 0) return null;

  async function run(action: ActionDef) {
    if (busy) return;
    if (action.confirm && !window.confirm(action.confirm)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${endpoint}/${action.path(orderNo)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action.body),
      });
      const data = (await res.json()) as { ok: boolean; error?: string; message?: string };
      if (!data.ok) {
        setError(data.message || (errorTexts(t)[data.error ?? ""] ?? t("That did not work. Please try again.", "處理失敗，請再試一次。")));
        return;
      }
      router.refresh();
    } catch {
      setError(t("Network error", "網路錯誤"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex items-center gap-1.5">
      {actions.map((a) => (
        <button
          key={a.label}
          type="button"
          disabled={busy}
          onClick={() => void run(a)}
          className={a.primary ? BTN_PRIMARY : BTN}
        >
          {busy ? t("Working…", "處理中…") : a.label}
        </button>
      ))}
      {error ? (
        <span role="alert" className="min-w-[9rem] text-[11px] text-red-700">{error}</span>
      ) : null}
    </span>
  );
}
