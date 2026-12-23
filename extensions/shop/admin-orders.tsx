import Link from "next/link";
import { getSetting } from "@/lib/settings";
import { getLocale } from "@/lib/i18n/server";
import { say } from "@/lib/i18n/localized";
import { requireAuth } from "@/lib/auth";
import { canEditCurrentPage } from "@/lib/access-guards";
import { adminPageLevels } from "@/lib/access-api";
import {
  CARD,
  PILL,
  PILL_AMBER,
  PILL_NEUTRAL,
  orderStatusLabels,
  CommerceOrdersTable,
  loadFullyReturned,
  loadOrderCount,
  loadOrders,
  loadStatusCounts,
} from "@/ext/commerce-kit/admin";
import { PaymentIssueList, loadPaymentIssues } from "@/ext/commerce-kit/payment-issues-admin";
import { isOrderStatus, ORDER_STATUSES } from "@/ext/commerce-kit";
import { OrderDesk } from "@/ext/commerce-kit/OrderDesk";
import { OrderPacking } from "@/ext/commerce-kit/OrderPacking";
import { PACK_PARAM, packBatch, parsePackParam } from "@/ext/commerce-kit/packing";
import { OPEN_PARAM, hasRecordSearch, parseRecordSearch, recordSearchParams } from "@/ext/record-search";
import { AdminPageTitle } from "@/components/admin/admin-titles";
import { QueuePager, currentPage } from "./admin-verify";
import { SHOP_RETURNS } from "./returns-config";
import { loadCheckoutFieldLabels, loadCheckoutFields, loadTransferProviders, loadTransferReportSpec } from "./shop-providers";

// 商店 adminPage:訂單一覽(狀態 filter pills + 動作)。積木全部來自
// @/ext/commerce-kit/admin,本檔只剩組裝。搜尋框在頂欄(index.ts 的 search 宣告),
// 這裡只讀網址上的條件。
// 角色與權限(core 1.50.0):只能看這一頁的角色沒有訂單動作;打不開對帳佇列的角色
// 看不到「待對帳」那顆連過去的 pill。「申請退貨」有兩條規則:只給能在
// 退貨管理建立退貨(那一頁的編輯)的人;商品都已經申請退貨的訂單改說一句,不給連結。
//
// 0.15.0:點一列打開明細(OrderDesk);勾選已付款的訂單去印出貨單。出貨單是同一頁帶 ?pack=,所以誰看得到
// 訂單、誰就印得到,不多一條 API,也不多一格權限。

const ORDERS_TABLE = "ext_shop_orders";
const ORDERS_PAGE = "/admin/ext/shop";
/** 一頁幾筆。更多的在下一頁(?page=):等最久的訂單在最後面,列不到就會漏寄。 */
const PAGE_SIZE = 100;

/** ?pack=:勾選的訂單的出貨單與合併的揀貨清單。 */
async function PackingPage({ orderNos }: { orderNos: string[] }) {
  const [found, shopName, fields] = await Promise.all([
    loadOrders(ORDERS_TABLE, { orderNos, limit: orderNos.length }),
    getSetting<string>("core.siteTitle", ""),
    loadCheckoutFields(),
  ]);
  return (
    <OrderPacking
      batch={packBatch(orderNos, found)}
      shopName={shopName}
      fields={fields.filter((field) => field.input !== "hidden")}
      ordersPage={ORDERS_PAGE}
    />
  );
}

export async function ShopOrdersPage({
  searchParams,
}: {
  params: Record<string, string>;
  searchParams: Record<string, string>;
}) {
  const user = await requireAuth("admin");
  if (searchParams[PACK_PARAM]) return <PackingPage orderNos={parsePackParam(searchParams[PACK_PARAM])} />;
  const raw = searchParams.status ?? "";
  const status = isOrderStatus(raw) ? raw : undefined;
  const search = parseRecordSearch(new URLSearchParams(searchParams));
  const searching = hasRecordSearch(search);
  const asked = currentPage(searchParams.page, Number.MAX_SAFE_INTEGER, PAGE_SIZE).page;
  const load = (page: number) => loadOrders(ORDERS_TABLE, { status, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE, search });
  const [askedOrders, counts, transferProviders, canEdit, levels, metaLabels, reportSpec, issues] = await Promise.all([
    load(asked),
    loadStatusCounts(ORDERS_TABLE),
    loadTransferProviders(),
    canEditCurrentPage(),
    adminPageLevels(user, { verify: "shop/verify", returns: "shop/returns" }),
    // 0.9.0:結帳欄位的名稱(插件宣告的;訂單上的值在 meta)。
    loadCheckoutFieldLabels(),
    loadTransferReportSpec(),
    // 0.15.0:錢和訂單對不上的(取消後才付款、重複付款…),不管目前的篩選都列在最上面。
    loadPaymentIssues(ORDERS_TABLE),
  ]);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  // 符合的有幾筆:沒有搜尋時就是各狀態的筆數;有搜尋、而且可能不只一頁,才另外算一次。
  const matching = !searching
    ? (status ? (counts[status] ?? 0) : total)
    : asked === 1 && askedOrders.length < PAGE_SIZE
      ? askedOrders.length
      : await loadOrderCount(ORDERS_TABLE, { status, search });
  const current = currentPage(String(asked), matching, PAGE_SIZE);
  const orders = current.page === asked ? askedOrders : await load(current.page);
  // 網址要打開的那一張不在這一頁列出的訂單裡(⌘K 找到較舊的):另外載入它。
  const openNo = String(searchParams[OPEN_PARAM] ?? "").trim().slice(0, 60);
  const [linked = null] = openNo && !orders.some((o) => o.orderNo === openNo) ? await loadOrders(ORDERS_TABLE, { orderNos: [openNo] }) : [];
  const canCreateReturn = levels.returns === "edit";
  const returned = canCreateReturn ? await loadFullyReturned(SHOP_RETURNS, orders) : [];
  // 狀態 pill 切換時保留搜尋條件(數字仍是全部訂單的各狀態筆數)。
  const withSearch = (next: string, page = 1) => {
    const params = recordSearchParams(search);
    if (next) params.set("status", next);
    if (page > 1) params.set("page", String(page));
    const query = params.toString();
    return query ? `${ORDERS_PAGE}?${query}` : ORDERS_PAGE;
  };
  const awaiting = counts.awaiting_verify ?? 0;
  const locale = await getLocale();
  const t = say(locale);
  const statusLabels = orderStatusLabels(t);

  return (
    <div className="flex max-w-5xl flex-col gap-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-black/85">
            <AdminPageTitle fallback={t("Orders", "訂單")} />
          </h1>
          <p className="mt-1 text-[13.5px] leading-relaxed text-black/55">
            {t(
              `${total} ${total === 1 ? "order" : "orders"}. Card payments update by themselves; approve bank transfers under Transfers to verify.`,
              `共 ${total} 筆。刷卡付款會自動更新；匯款訂單請到對帳佇列核可。`,
            )}
          </p>
        </div>
        {levels.verify === "none" ? null : (
          <Link
            href="/admin/ext/shop/verify"
            className={`${PILL} ${awaiting > 0 ? PILL_AMBER : PILL_NEUTRAL}`}
          >
            {t("To verify", "待對帳")} {awaiting}
          </Link>
        )}
      </header>

      <PaymentIssueList {...issues} locale={locale} actionsEndpoint={canEdit ? "/api/ext/shop" : undefined} />

      {/* 狀態 filter pills(URL 即狀態)。 */}
      <nav className="flex flex-wrap gap-1.5" aria-label={t("Filter by order status", "訂單狀態篩選")}>
        <Link
          href={withSearch("")}
          className={`${PILL} ${!status ? PILL_AMBER : PILL_NEUTRAL}`}
        >
          {t("All", "全部")} {total}
        </Link>
        {ORDER_STATUSES.map((s) => (
          <Link
            key={s}
            href={withSearch(s)}
            className={`${PILL} ${status === s ? PILL_AMBER : PILL_NEUTRAL}`}
          >
            {statusLabels[s]} {counts[s] ?? 0}
          </Link>
        ))}
      </nav>

      <section className={CARD}>
        {searching ? (
          <p className="mb-3 text-[12.5px] text-black/45">
            {t(`${matching} matching your search`, `符合搜尋條件 ${matching} 筆`)}
          </p>
        ) : null}
        <OrderDesk
          orders={orders}
          linked={linked}
          ordersPage={ORDERS_PAGE}
          labels={{ meta: metaLabels, reference: reportSpec.reference.label, transferProvider: transferProviders }}
        >
          <CommerceOrdersTable
            orders={orders}
            actionsEndpoint={canEdit ? "/api/ext/shop" : undefined}
            transferProvider={transferProviders}
            returnsPage={canCreateReturn ? "/admin/ext/shop/returns" : undefined}
            returned={returned}
            metaLabels={metaLabels}
            packing
            locale={locale}
            emptyText={total > 0 ? t("No matching orders.", "沒有符合的訂單。") : undefined}
          />
        </OrderDesk>
        <QueuePager locale={locale} label={t("Order pages", "訂單分頁")} total={matching} {...current} href={(page) => withSearch(status ?? "", page)} />
      </section>
    </div>
  );
}
