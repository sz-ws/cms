import Link from "next/link";
import { canEditCurrentPage } from "@/lib/access-guards";
import type { Locale } from "@/lib/i18n";
import { getLocale } from "@/lib/i18n/server";
import { say } from "@/lib/i18n/localized";
import {
  TransferVerifyQueue,
  loadOrderCount,
  loadOrders,
} from "@/ext/commerce-kit/admin";
import { reportSubject } from "@/ext/payment-kit/report-spec";
import { loadTransferProviders, loadTransferReportSpec } from "./shop-providers";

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
export function currentPage(raw: string | undefined, total: number, size = PAGE_SIZE): { page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(total / size));
  const asked = /^\d{1,6}$/.test(raw ?? "") ? Number(raw) : 1;
  return { page: Math.min(Math.max(asked, 1), pages), pages };
}

/** 一頁裝得下就不畫。訂單頁也用這一個。 */
export function QueuePager({ label, total, page, pages, href, locale = "zh-Hant" }: {
  label: string;
  total: number;
  page: number;
  pages: number;
  href: (page: number) => string;
  locale?: Locale;
}) {
  if (pages <= 1) return null;
  const t = say(locale);
  const link = "underline underline-offset-4";
  return (
    <nav aria-label={label} className="mt-3 flex flex-wrap items-center gap-3 text-[12.5px] text-black/55">
      <span className="tabular-nums">{t(`${total} in total, page ${page} of ${pages}`, `共 ${total} 筆，第 ${page}／${pages} 頁`)}</span>
      {page > 1 ? <Link href={href(page - 1)} className={link}>{t("Previous", "上一頁")}</Link> : null}
      {page < pages ? <Link href={href(page + 1)} className={link}>{t("Next", "下一頁")}</Link> : null}
    </nav>
  );
}

export async function ShopVerifyPage({ searchParams = {} }: { searchParams?: Record<string, string> } = {}) {
  const transferProviders = await loadTransferProviders();
  const reportedFilter = { status: "awaiting_verify" } as const;
  const waitingFilter = { status: "pending_payment", provider: transferProviders } as const;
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
  const locale = await getLocale();
  const t = say(locale);
  const actionsEndpoint = canEdit ? "/api/ext/shop" : undefined;
  const pageHref = (reportedPage: number, waitingPage: number) =>
    `/admin/ext/shop/verify?${new URLSearchParams({ reported: String(reportedPage), waiting: String(waitingPage) })}`;

  return (
    <div className="flex max-w-3xl flex-col gap-5">
      <header>
        <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-black/85">
          {t("Transfers to verify", "對帳佇列")}
        </h1>
        <p className="mt-1 text-[13.5px] leading-relaxed text-black/55">
          {t(
            `Check the transfers customers report here: look up the ${reportSubject(spec, locale)} in your bank account. Approving marks the order as paid. If you cannot find the transfer, send it back: the order returns to awaiting payment and the customer can report again. The account is set under `,
            `客人回報匯款後在這裡對帳：以${reportSubject(spec)}比對銀行入帳紀錄，核可即入帳（訂單標記已付款），對不到就退回（訂單回到待付款，客人可重新回報）。收款帳戶設定在`,
          )}
          <Link href="/admin/ext/banktransfer" className="underline underline-offset-4">
            {t("Bank transfer", "銀行轉帳")}
          </Link>
          {t(".", "。")}
        </p>
      </header>

      <section>
        <h2 className="mb-3 text-[15px] font-semibold tracking-[-0.01em] text-black/85">
          {t("To verify (reported)", "待對帳（已回報）")}
        </h2>
        <TransferVerifyQueue locale={locale} orders={orders} actionsEndpoint={actionsEndpoint} referenceLabel={spec.reference.label} />
        <QueuePager locale={locale} label={t("Pages of transfers to verify", "待對帳分頁")} total={reportedTotal} {...reported} href={(page) => pageHref(page, waiting.page)} />
      </section>

      <section>
        <h2 className="mb-1 text-[15px] font-semibold tracking-[-0.01em] text-black/85">
          {t("Waiting for the transfer (not reported)", "等待匯款（未回報）")}
        </h2>
        <p className="mb-3 text-[12.5px] leading-relaxed text-black/50">
          {t("Transfer orders the customer has not reported yet. If the money is in your bank account, mark it as received without waiting for a report.", "客人還沒回報的匯款訂單。銀行對到入帳可直接標記已收款，不必等回報。")}
        </p>
        <TransferVerifyQueue
          locale={locale}
          orders={waitingTransfer}
          actionsEndpoint={actionsEndpoint}
          directPaid
          emptyText={t("No orders are waiting for a transfer.", "目前沒有等待匯款的訂單。")}
          referenceLabel={spec.reference.label}
        />
        <QueuePager locale={locale} label={t("Pages of orders waiting for a transfer", "等待匯款分頁")} total={waitingTotal} {...waiting} href={(page) => pageHref(reported.page, page)} />
      </section>
    </div>
  );
}
