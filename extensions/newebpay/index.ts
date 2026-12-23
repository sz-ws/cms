import { defineExtension } from "@/ext/types";
import {
  createPaymentProvider,
  createCheckoutHandler,
  isTestOrderNo,
  PaymentReturn,
} from "@/ext/payment-kit";
import { fill } from "@/ext/slots";
import { createNewebPayAdapter, ORDERS_TABLE } from "./adapter";
import { NewebPayAdminPage } from "./admin-page";
import { newebpaySkills } from "./skills";

// 藍新金流(NewebPay)extension —— capability "payment" 的第一個 provider,
// 也是 payment-kit 模式的參考實作:金流專屬邏輯只有 adapter.ts + crypto.ts,
// 引擎(訂單/回呼結算/結果頁/checkout handler)全部來自 @/ext/payment-kit。
// 接新金流照抄這個資料夾的形狀:換 adapter、換表名、換設定欄位即可。
//
// coreApi "^2.1.0":0.4.0 起回答 PaymentProvider.checkReady(2.1.0)—— 商店金鑰沒設定好時,先成立訂單、
// 後建付款的一方在寫入訂單之前得知。PaymentProvider 介面與 CallbackReceiver 的 Response 回傳是 1.14.0。
//
// 兩個 provides 共用同一個 kit provider,只差 mode:
//   payment/newebpay        → NotifyURL(server-to-server,回 {ok:true})
//   payment/newebpay-return → ReturnURL(使用者瀏覽器,回 HTML 結果頁)
// 藍新對兩個 URL POST 的 payload 格式相同,驗簽邏輯共用。

export const newebpay = defineExtension({
  id: "newebpay",
  name: { en: "NewebPay", "zh-Hant": "藍新金流" },
  // 0.2.0:同一張訂單再去付款時換一個送藍新的商店訂單編號(adapter.ts 檔頭),只開信用卡;
  // 後台頁與設定欄位照藍新商店後台的叫法(商店代號、HashKey、HashIV),不寫實作細節。
  // 0.2.1:藍新回呼的 TradeInfo 是 32 bytes 一塊補齊的,WebCrypto 只認 16 bytes 一塊,補了 17–32 個 byte 的那一半
  // 回呼解不開、付款沒記到訂單上(2026-10-21 正式站第一筆就是這樣)。crypto.ts 的 decryptTradeInfo 自己去填充。
  // 0.2.2:藍新說成功之外,還要有付款時間、金額跟訂單一樣才算付清(藍新官方 WooCommerce 外掛也這樣查;adapter.ts 的
  // paidInFull)。對不上時錢可能已經扣了,所以不算失敗:交給 kit 當作結果無法確認(「付款結果確認中」、通知回 500)。
  // 0.3.0(core 1.79.0):後台「測試付款」付完(或在藍新按返回商店)回到這個插件的後台頁,上面寫這次的結果
  // (PaymentReturn 只認領測試訂單,isTestOrderNo;商店訂單照舊由訂單管理插件認領)。
  // 0.4.0(core 2.1.0):商店金鑰沒填或格式不對時,訂單成立之前回答 not_configured(adapter.ts 的 checkReady),
  // 訂單管理插件不先成立訂單、不預留庫存。
  // 0.5.0:兩個給 AI 助理的技能(skills.ts:刷卡有問題、改成正式收款)。
  // 0.5.1:後台頁與設定有英文,照網站語言;中文沒有改。
  version: "0.5.1",
  coreApi: "^2.1.0",
  description:
    { en: "Card payments: once a customer pays on NewebPay, the order is marked as paid automatically.", "zh-Hant": "線上刷卡收款：客人在藍新付款成功後，訂單會自動改成已付款。" },
  icon: "credit-card",
  menu: { section: "commerce", parent: "shop" },
  settings: [
    {
      key: "merchantId",
      label: { en: "Merchant ID", "zh-Hant": "商店代號" },
      description: { en: "The merchant ID in the NewebPay dashboard (starts with MS).", "zh-Hant": "藍新商店後台的商店代號（MS 開頭）。" },
      type: "text",
      default: "",
    },
    {
      key: "hashKey",
      label: "HashKey",
      description: { en: "Copy the HashKey (32 characters) from the API keys page (API 串接金鑰) in the NewebPay dashboard.", "zh-Hant": "到藍新商店後台的「API 串接金鑰」複製 HashKey（32 碼）。" },
      type: "text",
      secret: true, // → ext.newebpay.hashKey,自動走 AES-GCM 加密管線。
      default: "",
    },
    {
      key: "hashIv",
      label: "HashIV",
      description: { en: "On the same API keys page (16 characters).", "zh-Hant": "同樣在「API 串接金鑰」裡（16 碼）。" },
      type: "text",
      secret: true,
      default: "",
    },
    {
      key: "env",
      label: { en: "Environment", "zh-Hant": "環境" },
      description: { en: "Choose Live to take real payments. Test never charges and needs the merchant ID and keys from NewebPay’s test platform.", "zh-Hant": "正式收款選正式機。測試機不會真的扣款，要搭配藍新測試平台的商店代號與金鑰。" },
      type: "select",
      options: [
        { value: "test", label: { en: "Test", "zh-Hant": "測試機" } },
        { value: "prod", label: { en: "Live", "zh-Hant": "正式機" } },
      ],
      default: "test",
    },
  ],
  agentSkills: newebpaySkills,
  migrations: [
    {
      id: "0001_orders",
      sql: `
        CREATE TABLE IF NOT EXISTS ext_newebpay_orders (
          order_no TEXT PRIMARY KEY,
          amount INTEGER NOT NULL,
          description TEXT NOT NULL,
          email TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          trade_no TEXT,
          payment_type TEXT,
          pay_time TEXT,
          raw_result TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ext_newebpay_orders_created
          ON ext_newebpay_orders (created_at)
      `,
    },
  ],
  uninstall: [
    {
      id: "0001_drop_orders",
      sql: `
        DROP INDEX IF EXISTS idx_ext_newebpay_orders_created;
        DROP TABLE IF EXISTS ext_newebpay_orders
      `,
    },
  ],
  fills: [
    fill(PaymentReturn, (pages) => [
      ...pages,
      { path: (orderNo, outcome) => (isTestOrderNo(orderNo) ? `/admin/ext/newebpay?${new URLSearchParams({ order: orderNo, payment: outcome })}` : null) },
    ]),
  ],
  adminPages: [
    {
      slug: "",
      title: { en: "NewebPay", "zh-Hant": "藍新金流" },
      component: NewebPayAdminPage,
    },
  ],
  apiRoutes: [
    {
      method: "POST",
      path: "checkout",
      handler: createCheckoutHandler("newebpay"),
    },
  ],
  provides: [
    {
      capability: "payment",
      id: "newebpay",
      create: (services) =>
        createPaymentProvider({
          services,
          adapter: createNewebPayAdapter(services),
          providerId: "newebpay",
          table: ORDERS_TABLE,
          mode: "notify",
        }),
    },
    {
      capability: "payment",
      id: "newebpay-return",
      create: (services) =>
        createPaymentProvider({
          services,
          adapter: createNewebPayAdapter(services),
          providerId: "newebpay",
          table: ORDERS_TABLE,
          mode: "return",
        }),
    },
  ],
});
