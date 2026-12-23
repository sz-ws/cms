import Link from "next/link";
import { getSetting } from "@/lib/settings";
import { canEditCurrentPage } from "@/lib/access-guards";
import {
  TransferVerifyQueue,
  loadOrderCount,
  loadOrders,
} from "@/ext/commerce-kit/admin";
import { reportSubject } from "@/ext/payment-kit/report-spec";
import { loadTransferReportSpec } from "./shop-providers";

// 商店 adminPage:對帳佇列 —— 匯款的人工閘口(人工轉帳查不到帳,到帳只有
// 店家看得到,所以狀態切換是人工一級公民)。兩區:
//   1. 待對帳(awaiting_verify):客人已回報匯款(要填什麼照收款方式的設定)→ 核可/退回。
//   2. 等待匯款(pending_payment 的匯款訂單):客人還沒回報 —— 銀行對到帳
//      也可直接「標記已收款」,不必等回報。
// 核可 → settleManual → payment:succeeded → 訂單 paid;退回 → 回待付款。
// 兩區各自分頁(一頁 PAGE_SIZE 筆,網址 ?reported=、?waiting= 是頁碼)。等待匯款那一區在 SQL 就只挑匯款訂單:
// 沒付完的刷卡訂單再多,也不會把等著的匯款擠掉。
// 只能看這一頁的角色:兩區照列,沒有核可、退回、標記已收款。

const ORDERS_TABLE = "ext_shop_orders";

const PAGE_SIZE = 50;

/** 網址上的頁碼 → 1..最後一頁(處理掉幾筆之後頁數變少,也不會停在空的一頁)。 */
function currentPage(raw: string | undefined, total: number): { page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const asked = /^\d{1,6}$/.test(raw ?? "") ? Number(raw) : 1;
  return { page: Math.min(Math.max(asked, 1), pages), pages };
}

/** 一頁裝得下就不畫。 */
function QueuePager({ label, total, page, pages, href }: {
  label: string;
  total: number;
  page: number;
  pages: number;
  href: (page: number) => string;
}) {
  if (pages <= 1) return null;
  const link = "underline underline-offset-4";
  return (
    <nav aria-label={label} className="mt-3 flex flex-wrap items-center gap-3 text-[12.5px] text-black/55">
      <span className="tabular-nums">共 {total} 筆，第 {page}／{pages} 頁</span>
      {page > 1 ? <Link href={href(page - 1)} className={link}>上一頁</Link> : null}
      {page < pages ? <Link href={href(page + 1)} className={link}>下一頁</Link> : null}
    </nav>
  );
}

export async function ShopVerifyPage({ searchParams = {} }: { searchParams?: Record<string, string> } = {}) {
  const transferProvider = (await getSetting<string>("ext.shop.transferProvider", "")).trim();
  const reportedFilter = { status: "awaiting_verify" } as const;
  const waitingFilter = { status: "pending_payment", provider: transferProvider } as const;
  const [reportedTotal, waitingTotal, canEdit, spec] = await Promise.all([
    loadOrderCount(ORDERS_TABLE, reportedFilter),
    loadOrderCount(ORDERS_TABLE, waitingFilter),
    canEditCurrentPage(),
    loadTransferReportSpec(),
  ]);
  const reported = currentPage(searchParams.reported, reportedTotal);
  const waiting = currentPage(searchParams.waiting, waitingTotal);
  const [orders, waitingTransfer] = await Promise.all([
    loadOrders(ORDERS_TABLE, { ...reportedFilter, limit: PAGE_SIZE, offset: (reported.page - 1) * PAGE_SIZE }),
    loadOrders(ORDERS_TABLE, { ...waitingFilter, limit: PAGE_SIZE, offset: (waiting.page - 1) * PAGE_SIZE }),
  ]);
  const actionsEndpoint = canEdit ? "/api/ext/shop" : undefined;
  const pageHref = (reportedPage: number, waitingPage: number) =>
    `/admin/ext/shop/verify?${new URLSearchParams({ reported: String(reportedPage), waiting: String(waitingPage) })}`;

  return (
    <div className="flex max-w-3xl flex-col gap-5">
      <header>
        <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-black/85">
          對帳佇列
        </h1>
        <p className="mt-1 text-[13.5px] leading-relaxed text-black/55">
          客人回報匯款後在這裡對帳：以{reportSubject(spec)}比對銀行入帳紀錄，核可即入帳（訂單標記已付款），對不到就退回（訂單回到待付款，客人可重新回報）。收款帳戶設定在
          <Link href="/admin/ext/banktransfer" className="underline underline-offset-4">
            銀行轉帳
          </Link>
          。
        </p>
      </header>

      <section>
        <h2 className="mb-3 text-[15px] font-semibold tracking-[-0.01em] text-black/85">
          待對帳（已回報）
        </h2>
        <TransferVerifyQueue orders={orders} actionsEndpoint={actionsEndpoint} referenceLabel={spec.reference.label} />
        <QueuePager label="待對帳分頁" total={reportedTotal} {...reported} href={(page) => pageHref(page, waiting.page)} />
      </section>

      <section>
        <h2 className="mb-1 text-[15px] font-semibold tracking-[-0.01em] text-black/85">
          等待匯款（未回報）
        </h2>
        <p className="mb-3 text-[12.5px] leading-relaxed text-black/50">
          客人還沒回報的匯款訂單。銀行對到入帳可直接標記已收款，不必等回報。
        </p>
        <TransferVerifyQueue
          orders={waitingTransfer}
          actionsEndpoint={actionsEndpoint}
          directPaid
          emptyText="目前沒有等待匯款的訂單。"
          referenceLabel={spec.reference.label}
        />
        <QueuePager label="等待匯款分頁" total={waitingTotal} {...waiting} href={(page) => pageHref(reported.page, page)} />
      </section>
    </div>
  );
}
