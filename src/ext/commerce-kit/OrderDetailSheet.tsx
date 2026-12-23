"use client";

import type { ReactNode } from "react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useDateFormatter } from "@/components/DateTimeProvider";
import { useSiteCurrency } from "@/components/CurrencyProvider";
import { useT } from "@/lib/i18n/I18nProvider";
import { PILL } from "../payment-kit/pills";
import { CopyButton } from "./CopyButton";
import { ORDER_STATUS_PILL, paidByTransfer } from "./order-pill";
import { noteTrail, pieces, shipTo } from "./packing";
import { cls, money } from "./returns-ui";
import type { CommerceOrder } from "./types";

// 一張訂單的明細 sheet(訂單頁點一列打開)。只顯示,不改訂單:動作照舊在列表上。
// 客人填的字(姓名、地址、結帳欄位)與附註一律當文字畫。

export interface OrderDetailLabels {
  /** 結帳欄位的名稱(meta 的名字 → 名稱);插件停用了就寫原本的名字。 */
  meta?: Record<string, string>;
  /** 匯款回報的參考碼叫什麼(收款方式的 reportSpec().reference.label)。 */
  reference?: string;
  /** 匯款的 providerId:這種訂單的付款方式前面寫「匯款」;其餘只寫代號,和列表一樣。 */
  transferProvider?: string | readonly string[];
}

function Row({ label, copy, children }: { label: string; copy?: string; children: ReactNode }) {
  return (
    <>
      <dt className={cls.dt}>{label}</dt>
      <dd className={`${cls.dd} flex items-start justify-between gap-3`}>
        <span className="min-w-0 whitespace-pre-line [overflow-wrap:anywhere]">{children}</span>
        {copy ? <CopyButton value={copy} label={label} /> : null}
      </dd>
    </>
  );
}

function Lines({ order }: { order: CommerceOrder }) {
  const t = useT();
  const currency = useSiteCurrency();
  const { subtotal, discount, shipping, total } = order.amounts;
  const amount = (label: string, value: number, strong = false) => (
    <div className={`flex justify-between gap-3 ${strong ? "font-medium text-black/85 admin:text-ink/85" : "text-black/55 admin:text-ink/55"}`}>
      <dt className="min-w-0 [overflow-wrap:anywhere]">{label}</dt>
      <dd className="shrink-0 tabular-nums">{value < 0 ? `−${money(-value, currency)}` : money(value, currency)}</dd>
    </div>
  );
  return (
    <section className="flex flex-col gap-1">
      <h3 className={cls.heading}>{t("orders.items", { count: pieces(order.lines) })}</h3>
      <ul className="divide-y divide-black/[0.06] admin:divide-ink/[0.06]">
        {order.lines.map((line, i) => (
          <li key={`${line.productId}:${i}`} className="flex items-baseline justify-between gap-3 py-2 text-[13.5px] text-black/85 admin:text-ink/85">
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {line.name}
              <span className="block text-[12px] tabular-nums text-black/45 admin:text-ink/45">{money(line.unitPrice, currency)} × {line.qty}</span>
            </span>
            <span className="shrink-0 tabular-nums">{money(line.unitPrice * line.qty, currency)}</span>
          </li>
        ))}
      </ul>
      <dl className="flex flex-col gap-1 border-t border-black/[0.06] admin:border-ink/[0.06] pt-2 text-[13.5px]">
        {amount(t("orders.subtotal"), subtotal)}
        {discount > 0 || order.promoCode
          ? amount(order.promoCode ? t("orders.discountWithCode", { code: order.promoCode }) : t("orders.discount"), -discount)
          : null}
        {amount(t("orders.shipping"), shipping)}
        {amount(t("orders.total"), total, true)}
      </dl>
    </section>
  );
}

/** 明細的內容(sheet 裡面)。(export 給渲染測試用) */
export function OrderDetail({ order, labels = {} }: { order: CommerceOrder; labels?: OrderDetailLabels }) {
  const t = useT();
  const dates = useDateFormatter();
  const none = <span className="text-black/40 admin:text-ink/40">{t("orders.notGiven")}</span>;
  const address = shipTo(order);
  const meta = Object.entries(order.meta);
  const notes = noteTrail(order.note);
  const isTransfer = paidByTransfer(labels.transferProvider, order.paymentProvider);
  const reported = order.transferReportedAt !== null || order.transferReference !== null || order.transferPayer !== null;
  return (
    <>
      <section className="flex flex-col gap-2">
        <h3 className={cls.heading}>{t("orders.shipTo")}</h3>
        <dl className={cls.dl}>
          <Row label={t("orders.name")}>{order.customerName}</Row>
          <Row label={t("orders.phone")} copy={order.customerPhone ?? undefined}>{order.customerPhone || none}</Row>
          <Row label={t("orders.address")} copy={address || undefined}>{address || none}</Row>
          <Row label={t("orders.method")}>{order.shippingMethod || none}</Row>
          <Row label="Email">{order.customerEmail}</Row>
        </dl>
      </section>
      <Lines order={order} />
      <section className={cls.section}>
        <h3 className={cls.heading}>{t("orders.payment")}</h3>
        <dl className={cls.dl}>
          <Row label={t("orders.paidBy")}>
            {isTransfer ? <span className="mr-2">{t("orders.transfer")}</span> : null}
            <span className="font-mono text-[12px] text-black/55 admin:text-ink/55">{order.paymentProvider}</span>
          </Row>
          {reported ? (
            <>
              <Row label={labels.reference ?? t("orders.reference")}>{order.transferReference || none}</Row>
              {order.transferPayer ? <Row label={t("orders.payer")}>{order.transferPayer}</Row> : null}
              {order.transferReportedAt !== null ? <Row label={t("orders.reportedAt")}>{dates.dateTime(order.transferReportedAt)}</Row> : null}
            </>
          ) : isTransfer ? (
            <Row label={t("orders.report")}><span className="text-black/40 admin:text-ink/40">{t("orders.notReported")}</span></Row>
          ) : null}
        </dl>
      </section>
      {meta.length > 0 ? (
        <section className={cls.section}>
          <h3 className={cls.heading}>{t("orders.extra")}</h3>
          <dl className={cls.dl}>
            {meta.map(([name, value]) => <Row key={name} label={labels.meta?.[name] ?? name}>{value}</Row>)}
          </dl>
        </section>
      ) : null}
      <section className={cls.section}>
        <h3 className={cls.heading}>{t("orders.notes")}</h3>
        {notes.length > 0 ? (
          <ol className="flex flex-col gap-1.5 text-[13px] leading-relaxed text-black/70 admin:text-ink/70">
            {notes.map((note, i) => <li key={i} className="[overflow-wrap:anywhere]">{note}</li>)}
          </ol>
        ) : (
          <p className={cls.hint}>{t("orders.notesEmpty")}</p>
        )}
      </section>
    </>
  );
}

export function OrderDetailSheet({
  orderNo,
  order,
  labels,
  onClose,
}: {
  /** 打開的訂單編號;null = 關著。 */
  orderNo: string | null;
  /** 那張訂單;打開了卻沒有 = 找不到。關閉動畫期間呼叫端留著最後一張。 */
  order: CommerceOrder | null;
  labels?: OrderDetailLabels;
  onClose: () => void;
}) {
  const t = useT();
  const dates = useDateFormatter();
  return (
    <Sheet open={orderNo !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent className="overflow-y-auto data-[side=right]:w-[min(100%,28rem)] data-[side=right]:sm:max-w-md">
        <SheetHeader className="pr-14">
          <SheetTitle className="break-all font-mono text-[14px] tracking-normal">{order?.orderNo ?? orderNo}</SheetTitle>
          <SheetDescription className="flex flex-wrap items-center gap-2">
            {order ? (
              <>
                <span className={`${PILL} ${ORDER_STATUS_PILL[order.status]}`}>{t(`orders.status.${order.status}`)}</span>
                <span className="text-[12.5px] tabular-nums">{dates.dateTime(order.createdAt)}</span>
              </>
            ) : null}
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-5 px-6 pb-8">
          {order ? <OrderDetail order={order} labels={labels} /> : <p role="alert" className={cls.alert}>{t("orders.notFound")}</p>}
        </div>
      </SheetContent>
    </Sheet>
  );
}
