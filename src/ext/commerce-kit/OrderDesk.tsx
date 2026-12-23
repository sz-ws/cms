"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { createContext, useContext, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { useOptionalT, useT } from "@/lib/i18n/I18nProvider";
import { OPEN_PARAM } from "../record-search";
import { OrderDetailSheet, type OrderDetailLabels } from "./OrderDetailSheet";
import { MAX_PACK_ORDERS, isPackable, packHref } from "./packing";
import { cls } from "./returns-ui";
import type { CommerceOrder } from "./types";

// 訂單列表外面的那一層(client):點一列打開明細 sheet、勾選已付款的訂單去印出貨單。表格本身照舊是
// server 元件(admin.tsx 的 CommerceOrdersTable),裡面的按鈕與勾選框從 context 拿狀態;沒有包這一層的
// 頁面,編號照舊只是字。
//
// 打開哪一張寫在網址(?open=<訂單編號>,⌘K 的結果也是這個參數),所以重新整理還在、連結可以給同事。
// 資料就是這一頁載入的訂單:看得到列表的人才有,沒有另外一條 API。

interface Desk {
  open: (orderNo: string) => void;
  packable: readonly string[];
  picked: readonly string[];
  toggle: (orderNo: string) => void;
  toggleAll: () => void;
}

const DeskContext = createContext<Desk | null>(null);

const CHECKBOX = "block size-4 accent-(--admin-accent)";
/** 列裡面自己有動作的東西:點它們不打開明細。 */
const INTERACTIVE = "a, button, input, select, textarea, label";

/** 訂單編號:點了打開明細(鍵盤也走這裡;滑鼠點整列都可以)。 */
export function OrderOpenButton({ orderNo }: { orderNo: string }) {
  const desk = useContext(DeskContext);
  const t = useOptionalT();
  if (!desk) return <>{orderNo}</>;
  return (
    <button
      type="button"
      onClick={() => desk.open(orderNo)}
      title={t?.("orders.open")}
      className="rounded-[4px] underline decoration-black/20 admin:decoration-ink/20 underline-offset-4 transition-colors hover:decoration-black/60 admin:hover:decoration-ink/60"
    >
      {orderNo}
    </button>
  );
}

/** 一列的勾選框;不是已付款的訂單不畫。 */
export function OrderPackBox({ orderNo }: { orderNo: string }) {
  const desk = useContext(DeskContext);
  const t = useOptionalT();
  if (!desk || !desk.packable.includes(orderNo)) return null;
  const checked = desk.picked.includes(orderNo);
  return (
    <input
      type="checkbox"
      checked={checked}
      disabled={!checked && desk.picked.length >= MAX_PACK_ORDERS}
      onChange={() => desk.toggle(orderNo)}
      aria-label={t?.("orders.pack.select", { no: orderNo })}
      className={CHECKBOX}
    />
  );
}

/** 表頭的勾選框:這一頁所有已付款的訂單(最多 MAX_PACK_ORDERS 張)。 */
export function OrderPackAll() {
  const desk = useContext(DeskContext);
  const t = useOptionalT();
  if (!desk || desk.packable.length === 0) return null;
  const all = desk.picked.length >= Math.min(desk.packable.length, MAX_PACK_ORDERS);
  return (
    <input
      type="checkbox"
      checked={all}
      ref={(el) => { if (el) el.indeterminate = !all && desk.picked.length > 0; }}
      onChange={desk.toggleAll}
      aria-label={t?.("orders.pack.selectAll")}
      className={CHECKBOX}
    />
  );
}

/** 只換網址上的 ?open=,不重新載入列表。state 給 null:帶著 Next 自己的 state 的話,它不會更新 useSearchParams。 */
function setOpenParam(orderNo: string | null): void {
  const url = new URL(window.location.href);
  if (orderNo) url.searchParams.set(OPEN_PARAM, orderNo);
  else url.searchParams.delete(OPEN_PARAM);
  window.history.replaceState(null, "", url);
}

export function OrderDesk({
  orders,
  linked = null,
  ordersPage,
  labels,
  children,
}: {
  /** 這一頁列出的訂單。 */
  orders: CommerceOrder[];
  /** 網址 ?open= 指的那一張不在列表上時(較舊的、別的狀態),頁面另外載入的。 */
  linked?: CommerceOrder | null;
  /** 這一頁的網址,如 "/admin/ext/shop"。 */
  ordersPage: string;
  labels?: OrderDetailLabels;
  children: ReactNode;
}) {
  const t = useT();
  const openNo = useSearchParams().get(OPEN_PARAM)?.trim() || null;
  const found = openNo ? (orders.find((o) => o.orderNo === openNo) ?? (linked?.orderNo === openNo ? linked : null)) : null;
  // 關閉動畫期間留著最後一張(openNo 是 null 時 sheet 正在收)。
  const [last, setLast] = useState<CommerceOrder | null>(found);
  if (openNo && found !== last) setLast(found);

  const [chosen, setChosen] = useState<readonly string[]>([]);
  const packable = useMemo(() => orders.filter(isPackable).map((o) => o.orderNo), [orders]);
  // 重新載入後已經不是「已付款」的(例如剛標記出貨)自動不算在內。
  const picked = useMemo(() => packable.filter((no) => chosen.includes(no)), [packable, chosen]);

  const desk = useMemo<Desk>(
    () => ({
      open: setOpenParam,
      packable,
      picked,
      toggle: (no) => setChosen(picked.includes(no) ? picked.filter((p) => p !== no) : [...picked, no]),
      toggleAll: () => setChosen(picked.length >= Math.min(packable.length, MAX_PACK_ORDERS) ? [] : packable.slice(0, MAX_PACK_ORDERS)),
    }),
    [packable, picked],
  );

  // 點整列也打開明細。表格是 server 元件畫的,所以在外面聽;列上的 data-order-no 說是哪一張。
  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest(INTERACTIVE) || window.getSelection()?.toString()) return;
    const no = target.closest<HTMLElement>("[data-order-no]")?.dataset.orderNo;
    if (no) setOpenParam(no);
  };

  return (
    <DeskContext.Provider value={desk}>
      {packable.length > 0 ? (
        <div className="mb-3 flex min-h-9 flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <p role="status" className="text-[12.5px] tabular-nums text-black/45 admin:text-ink/45">
            {picked.length > 0 ? t("orders.pack.picked", { count: picked.length }) : t("orders.pack.hint")}
          </p>
          {picked.length > 0 ? (
            <Link href={packHref(ordersPage, picked)} prefetch={false} className={cls.primary}>{t("orders.pack.open")}</Link>
          ) : null}
        </div>
      ) : null}
      <div onClick={onClick} className="[&_tr[data-order-no]]:cursor-pointer [&_tr[data-order-no]]:transition-colors [&_tr[data-order-no]:hover]:bg-black/[0.015] admin:[&_tr[data-order-no]:hover]:bg-ink/[0.015]">
        {children}
      </div>
      <OrderDetailSheet orderNo={openNo} order={openNo ? found : last} labels={labels} onClose={() => setOpenParam(null)} />
    </DeskContext.Provider>
  );
}
