import { db } from "@/lib/db";
import { getDB } from "@/lib/cf";
import {
  CARD,
  PILL,
  PILL_AMBER,
  PILL_GREEN,
  PILL_NEUTRAL,
  PILL_RED,
} from "../payment-kit/admin";
import { countByStatus, countOrders, listOrders, type OrderListOptions } from "./orders";
import { PaymentIssuePill } from "./payment-issues-admin";
import type { CommerceOrder, OrderStatus } from "./types";
import { OrderActions } from "./OrderActions";
import { ORDER_STATUS_PILL, paidByTransfer } from "./order-pill";
import { StartReturnLink } from "./StartReturnLink";
import { OrderOpenButton, OrderPackAll, OrderPackBox } from "./OrderDesk";
import { RETURNABLE_ORDER_STATUSES } from "./returns";
import { createReturnsEngine, isMissingTableError, type ReturnsConfig } from "./returns-engine";
import { DateTimeText } from "@/components/DateTimeProvider";
import { MoneyText } from "@/components/CurrencyProvider";
import type { Locale } from "@/lib/i18n";
import { say, type Say } from "@/lib/i18n/localized";

// commerce-kit:商店 extension adminPage 的共用積木(server 端)。
// 樣式常數沿用 payment-kit/admin(同一套 Paper & Ink 慣例)—— commerce 本來就
// 依賴 payment capability,不另抄一份避免走樣。
// client 動作按鈕(核帳/出貨…)在 OrderActions.tsx,依 payment-kit 慣例**不**進
// index.ts barrel(server 引擎與 "use client" 元件不共用 barrel)。

export { CARD, PILL, PILL_AMBER, PILL_GREEN, PILL_NEUTRAL, PILL_RED };

/** admin 頁的訂單載入(@/lib/db 直取,不經 services)。表未建好 → 空陣列。 */
export async function loadOrders(
  table: string,
  opts: OrderListOptions & { limit?: number; offset?: number } = {},
): Promise<CommerceOrder[]> {
  try {
    return await listOrders({ db: db() }, table, opts);
  } catch {
    return [];
  }
}

/** 符合條件的訂單有幾筆(分頁用)。表未建好 → 0。 */
export async function loadOrderCount(table: string, opts: OrderListOptions = {}): Promise<number> {
  try {
    return await countOrders({ db: db() }, table, opts);
  } catch {
    return 0;
  }
}

/**
 * 1.52.0:這一頁已出貨、已完成的訂單裡,商品都已經申請退貨的(退貨引擎的 fullyReturned,
 * 規則同可退件數)。訂單列表拿它收起「申請退貨」。退貨表還沒建(商店還沒套用 0.6.0 的
 * 更新)→ 當作沒有。
 */
export async function loadFullyReturned(
  config: ReturnsConfig,
  orders: readonly CommerceOrder[],
): Promise<string[]> {
  const candidates = orders
    .filter((o) => RETURNABLE_ORDER_STATUSES.includes(o.status))
    .map((o) => o.orderNo);
  if (candidates.length === 0) return [];
  try {
    return await createReturnsEngine(getDB(), config).fullyReturned(candidates);
  } catch (error) {
    if (isMissingTableError(error)) return [];
    throw error;
  }
}

/** 各狀態訂單數(佇列 badge)。表未建好 → 空物件(countByStatus 已防禦)。 */
export async function loadStatusCounts(
  table: string,
): Promise<Partial<Record<OrderStatus, number>>> {
  return countByStatus({ db: db() }, table);
}

/** 訂單狀態的名稱。 */
export const orderStatusLabels = (t: Say): Record<OrderStatus, string> => ({
  pending_payment: t("Awaiting payment", "待付款"),
  awaiting_verify: t("To verify", "待對帳"),
  paid: t("Paid", "已付款"),
  shipped: t("Shipped", "已出貨"),
  completed: t("Completed", "已完成"),
  cancelled: t("Cancelled", "已取消"),
  refunded: t("Refunded", "已退款"),
});

/** 中文的名稱;要跟著語言走的用 orderStatusLabels。 */
export const ORDER_STATUS_LABEL = orderStatusLabels(say("zh-Hant"));

// 下面的元件是同步的伺服器元件,語言由畫這一頁的人給(`locale={await getLocale()}`);沒給是中文。

export function OrderStatusPill({ status, locale = "zh-Hant" }: { status: OrderStatus; locale?: Locale }) {
  return (
    <span className={`${PILL} whitespace-nowrap ${ORDER_STATUS_PILL[status]}`}>
      {orderStatusLabels(say(locale))[status]}
    </span>
  );
}

/** 1.63.0:訂單的結帳欄位(meta),名稱用宣告它的插件給的;插件停用了就寫原本的名字。 */
function MetaLines({ meta, labels, t }: { meta: Record<string, string>; labels?: Record<string, string>; t: Say }) {
  const entries = Object.entries(meta);
  if (entries.length === 0) return null;
  return (
    <span className="mt-0.5 block truncate text-[11px] text-black/45 admin:text-ink/45">
      {entries.map(([name, value]) => t(`${labels?.[name] ?? name}: ${value}`, `${labels?.[name] ?? name}：${value}`)).join(" · ")}
    </span>
  );
}

function linesSummary(order: CommerceOrder, t: Say): string {
  if (order.lines.length === 0) return "—";
  const count = order.lines.reduce((n, l) => n + l.qty, 0);
  const first = order.lines[0].name;
  return order.lines.length === 1 && count === 1 ? first : t(`${first}${order.lines.length > 1 ? " and more" : ""} (${count} items)`, `${first} 等 ${count} 件`);
}

/**
 * 訂單一覽表。actionsEndpoint = 該 extension 的 API base
 * (如 "/api/ext/shop"),給動作按鈕組 POST URL;省略 = 沒有動作按鈕(只能看這一頁的
 * 角色,1.52.0)。動作欄在有動作按鈕或「申請退貨」時才畫。
 */
export function CommerceOrdersTable({
  orders,
  actionsEndpoint,
  transferProvider,
  returnsPage,
  returned,
  metaLabels,
  packing = false,
  emptyText,
  locale = "zh-Hant",
}: {
  orders: CommerceOrder[];
  /** 一筆都沒有時說的話(例如有篩選或搜尋時,不說「尚無訂單」)。 */
  emptyText?: string;
  actionsEndpoint?: string;
  /** 匯款 providerId(ext.<id>.transferProvider)。命中的 pending_payment 列會多
   *  「標記已收款」—— 台灣無 open banking,admin 直接切換狀態是常態動線。可以是幾個(店家換過匯款方式)。 */
  transferProvider?: string | readonly string[];
  /**
   * 1.50.0:退貨管理頁。給了,已出貨、已完成的訂單多一個「申請退貨」。只給能在那一頁建立
   * 退貨的人(1.52.0,呼叫端用 adminPageLevels 判斷)。
   */
  returnsPage?: string;
  /** 1.52.0:商品都已經申請退貨的訂單編號(loadFullyReturned):不給連結,改說一句。 */
  returned?: readonly string[];
  /** 1.63.0:結帳欄位的名稱(meta 的 `<providerId>.<key>` → 名稱)。 */
  metaLabels?: Record<string, string>;
  /** 多一欄勾選已付款的訂單(列印出貨單)。表格要包在 <OrderDesk> 裡;包了之後點一列就打開明細。 */
  packing?: boolean;
  locale?: Locale;
}) {
  const t = say(locale);
  if (orders.length === 0) {
    return <p className="text-[13px] text-black/45 admin:text-ink/45">{emptyText ?? t("No orders yet.", "尚無訂單。")}</p>;
  }
  const actionColumn = actionsEndpoint !== undefined || returnsPage !== undefined;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-[13px]">
        <thead>
          <tr className="text-[12px] text-black/45 admin:text-ink/45">
            {packing ? <th className="w-8 pb-2 pr-3"><OrderPackAll /></th> : null}
            <th className="pb-2 pr-4 font-medium">{t("Order number", "訂單編號")}</th>
            <th className="pb-2 pr-4 font-medium">{t("Amount", "金額")}</th>
            <th className="pb-2 pr-4 font-medium">{t("Status", "狀態")}</th>
            <th className="pb-2 pr-4 font-medium">{t("Items", "內容")}</th>
            <th className="pb-2 pr-4 font-medium">{t("Customer", "訂購人")}</th>
            <th className="pb-2 pr-4 font-medium">{t("Payment method", "付款方式")}</th>
            <th className="pb-2 pr-4 font-medium">{t("Created", "建立時間")}</th>
            {actionColumn ? <th className="pb-2 font-medium">{t("Actions", "動作")}</th> : null}
          </tr>
        </thead>
        <tbody>
          {orders.map((o) => (
            <tr
              key={o.orderNo}
              data-order-no={o.orderNo}
              className="border-t border-black/[0.05] admin:border-ink/[0.05] text-black/70 admin:text-ink/70"
            >
              {packing ? <td className="py-2.5 pr-3"><OrderPackBox orderNo={o.orderNo} /></td> : null}
              <td className="py-2.5 pr-4 font-mono text-[12px]"><OrderOpenButton orderNo={o.orderNo} /></td>
              <td className="whitespace-nowrap py-2.5 pr-4 tabular-nums">
                <MoneyText amount={o.amounts.total} />
              </td>
              <td className="py-2.5 pr-4">
                <OrderStatusPill status={o.status} locale={locale} />
                <PaymentIssuePill issue={o.paymentIssue} locale={locale} />
              </td>
              <td className={`${packing ? "max-w-[11rem]" : "max-w-[14rem]"} truncate py-2.5 pr-4`}>
                {linesSummary(o, t)}
                <MetaLines meta={o.meta ?? {}} labels={metaLabels} t={t} />
              </td>
              <td className="max-w-[10rem] truncate py-2.5 pr-4">
                {o.customerName}
                <span className="block truncate text-[11px] text-black/40 admin:text-ink/40">
                  {o.customerEmail}
                </span>
              </td>
              <td className="whitespace-nowrap py-2.5 pr-4 text-[12px] text-black/50 admin:text-ink/50">
                {paidByTransfer(transferProvider, o.paymentProvider) ? t("Bank transfer", "匯款") : <span className="font-mono">{o.paymentProvider}</span>}
              </td>
              <td className="py-2.5 pr-4 tabular-nums text-[12px] text-black/50 admin:text-ink/50">
                <DateTimeText at={o.createdAt} locale={locale} />
              </td>
              {actionColumn ? (
                <td className="py-2.5">
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    {actionsEndpoint ? (
                      <OrderActions
                        endpoint={actionsEndpoint}
                        orderNo={o.orderNo}
                        status={o.status}
                        directPaid={paidByTransfer(transferProvider, o.paymentProvider)}
                      />
                    ) : null}
                    {returnsPage && RETURNABLE_ORDER_STATUSES.includes(o.status) ? (
                      returned?.includes(o.orderNo) ? (
                        <span className="text-[12px] text-black/40 admin:text-ink/40">
                          {t("All items are in a return", "商品都已申請退貨")}
                        </span>
                      ) : (
                        <StartReturnLink returnsPage={returnsPage} orderNo={o.orderNo} />
                      )
                    ) : null}
                  </span>
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 對帳佇列:匯款訂單列表 + 客人回報的匯款資料 + 動作。
 * 兩種用法:awaiting_verify(核可/退回)與 pending_payment + directPaid
 * (等待匯款、客人未回報 —— admin 對到帳直接「標記已收款」)。
 * 1.52.0:actionsEndpoint 省略 = 只列出來,沒有動作按鈕(只能看這一頁的角色)。
 */
export function TransferVerifyQueue({
  orders,
  actionsEndpoint,
  directPaid = false,
  emptyText,
  referenceLabel,
  locale = "zh-Hant",
}: {
  orders: CommerceOrder[];
  actionsEndpoint?: string;
  directPaid?: boolean;
  emptyText?: string;
  /** 1.63.0:參考碼的名稱(收款方式的 reportSpec().reference.label)。 */
  referenceLabel?: string;
  locale?: Locale;
}) {
  const t = say(locale);
  if (orders.length === 0) {
    return <p className="text-[13px] text-black/45 admin:text-ink/45">{emptyText ?? t("No transfers to verify.", "目前沒有待對帳的匯款。")}</p>;
  }
  return (
    <ul className="space-y-3">
      {orders.map((o) => (
        <li key={o.orderNo} className={CARD}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="min-w-0 font-mono text-[13px] text-black/80 admin:text-ink/80 [overflow-wrap:anywhere]">
                  {o.orderNo}
                </span>
                <span className="tabular-nums text-[13px] text-black/70 admin:text-ink/70">
                  <MoneyText amount={o.amounts.total} />
                </span>
                <span className="text-[12.5px] text-black/55 admin:text-ink/55">
                  {referenceLabel ?? t("Last 5 digits", "帳號末五碼")}{" "}
                  <span className="font-mono text-black/80 admin:text-ink/80">
                    {o.transferReference ?? t("Not reported", "未回報")}
                  </span>
                </span>
                {o.transferPayer ? (
                  <span className="text-[12.5px] text-black/55 admin:text-ink/55">
                    {t("Payer", "匯款人")} <span className="text-black/80 admin:text-ink/80">{o.transferPayer}</span>
                  </span>
                ) : null}
              </div>
              <p className="mt-1 truncate text-[12px] text-black/45 admin:text-ink/45">
                {o.customerName} · {o.customerEmail}
                {o.transferReportedAt ? (
                  <>
                    {t(" · reported ", " · 回報於 ")}
                    <DateTimeText at={o.transferReportedAt} locale={locale} />
                  </>
                ) : null}
              </p>
            </div>
            {actionsEndpoint ? (
              <OrderActions
                endpoint={actionsEndpoint}
                orderNo={o.orderNo}
                status={o.status}
                directPaid={directPaid}
              />
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}
