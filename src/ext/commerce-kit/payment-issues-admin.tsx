import { db } from "@/lib/db";
import { DateTimeText } from "@/components/DateTimeProvider";
import { MoneyText } from "@/components/CurrencyProvider";
import { CARD, PILL, PILL_RED } from "../payment-kit/admin";
import { PaymentIssueActions } from "./PaymentIssueActions";
import { countPaymentIssues, listPaymentIssues } from "./payment-issues";
import type { CommerceOrder, PaymentIssue, PaymentIssueKind } from "./types";

// commerce-kit:訂單頁上「錢和訂單對不上」的那一區(server 端)。規則在 payment-issues.ts。

const ISSUE: Record<PaymentIssueKind, { pill: string; text: string }> = {
  cancelled: {
    pill: "取消後收到付款",
    text: "訂單已取消，之後才收到付款。可以重新成立訂單照常出貨，或到金流後台退款之後標記已退款。",
  },
  duplicate: {
    pill: "重複付款",
    text: "這筆訂單收到不只一次付款。請到金流後台確認，退還多收的款項。",
  },
  unsettled: {
    pill: "已收款，訂單未更新",
    text: "付款已經收到，但訂單沒有改成已付款。這筆訂單由其他插件處理，請確認它已啟用，再到它的頁面更新訂單。",
  },
};

export function PaymentIssuePill({ issue }: { issue?: PaymentIssue | null }) {
  if (!issue) return null;
  return <span className={`${PILL} ${PILL_RED} mt-1 whitespace-nowrap`}>{ISSUE[issue.kind].pill}</span>;
}

/** 等著處理的訂單與總數。表未建好 → 空的,別讓整頁炸掉。 */
export async function loadPaymentIssues(table: string): Promise<{ orders: CommerceOrder[]; total: number }> {
  try {
    const deps = { db: db() };
    const [orders, total] = await Promise.all([listPaymentIssues(deps, table), countPaymentIssues(deps, table)]);
    return { orders, total };
  } catch (error) {
    console.error("[commerce-kit] payment issues", error);
    return { orders: [], total: 0 };
  }
}

/** 沒有事就什麼都不畫。actionsEndpoint 省略 = 只列出來(只能看這一頁的角色)。 */
export function PaymentIssueList({
  orders,
  total,
  actionsEndpoint,
}: {
  orders: CommerceOrder[];
  total: number;
  actionsEndpoint?: string;
}) {
  if (orders.length === 0) return null;
  return (
    <section className={CARD} aria-labelledby="payment-issues">
      <h2 id="payment-issues" className="text-[15px] font-semibold tracking-[-0.01em] text-black/85 admin:text-ink/85">
        付款需要處理（{total}）
      </h2>
      {total > orders.length ? (
        <p className="mt-1 text-[12.5px] text-black/50 admin:text-ink/50">只列最新 {orders.length} 筆，處理完會再列出其餘的。</p>
      ) : null}
      <ul className="mt-3 divide-y divide-black/[0.06] admin:divide-ink/[0.06]">
        {orders.map((order) => {
          const issue = order.paymentIssue;
          if (!issue) return null;
          return (
            <li key={order.orderNo} className="flex flex-wrap items-start justify-between gap-3 py-3">
              <div className="min-w-0 max-w-xl">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[13px] text-black/70 admin:text-ink/70">
                  <span className="font-mono text-black/80 admin:text-ink/80 [overflow-wrap:anywhere]">{order.orderNo}</span>
                  <span className="tabular-nums"><MoneyText amount={order.amounts.total} /></span>
                  <span>{order.customerName}</span>
                  <PaymentIssuePill issue={issue} />
                </div>
                <p className="mt-1 text-[12.5px] leading-relaxed text-black/55 admin:text-ink/55">{ISSUE[issue.kind].text}</p>
                {issue.payments.map((payment) => (
                  <p key={`${payment.at}-${payment.tradeNo ?? ""}`} className="mt-0.5 text-[12px] text-black/45 admin:text-ink/45">
                    {payment.providerId}
                    {payment.tradeNo ? <> · 交易序號 <span className="font-mono">{payment.tradeNo}</span></> : null}
                    {" · "}
                    <DateTimeText at={payment.at} locale="zh-Hant" />
                  </p>
                ))}
              </div>
              {actionsEndpoint ? (
                <PaymentIssueActions endpoint={actionsEndpoint} orderNo={order.orderNo} kind={issue.kind} />
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
