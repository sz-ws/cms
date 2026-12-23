import { shopMigrations } from "./schema";
import { recentPurchases } from "./public-feeds";
import { SHOP_CHECKOUT_SETTINGS } from "./checkout-options";
import { defineExtension } from "@/ext/types";
import { AdminAttention } from "@/ext/admin-attention";
import { publicDetailFieldSlot } from "@/ext/core-slots";
import { fill } from "@/ext/slots";
import type { ApiCtx } from "@/ext/types";
import { db } from "@/lib/db";
import {
  createCommerceAgentTools,
  createCommerceCheckoutHandler,
  countPaymentIssues,
  createOrderStatusHandler,
  createPaymentIssueHandler,
  createPromoCatalog,
  createPromoDeleteHandler,
  createPromoQuoteHandler,
  createPromoSaveHandler,
  createShippingConfigHandler,
  createTransferReportHandler,
  createTransferVerifyHandler,
  createReturnsApiRoutes,
  createCartItemsHandler,
  createCustomerReturnRoutes,
  markOrderPaid,
  reconcilePayment,
  sweepPayments,
  CATALOG_SETTINGS,
  ORDER_SEARCH_FIELDS,
  PROMOS_CAPABILITY,
  RETURN_STATUS_SET,
  parseShippingConfig,
} from "@/ext/commerce-kit";
import { PromoLinkWidget } from "./promo-link-widget";
import { ShopShippingPage } from "./admin-shipping";
import { ShopPromosPage } from "./admin-promos";
import { ShopOrdersPage } from "./admin-orders";
import { ShopVerifyPage } from "./admin-verify";
import { ShopReturnsPage } from "./admin-returns";
import { ShopCartLinkPage } from "./admin-cart-link";
import { CUSTOMER_RETURN_DAYS_KEY, SHOP_RETURNS, SHOP_RETURNS_SEARCH, SHOP_RETURN_SETTINGS } from "./returns-config";
import { ShopCartPage, ShopCheckoutPage } from "./public-pages";
import { ProductBuy } from "./product-buy";
import { checkoutVisitorHandler } from "./checkout-visitor";
import { shopSkills } from "./skills";

// 商店 extension —— commerce-kit 的薄接線層(引擎全部來自 @/ext/commerce-kit,
// 這裡只有:表名、settings、route 宣告、admin 頁組裝、payment:succeeded 綁定)。
//
// 商品來源:declarative `catalog` extension 的 `catalog.product`(name + price),
// 結帳時伺服器重新讀價,永不信 client。購物車在瀏覽器 localStorage(cart-store.ts)
// —— 車只是結帳前的暫存 UI 狀態,訂單才是事實;等做棄單行銷再上桌。
//
// 收款走 payment capability:
//   - 刷卡:settings.cardProvider 指向任一 gateway provider(如 "newebpay",
//     需另行安裝該 extension)。
//   - 匯款:settings.transferProvider 指向 manual provider(預設 "banktransfer")。
//     客人回報匯款(要填什麼照它的 reportSpec)→ 訂單進 awaiting_verify → admin 對帳佇列核可 →
//     settleManual → payment:succeeded → 訂單 paid。
// 兩條路對訂單而言完全同構 —— 都只靠下方那一個 hook。
//
// 受管訂單(0.2.0):有插件以 `commerce:orders`(provider id = 訂單表名)接手訂單時,
// commerce-kit 的結帳 handler 把整筆結帳交給它(訂單管理插件)。shop 這邊不做判斷、
// 沒有開關 —— 結帳頁照那個插件的要求切換表單。結帳頁開關在 checkout-options.ts。
//
// 退貨(0.6.0):已出貨、已完成的訂單可以建立退貨(店家代客人建立)→ 同意/拒絕 →
// 收到退貨(裝了庫存插件時可放回庫存,和狀態同一個 batch)→ 登記退款 → 結案。引擎在
// commerce-kit/returns-engine.ts;退款只記錄,錢要店家自己在金流或銀行退。退貨是訂單旁的
// 獨立紀錄,不改訂單狀態,所以受管訂單也適用。
//
// 不預裝(newebpay 前例):要用的站自行加進 extensions/registry.ts。

const ORDERS_TABLE = "ext_shop_orders";
const PROMOS_TABLE = "ext_shop_promos";
/** 後台的優惠碼頁(下面 adminPages 的 promos)。 */
const PROMOS_ADMIN_PATH = "/admin/ext/shop/promos";
const SHIPPING_KEY = "ext.shop.shippingConfig";
// ScopedSettings 收**完整** key(ext.<extId>.<key>)—— 只給區域名會 throw。
const CARD_PROVIDER_KEY = "ext.shop.cardProvider";
// 兩個消費者:核帳 route(經 ctx.services.settings)與 agent 的核可 tool(kit 自建
// scoped settings)。同一個常數 = 不可能分家。
const TRANSFER_PROVIDER_KEY = "ext.shop.transferProvider";

async function resolveProvider(
  ctx: ApiCtx,
  method: "card" | "transfer",
): Promise<string> {
  const key = method === "card" ? CARD_PROVIDER_KEY : TRANSFER_PROVIDER_KEY;
  return (await ctx.services.settings.get<string>(key, "")).trim();
}

export const shop = defineExtension({
  id: "shop",
  name: { en: "Shop", "zh-Hant": "商店" },
  // 0.8.0:受管訂單的匯款結局頁直接回報(TransferReportForm、transfer-report.ts),欄位照
  // `commerce:orders` provider 的 transferReport();沒有 core 的新需求。
  // 0.9.0(core 1.63.0):訂單管理插件看 `commerce:orders` provider 與它的 storefront();結帳欄位
  // (commerce:checkout-fields)與訂單 meta;回報要填什麼照匯款方式的 reportSpec(),一律送這裡的
  // transfer-report;收件地區在運費設定;金額照 core.currency。migrations 0005–0007。
  // 0.10.0:站台決定「登入」與「繼續購物」連去哪:結帳頁的登入直接連到網站的登入頁(publicSignInPage,帶
  // ?next=),空的購物車連回 shopHref。沒有 core 的新需求。
  // 0.10.1:回報匯款的參考碼格式不對時,說要填幾位數字(不再先跳出瀏覽器的「格式不符」)。
  // 0.11.0:要登入才能結帳時,沒登入的人先看到「先登入」(不畫表單);結帳欄位有 autocomplete、優惠碼欄沒有
  // 範例代碼;結帳頁的標題由 CheckoutView 畫,成立訂單之後是「訂單已成立」;結帳回覆帶 expiresAt 時寫出
  // 付款期限;每行匯款指示可以複製;空的結帳頁連回 shopHref。沒有 core 的新需求。
  // 0.11.1:CheckoutView 的 contact 多收 phone、address(站台已經知道的,例如會員存的),先帶入、照樣能改。
  // 0.12.0(core 1.74.0):購物車頁與結帳頁的內容各是一個插槽(slots.ts 的 ShopCart、ShopCheckout),別的插件或
  // 站台用 wrap 包起來,不必另開路由檔重組這一頁。「繼續購物」沒指定時,商品目錄開著就連它的列表頁(原本一律回首頁)。
  // 0.13.0(core 1.76.0):優惠碼有開始與結束,各是日期加時間(照站台時區;只選日期 = 整天),列表多一欄「期間」,
  // 分得出尚未開始、已過期、已用完。優惠碼表單上有一個插槽(core 的 AdminPromoFormFields),別的插件可以多放一格。
  // 商店以 commerce:promos 提供優惠碼目錄(別的插件問一個代碼現在的折扣、用量、開關與期限,不必讀 ext_shop_promos)。
  // 任何公開頁的網址帶 ?promo=代碼,瀏覽器記 30 天(PromoLinkCapture),結帳頁先帶入並試算,客人不用自己打。
  // 同一版:客人可以在自己的訂單上申請退貨(returns/customer、ReturnRequest.tsx)。新設定 customerReturnDays
  // (出貨後幾天內可以申請;預設 0 = 不開放,升級的店在打開之前什麼都不會多)。金額客人不填,照舊由店家登記退款時決定;
  // 客人申請的在退貨管理標「客人申請」。沒有 migration。
  // 同一版:結帳頁帶入連結上的優惠碼時,試算回來之前客人已經自己用過優惠碼那一欄(打字、套用、移除)就不改他的;
  // 試算沒做成(太頻繁)時欄位空著、不顯示錯誤。
  // 0.13.1:刷卡(跳轉金流)時記下那次送出(cart-store.ts 的 leftCheckout,這個分頁的 sessionStorage):客人從付款頁按
  // 上一頁或重新整理回到結帳頁,內容沒改就再送同一個 requestId,訂單管理插件認得是同一張訂單、給一份新的付款表單,
  // 不會多一張佔著庫存與優惠碼的訂單;那張已經不能付(取消、過期、付過)時當成新的一筆再送一次。購物車清空時一起忘掉。
  // 0.14.0:結帳表單也能先帶入收件地區(CheckoutContact.region,例如會員存的;不在運費設定的地區裡就不帶);
  // shopShippingRegions() 給別的插件同一份地區選項(例如會員資料頁)。
  // 0.14.1:結帳頁只在購物車有東西、而且瀏覽器有登入提示(core 的 signed_in cookie)時才問 checkout-visitor;
  // 其他訪客不再多一次伺服器請求。登入的會員照舊。一定要登入才能結帳時,沒有提示照樣問(改版前登入的會員)。
  // 0.15.0:訂單頁點一列看明細(收件地址、電話、地區、配送方式、金額、付款與匯款回報、附註),勾選已付款的訂單印
  // 出貨單與合併的揀貨清單(同一頁 ?pack=)。購物車連結:/shop/cart?add=<商品>:2,<商品>:1&promo=代碼 打開就是裝好的
  // 購物車,後台多一頁「購物車連結」挑商品組連結。
  // 0.15.0(同一版):訂單和錢對得起來(migration 0008,要按「套用更新」)。同一次送出(requestId)只成立一筆訂單,重送回到
  // 同一筆;取消還沒付款的訂單會還回優惠碼的用量;訂單取消後才收到的付款、第二筆付款列在訂單頁等店家處理(重新成立
  // 訂單,或自己退款之後標記),側欄的「訂單」有點;刷卡成功但訂單沒跟上的,金流再通知或每半小時自動補上。對帳佇列只列
  // 匯款訂單、可以翻頁。
  // 0.15.0:四個給 AI 助理的技能(skills.ts:核對匯款、出貨、取消與退款、回覆客人)。core 沒有 agentSkills 的版本會忽略。
  // 0.16.0:價格或運費變了先請客人確認(expectedTotal);運費看地區時地區必選;訂單頁分頁;換過匯款方式的舊訂單核得了帳。
  // 0.17.0(core 2.4.0):預設的商品頁有數量、「加入購物車」與「查看購物車」,裝好就能賣;站台有自己的商品頁就不會
  // 出現,要換掉或拿掉用插槽 ShopProductBuy。前台與後台的文字照網站語言(core.locale):多了英文,中文一個字都沒改。
  // 還沒設定語言的站是英文(核心的預設),購物車與結帳頁會從中文變成英文;要中文就在「設定 → 一般」選繁體中文。
  version: "0.17.0",
  // ^1.31.0:宣告了 agentTools(1.30.0 的新表面),而那批 tool 的 write 動詞用了
  // 1.31.0 的 AgentTool.summarize(確認卡的中文摘要)。舊 core 會安靜地忽略這兩個
  // 欄位 —— agentTools 整個不見、摘要退回英文,兩者都沒有錯誤訊息,所以版號要標到
  // 實際用到的那一版。
  //
  // ^1.40.0:訂單頁宣告搜尋(頂欄搜尋框、⌘K 找訂單)。
  //
  // ^1.48.0:publicFeeds(給宣告式插件 script 的公開資料)。
  //
  // ^1.49.0:商品目錄併進 commerce-kit,開關(ext.shop.catalog)在這裡的設定。
  //
  // ^1.50.0:退貨(commerce-kit 的退貨引擎、API、後台頁與 returns 狀態組);
  // 各 API 以 accessAs 跟著對應後台頁的角色權限。
  //
  // ^1.52.0(0.7.0):commerce-kit 的唯讀模式(運費、優惠碼、對帳佇列)與訂單列表的
  // loadFullyReturned / returned。
  //
  // ^1.63.0(0.9.0):OrderManager / storefrontOf、結帳欄位、reportSpec、運費的 regions 與
  // CurrencyProvider。
  //
  // ^1.74.0(0.12.0):插槽(defineSlot、<Slot>)與商品目錄的 CATALOG_LIST_PATH。
  //
  // ^1.76.0(0.13.0):優惠碼的期間、表單插槽 AdminPromoFormFields、優惠碼目錄(commerce:promos)與 ?promo= 連結;
  // 客人自己申請退貨(createCustomerReturnRoutes)。
  // ^2.0.0:core 2.0(公開頁整頁存起來)。只換範圍,插件版本不變。
  // ^2.4.0(0.17.0):商品頁的插槽 publicDetailFieldSlot、say / useSay。
  coreApi: "^2.4.0",
  description:
    { en: "Catalog, cart, checkout, orders and returns. Take cards or bank transfers; transfers are checked by hand in the admin.", "zh-Hant": "商品目錄、購物車、結帳、訂單與退貨管理：刷卡或匯款收款，匯款由後台人工對帳。" },
  icon: "shopping-cart",
  // 1.39.0:側欄「商務」一區;付款方式(banktransfer、newebpay)掛在這個資料夾底下。
  menu: { section: "commerce", order: 20 },
  settings: [
    // 0.5.0:商品目錄開關。定義在 commerce-kit(商店啟用且這個沒關,商品目錄才啟用)。
    ...CATALOG_SETTINGS,
    {
      key: "cardProvider",
      label: { en: "Card payments", "zh-Hant": "信用卡付款" },
      description: { en: "The plugin ID, for example newebpay. Leave empty if you do not take cards.", "zh-Hant": "輸入插件代號，例如 newebpay。不提供刷卡就留空。" },
      type: "text",
      default: "",
    },
    {
      key: "transferProvider",
      label: { en: "Bank transfer payments", "zh-Hant": "匯款付款" },
      description: { en: "The plugin ID. The default is banktransfer (Bank transfer). Leave empty if you do not take transfers.", "zh-Hant": "輸入插件代號，預設是 banktransfer（銀行轉帳）。不提供匯款就留空。" },
      type: "text",
      default: "banktransfer",
    },
    // 結帳頁開關(電話地址必填、結帳頁說明);定義與說明見
    // checkout-options.ts,README「設定」一節有整表。
    ...SHOP_CHECKOUT_SETTINGS,
    // 客人自己申請退貨:出貨後幾天內可以申請(0 = 不開放,預設);定義在 returns-config.ts。
    ...SHOP_RETURN_SETTINGS,
  ],
  migrations: shopMigrations,
  uninstall: [
    {
      id: "0001_drop_orders",
      sql: `
        DROP INDEX IF EXISTS idx_ext_shop_orders_status;
        DROP INDEX IF EXISTS idx_ext_shop_orders_created;
        DROP TABLE IF EXISTS ext_shop_orders
      `,
    },
    {
      id: "0002_drop_promos",
      sql: `DROP TABLE IF EXISTS ext_shop_promos`,
    },
    {
      // 退貨跟著訂單走:訂單表都刪了,退貨與它的交易收據留著也對不回任何訂單。
      // 放回庫存的流水帳在庫存插件的表裡,不受影響。
      id: "0004_drop_returns",
      sql: `
        DROP INDEX IF EXISTS idx_ext_shop_return_events_return;
        DROP INDEX IF EXISTS idx_ext_shop_return_requests_order;
        DROP INDEX IF EXISTS idx_ext_shop_return_requests_status;
        DROP INDEX IF EXISTS idx_ext_shop_return_requests_created;
        DROP TABLE IF EXISTS ext_shop_return_events;
        DROP TABLE IF EXISTS ext_shop_return_requests;
        DROP TABLE IF EXISTS ext_shop_return_operations
      `,
    },
  ],
  adminPages: [
    {
      slug: "",
      title: { en: "Orders", "zh-Hant": "訂單" },
      component: ShopOrdersPage,
      // 1.40.0:頂欄搜尋框(名字、電話、Email、訂單編號、下單期間),⌘K 也找得到訂單。
      search: {
        placeholder: { en: "Name, phone, email or order number", "zh-Hant": "姓名、電話、Email 或訂單編號" },
        fields: ORDER_SEARCH_FIELDS,
        global: {
          id: "orders",
          label: { en: "Orders", "zh-Hant": "訂單" },
          table: ORDERS_TABLE,
          key: "order_no",
          title: "customer_name",
          subtitle: ["order_no", "customer_phone"],
        },
      },
    },
    { slug: "verify", title: { en: "Transfers to verify", "zh-Hant": "對帳佇列" }, component: ShopVerifyPage },
    {
      // 0.6.0:退貨管理。頂欄搜尋與 ⌘K 的宣告在 returns-config.ts。
      slug: "returns",
      title: { en: "Returns", "zh-Hant": "退貨管理" },
      component: ShopReturnsPage,
      search: SHOP_RETURNS_SEARCH,
    },
    { slug: "shipping", title: { en: "Shipping", "zh-Hant": "運費" }, component: ShopShippingPage },
    { slug: "promos", title: { en: "Promo codes", "zh-Hant": "優惠碼" }, component: ShopPromosPage },
    // 0.15.0:挑商品組購物車連結。
    { slug: "cart-links", title: { en: "Cart links", "zh-Hant": "購物車連結" }, component: ShopCartLinkPage },
  ],
  apiRoutes: [
    {
      method: "POST",
      path: "checkout",
      public: true, // 訪客就是呼叫者;rate limit 在 handler 內(commerce-kit)
      handler: createCommerceCheckoutHandler({
        table: ORDERS_TABLE,
        resolveProvider,
        promoTable: PROMOS_TABLE,
        resolveShippingConfig: async (ctx) =>
          parseShippingConfig(await ctx.services.settings.get<string>(SHIPPING_KEY, "")),
      }),
    },
    {
      // 2.0:結帳頁是存起來的公開頁,登入狀態與帶入的姓名、Email 由瀏覽器在這裡問(checkout-visitor.ts)。
      method: "GET",
      path: "checkout-visitor",
      public: true,
      handler: checkoutVisitorHandler,
    },
    {
      // 0.15.0:購物車連結(/shop/cart?add=)要的商品名稱與價格。
      method: "GET",
      path: "cart-items",
      public: true, // 商品頁上本來就看得到的資料;rate limit 在 handler 內
      handler: createCartItemsHandler(),
    },
    {
      method: "POST",
      path: "promo-quote",
      public: true, // 結帳頁預覽折扣;rate limit 在 handler 內
      handler: createPromoQuoteHandler({ table: PROMOS_TABLE }),
    },
    {
      method: "POST",
      path: "shipping-config",
      accessAs: "shop/shipping", // 1.50.0:角色與權限跟著運費頁
      handler: createShippingConfigHandler({ settingsKey: SHIPPING_KEY }),
    },
    {
      method: "POST",
      path: "promos/save",
      accessAs: "shop/promos",
      handler: createPromoSaveHandler({ table: PROMOS_TABLE }),
    },
    {
      method: "POST",
      path: "promos/delete",
      accessAs: "shop/promos",
      handler: createPromoDeleteHandler({ table: PROMOS_TABLE }),
    },
    {
      method: "POST",
      path: "transfer-report",
      public: true,
      handler: createTransferReportHandler({
        table: ORDERS_TABLE,
        resolveTransferProvider: (ctx) => resolveProvider(ctx, "transfer"),
      }),
    },
    {
      method: "POST",
      path: "orders/:orderNo/verify",
      accessAs: "shop/verify",
      handler: createTransferVerifyHandler({
        table: ORDERS_TABLE,
        resolveTransferProvider: (ctx) => resolveProvider(ctx, "transfer"),
      }),
    },
    {
      method: "POST",
      path: "orders/:orderNo/status",
      accessAs: "shop",
      handler: createOrderStatusHandler({ table: ORDERS_TABLE, promoTable: PROMOS_TABLE }),
    },
    {
      // 0.15.0:取消後才收到的付款、重複付款:重新成立訂單、標記已退款、已處理。
      method: "POST",
      path: "orders/:orderNo/payment-issue",
      accessAs: "shop",
      handler: createPaymentIssueHandler({ table: ORDERS_TABLE, promoTable: PROMOS_TABLE }),
    },
    // 0.6.0:退貨(returns/…,只給 admin;路由表在 commerce-kit/returns-api.ts)。
    // 角色與權限跟著退貨管理頁。
    ...createReturnsApiRoutes(SHOP_RETURNS).map((route) => ({ ...route, accessAs: "shop/returns" })),
    // 客人在自己的訂單上申請退貨(returns/customer,公開;誰能申請、期限、件數與限速在 commerce-kit/returns-customer.ts)。
    ...createCustomerReturnRoutes(SHOP_RETURNS, { daysKey: CUSTOMER_RETURN_DAYS_KEY }),
  ],
  // 0.6.0:退貨狀態組 shop:returns(站台可用 filter:statusSets 改名)。
  statusSets: [RETURN_STATUS_SET],
  publicRoutes: [
    {
      // /shop/cart
      match: (s) => (s.length === 2 && s[0] === "shop" && s[1] === "cart" ? {} : null),
      component: ShopCartPage,
    },
    {
      // /shop/checkout
      match: (s) =>
        s.length === 2 && s[0] === "shop" && s[1] === "checkout" ? {} : null,
      component: ShopCheckoutPage,
    },
  ],
  // docs/spec-admin-agent.md §2:admin agent 的訂單動作。引擎在 kit(名字、schema、
  // 描述、核可路徑全在 commerce-kit/agent-tools.ts),這裡照舊只給表名與 settings key。
  // 裝了這個 extension,後台的 AI 面板就會多出 shop.orders.* 四個 tool —— core 一行
  // 都不必改,兩個 write 一律走確認卡(kind:"write",spec §1.2)。
  // 1.48.0:最近成交(只有商品名、件數、時間),宣告式插件以
  // {{feed.shop.recentPurchases}} 取用,見 ./public-feeds.ts。
  publicFeeds: { recentPurchases },
  agentSkills: shopSkills,
  agentTools: createCommerceAgentTools({
    extId: "shop",
    table: ORDERS_TABLE,
    transferProviderKey: TRANSFER_PROVIDER_KEY,
    promoTable: PROMOS_TABLE,
  }),
  // 0.15.0:有付款問題等著處理時,側欄的「訂單」旁邊有點。
  // 0.17.0:預設的商品頁在價格底下有數量與「加入購物車」(product-buy.tsx)。
  fills: [
    fill(publicDetailFieldSlot("catalog.product"), { after: ProductBuy }),
    fill(AdminAttention, (sources) => [
      ...sources,
      { href: "/admin/ext/shop", count: () => countPaymentIssues({ db: db() }, ORDERS_TABLE) },
    ]),
  ],
  // 0.15.0:保險 —— 付款成立、訂單卻沒跟著改的(payment:succeeded 那一次失敗,金流又沒有再通知),每半小時對一次。
  jobs: [
    {
      id: "payment-sweep",
      every: 30,
      run: async (services, _payload, now) => {
        await sweepPayments(services, ORDERS_TABLE, now);
      },
    },
  ],
  hooks: {
    // 唯一把訂單翻成 paid 的地方 —— 刷卡回呼與匯款核帳都經 payment-kit 的統一
    // 結算觸發這個 hook(payload 自 1.28.0 起帶 orderNo)。查無此單(如 admin
    // 測試付款)靜默略過。commerce-kit 只需要 db(CommerceDb),@/lib/db 直取
    // —— 不走 @/ext/services,那會經 loader 形成 registry → shop → services →
    // loader → registry 的 module-eval 循環。
    "payment:succeeded": async (payload: unknown) => {
      await markOrderPaid({ db: db() }, ORDERS_TABLE, payload);
    },
    // 已經付過的付款又收到成功通知:上一次沒把訂單改成已付款就補上;另一筆交易 = 付了兩次,記下來。
    "payment:repeated": async (payload: unknown) => {
      await reconcilePayment({ db: db() }, ORDERS_TABLE, payload);
    },
    // 優惠碼的分享連結:每一個公開頁都記網址上的 ?promo=代碼(PromoLinkCapture),結帳頁先帶入並套用。
    // 照約定 append;前一個 handler 交出來的不是陣列時,自己的照樣放上去。
    "filter:publicWidgets": (widgets: unknown) => [...(Array.isArray(widgets) ? widgets : []), PromoLinkWidget],
  },
  // 優惠碼目錄(commerce-kit promo-catalog):別的插件問一個優惠碼現在的樣子(折扣、用量、期限),不必知道這張表。
  provides: [
    {
      capability: PROMOS_CAPABILITY,
      id: "shop",
      create: (services) => createPromoCatalog(services, PROMOS_TABLE, { adminHref: PROMOS_ADMIN_PATH }),
    },
  ],
});
