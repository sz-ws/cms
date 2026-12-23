import { db } from "@/lib/db";
import { DateTimeText } from "@/components/DateTimeProvider";
import { MoneyText } from "@/components/CurrencyProvider";
import type { Locale } from "@/lib/i18n";
import { say, type Say } from "@/lib/i18n/localized";
import { CARD, PILL, PILL_RED } from "../payment-kit/admin";
import { PaymentIssueActions } from "./PaymentIssueActions";
import { countPaymentIssues, listPaymentIssues } from "./payment-issues";
import type { CommerceOrder, PaymentIssue, PaymentIssueKind } from "./types";

// commerce-kit:訂單頁上「錢和訂單對不上」的那一區(server 端)。規則在 payment-issues.ts。

const issueTexts = (t: Say): Record<PaymentIssueKind, { pill: string; text: string }> => ({
  cancelled: {
    pill: t("Paid after cancelling", "取消後收到付款"),
    text: t("The order was cancelled, and the payment came in afterwards. Reopen the order and ship it, or refund it at your payment provider and then mark it as refunded.", "訂單已取消，之後才收到付款。可以重新成立訂單照常出貨，或到金流後台退款之後標記已退款。"),
  },
  duplicate: {
    pill: t("Paid twice", "重複付款"),
    text: t("This order was paid more than once. Check at your payment provider and refund the extra payment.", "這筆訂單收到不只一次付款。請到金流後台確認，退還多收的款項。"),
  },
  unsettled: {
    pill: t("Paid, but the order was not updated", "已收款，訂單未更新"),
    text: t("The payment came in, but the order was not marked as paid. Another plugin handles this order: make sure it is on, then update the order on its page.", "付款已經收到，但訂單沒有改成已付款。這筆訂單由其他插件處理，請確認它已啟用，再到它的頁面更新訂單。"),
  },
});

export function PaymentIssuePill({ issue, locale = "zh-Hant" }: { issue?: PaymentIssue | null; locale?: Locale }) {
  if (!issue) return null;
  return <span className={`${PILL} ${PILL_RED} mt-1 whitespace-nowrap`}>{issueTexts(say(locale))[issue.kind].pill}</span>;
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
  locale = "zh-Hant",
}: {
  orders: CommerceOrder[];
  total: number;
  actionsEndpoint?: string;
  /** 頁面的語言(getLocale());沒給是中文。 */
  locale?: Locale;
}) {
  if (orders.length === 0) return null;
  const t = say(locale);
  const texts = issueTexts(t);
  return (
    <section className={CARD} aria-labelledby="payment-issues">
      <h2 id="payment-issues" className="text-[15px] font-semibold tracking-[-0.01em] text-black/85 admin:text-ink/85">
        {t(`Payments to sort out (${total})`, `付款需要處理（${total}）`)}
      </h2>
      {total > orders.length ? (
        <p className="mt-1 text-[12.5px] text-black/50 admin:text-ink/50">{t(`Showing the latest ${orders.length}. The rest appear once these are handled.`, `只列最新 ${orders.length} 筆，處理完會再列出其餘的。`)}</p>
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
                  <PaymentIssuePill issue={issue} locale={locale} />
                </div>
                <p className="mt-1 text-[12.5px] leading-relaxed text-black/55 admin:text-ink/55">{texts[issue.kind].text}</p>
                {issue.payments.map((payment) => (
                  <p key={`${payment.at}-${payment.tradeNo ?? ""}`} className="mt-0.5 text-[12px] text-black/45 admin:text-ink/45">
                    {payment.providerId}
                    {payment.tradeNo ? <> · {t("Transaction ID", "交易序號")} <span className="font-mono">{payment.tradeNo}</span></> : null}
                    {" · "}
                    <DateTimeText at={payment.at} locale={locale} />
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
