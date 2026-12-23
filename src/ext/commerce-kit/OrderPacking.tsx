"use client";

import Link from "next/link";
import { useDateFormatter } from "@/components/DateTimeProvider";
import { useT } from "@/lib/i18n/I18nProvider";
import type { PublicCheckoutField } from "./checkout-fields";
import { pickList, pieces, shipTo, type PackBatch } from "./packing";
import { cls } from "./returns-ui";
import type { CommerceOrder } from "./types";

// 出貨單(訂單頁帶 ?pack=):一張合併的揀貨清單,接著每張訂單一張出貨單,各從新的一頁開始。
// 給客人看的那幾張不寫金額,也不寫附註(對帳紀錄是店家自己的)。所有內容都當文字畫。

/**
 * 列印時只留下 [data-print-sheet]:它的外層留著但不佔位(後台的側欄、頂欄、捲動容器都不用知道這件事),
 * 其餘一律不印。只有這一頁放這段樣式,別的後台頁照舊。
 */
const PRINT_CSS = `
@media print {
  @page { margin: 12mm; }
  body *:not(:has([data-print-sheet]), [data-print-sheet], [data-print-sheet] *) { display: none !important; }
  html, body, body *:has([data-print-sheet]) {
    display: block !important; position: static !important; width: auto !important; max-width: none !important;
    height: auto !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important;
    overflow: visible !important; background: #fff !important; box-shadow: none !important;
  }
  [data-print-sheet] { display: block !important; }
  [data-print-sheet] > section { box-shadow: none !important; border-radius: 0 !important; padding: 0 !important; margin: 0 !important; background: #fff !important; }
  [data-print-sheet] > section:not(:last-child) { break-after: page; }
  [data-print-sheet] tr, [data-print-sheet] dl { break-inside: avoid; }
}`;

const PAPER =
  "rounded-[14px] admin:rounded-[calc(14px*var(--admin-radius-scale,1))] bg-white px-5 py-5 sm:px-8 sm:py-7 text-black shadow-[0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04)]";

function ItemTable({ rows }: { rows: readonly { name: string; qty: number }[] }) {
  const t = useT();
  return (
    <table className="mt-5 w-full text-left text-[14px]">
      <thead>
        <tr className="border-b border-black/30 text-[12px] text-black/60">
          <th className="w-7 pb-1.5"><span className="sr-only">{t("orders.pack.checked")}</span></th>
          <th className="pb-1.5 pr-3 font-medium">{t("orders.pack.item")}</th>
          <th className="w-16 pb-1.5 text-right font-medium">{t("orders.pack.qty")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={i} className="border-b border-black/10 align-top">
            <td className="py-2"><span aria-hidden className="mt-[3px] block size-3.5 rounded-[3px] border border-black/50" /></td>
            <td className="py-2 pr-3 [overflow-wrap:anywhere]">{row.name}</td>
            <td className="py-2 text-right text-[15px] font-semibold tabular-nums">{row.qty}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Slip({ order, shopName, fields }: { order: CommerceOrder; shopName: string; fields: readonly PublicCheckoutField[] }) {
  const t = useT();
  const dates = useDateFormatter();
  const address = shipTo(order);
  const extra = fields.flatMap((field) => (order.meta[field.name] ? [{ label: field.label, value: order.meta[field.name] }] : []));
  const row = (label: string, value: string, big = false) => (
    <>
      <dt className="text-[12px] leading-[1.7] text-black/60">{label}</dt>
      <dd className={`min-w-0 whitespace-pre-line [overflow-wrap:anywhere] ${big ? "text-[16px] font-semibold" : "text-[14px]"}`}>{value}</dd>
    </>
  );
  return (
    <section className={PAPER}>
      <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-[18px] font-semibold tracking-[-0.01em]">{shopName}</h2>
        <p className="text-[12.5px] text-black/60">
          <span className="font-mono">{order.orderNo}</span>
          <span className="ml-2 tabular-nums">{dates.date(order.createdAt)}</span>
        </p>
      </header>
      <dl className="mt-5 grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
        {row(t("orders.name"), order.customerName, true)}
        {row(t("orders.phone"), order.customerPhone || t("orders.notGiven"), true)}
        {row(t("orders.address"), address || t("orders.notGiven"), true)}
        {order.shippingMethod ? row(t("orders.method"), order.shippingMethod) : null}
        {extra.map((field) => <div key={field.label} className="contents">{row(field.label, field.value)}</div>)}
      </dl>
      <ItemTable rows={order.lines} />
      <p className="mt-3 text-right text-[13px] tabular-nums text-black/70">{t("orders.pack.pieces", { count: pieces(order.lines) })}</p>
    </section>
  );
}

export function OrderPacking({
  batch,
  shopName,
  fields = [],
  ordersPage,
}: {
  batch: PackBatch;
  shopName: string;
  /** 印在出貨單上的結帳欄位(例如賀卡內容);客人看不到的(hidden)呼叫端先拿掉。 */
  fields?: readonly PublicCheckoutField[];
  ordersPage: string;
}) {
  const t = useT();
  const { orders, skipped, missing } = batch;
  const picks = pickList(orders);
  const noAddress = orders.filter((order) => !order.shipAddress?.trim());
  return (
    <div className="flex max-w-3xl flex-col gap-4 text-black/85 admin:text-ink/85">
      <style>{PRINT_CSS}</style>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em]">{t("orders.pack.title")}</h1>
          <p className="mt-1 text-[13.5px] text-black/55 admin:text-ink/55">{t("orders.pack.summary", { orders: orders.length, pieces: pieces(picks) })}</p>
        </div>
        <div className="flex gap-2">
          <Link href={ordersPage} className={cls.quiet}>{t("orders.pack.back")}</Link>
          <button type="button" disabled={orders.length === 0} onClick={() => window.print()} className={cls.primary}>{t("orders.pack.print")}</button>
        </div>
      </header>
      {skipped.length > 0 ? (
        <p role="status" className={cls.notice}>
          {t("orders.pack.skipped", { list: skipped.map((o) => `${o.orderNo} (${t(`orders.status.${o.status}`)})`).join(", ") })}
        </p>
      ) : null}
      {missing.length > 0 ? <p role="status" className={cls.notice}>{t("orders.pack.missing", { list: missing.join(", ") })}</p> : null}
      {noAddress.length > 0 ? (
        <p role="status" className={cls.notice}>{t("orders.pack.noAddress", { list: noAddress.map((o) => o.orderNo).join(", ") })}</p>
      ) : null}
      {orders.length === 0 ? (
        <p className="rounded-[12px] admin:rounded-[calc(12px*var(--admin-radius-scale,1))] bg-black/[0.02] admin:bg-ink/[0.02] px-4 py-10 text-center text-[13px] text-black/40 admin:text-ink/40">
          {t("orders.pack.empty")}
        </p>
      ) : (
        <div data-print-sheet="" className="flex flex-col gap-4">
          <section className={PAPER}>
            <h2 className="text-[18px] font-semibold tracking-[-0.01em]">{t("orders.pack.pickList")}</h2>
            <p className="mt-1 text-[12.5px] leading-relaxed text-black/60 [overflow-wrap:anywhere]">{orders.map((o) => o.orderNo).join(" · ")}</p>
            <ItemTable rows={picks} />
          </section>
          {orders.map((order) => <Slip key={order.orderNo} order={order} shopName={shopName} fields={fields} />)}
        </div>
      )}
    </div>
  );
}
