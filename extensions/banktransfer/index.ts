import { defineExtension } from "@/ext/types";
import { createManualPaymentProvider, normalizeReportSpec } from "@/ext/payment-kit";
import type { ManualInstructionsResult, TransferReportSpec } from "@/ext/payment-kit";
import type { CheckoutRequest, PaymentReadiness } from "@/ext/capabilities";
import type { CoreServices } from "@/ext/services";
import { formatMoney } from "@/ext/commerce-kit/money";
import { say } from "@/lib/i18n/localized";
import { getSiteLocale } from "@/lib/i18n/server";
import { getSiteCurrency } from "@/lib/units-server";
import { BankTransferAdminPage } from "./admin-page";
import { banktransferSkills } from "./skills";

// 銀行轉帳(匯款)extension —— payment capability 的第一個 **manual** provider
// (CORE_API 1.28.0 的 kind:"manual")。沒有 gateway、沒有回呼:createCheckout
// 回收款帳號等付款指示,結算入口是 admin 人工核帳(settleManual),走與刷卡
// 回呼同一段冪等結算 + payment:succeeded —— 消費端(shop)完全不需分辨。
//
// 對帳動線住在 shop extension 的「對帳佇列」(客人回報的匯款資料在那裡);本 extension
// 的 admin 頁只有設定狀態與付款列一覽。

const ORDERS_TABLE = "ext_banktransfer_orders";

/**
 * 0.2.0:客人回報匯款要填什麼(core 1.63.0 的 reportSpec)。三個設定,預設就是以前寫死的帳號末五碼、
 * 5 位數字;壞值由 normalizeReportSpec 換回預設。
 */
async function readReportSpec(services: CoreServices): Promise<TransferReportSpec> {
  const [ask, label, digits] = await Promise.all([
    services.settings.get<unknown>("ext.banktransfer.reportWith", "reference"),
    services.settings.get<unknown>("ext.banktransfer.referenceLabel", ""),
    services.settings.get<unknown>("ext.banktransfer.referenceDigits", 5),
  ]);
  return normalizeReportSpec({ ask, reference: { label, digits } });
}

interface Account {
  bankName: string;
  bankCode: string;
  accountNumber: string;
  accountName: string;
}

/** 收款帳戶(去掉頭尾空白)。銀行名稱、帳號、戶名缺一個 → null;銀行代碼可留空。 */
async function readAccount(services: CoreServices): Promise<Account | null> {
  // ScopedSettings 收**完整** key(ext.<extId>.<key>)—— 只給區域名會 throw。
  const [bankName, bankCode, accountNumber, accountName] = (await Promise.all([
    services.settings.get<string>("ext.banktransfer.bankName", ""),
    services.settings.get<string>("ext.banktransfer.bankCode", ""),
    services.settings.get<string>("ext.banktransfer.accountNumber", ""),
    services.settings.get<string>("ext.banktransfer.accountName", ""),
  ])).map((value) => String(value ?? "").trim());
  if (!bankName || !accountNumber || !accountName) return null;
  return { bankName, bankCode, accountNumber, accountName };
}

/**
 * 0.3.0(core 2.1.0 的 checkReady):收款帳戶填好沒有。先成立訂單、後取付款指示的一方(訂單管理插件)
 * 在寫入訂單之前問,沒填好不成立訂單。和付款指示讀同一份帳戶。
 */
async function checkReady(services: CoreServices): Promise<PaymentReadiness> {
  return (await readAccount(services)) ? { ok: true } : { ok: false, error: "not_configured" };
}

async function buildInstructions(
  services: CoreServices,
  req: CheckoutRequest,
): Promise<ManualInstructionsResult> {
  const [account, currency, locale] = await Promise.all([readAccount(services), getSiteCurrency(), getSiteLocale()]);
  if (!account) return { ok: false, error: "not_configured" };
  const { bankName, bankCode, accountNumber, accountName } = account;
  const t = say(locale);
  return {
    ok: true,
    instructions: [
      { label: t("Bank", "銀行"), value: bankCode ? t(`${bankName} (${bankCode})`, `${bankName}（${bankCode}）`) : bankName },
      { label: t("Account number", "帳號"), value: accountNumber },
      { label: t("Account name", "戶名"), value: accountName },
      { label: t("Amount", "金額"), value: formatMoney(req.amount, currency) },
      { label: t("Order number", "訂單編號"), value: req.orderNo },
    ],
    // 0.1.2:不寫「末五碼」—— 回報要填什麼照 reportSpec(0.2.0 的設定)。
    note: t(
      "After you transfer, please report it. We process your order once the payment is confirmed.",
      "轉帳完成後請回報匯款，對帳完成就會處理您的訂單。",
    ),
  };
}

export const banktransfer = defineExtension({
  id: "banktransfer",
  name: { en: "Bank transfer", "zh-Hant": "銀行轉帳" },
  // 0.1.3:中文標點用全形(銀行代碼的括號、說明文字);後台頁不再寫實作細節。
  // 0.2.0(core 1.63.0):客人回報匯款要填什麼是這裡的設定(reportSpec):參考碼(名稱、位數)、
  // 匯款人姓名、擇一或兩個都要,預設是以前的帳號末五碼、5 位數字;付款指示的金額照站台幣別寫。部署後就能改
  // (讀設定不看資料庫記的版本);「套用更新」只寫入這三個設定的預設值、記下版本。
  // 0.3.0(core 2.1.0):收款帳戶沒填好時,訂單成立之前回答 not_configured(checkReady)。以前訂單管理插件
  // 先成立訂單、預留庫存,取付款指示時才知道,客人看到「付款方式尚未設定完成」,庫存被那張訂單佔到付款期限。
  // 0.4.0:兩個給 AI 助理的技能(skills.ts:設定銀行轉帳、客人說已經匯款)。
  // 0.4.1:後台頁、設定與給客人的匯款指示有英文,照網站語言;中文沒有改。
  version: "0.4.1",
  // ^2.1.0:checkReady 與 payment-kit 的 ready 選項是 core 2.1.0 新增。
  coreApi: "^2.1.0",
  description:
    { en: "Take bank transfers without a payment gateway: checkout shows your account, and you confirm each payment by hand in the admin.", "zh-Hant": "匯款收款（不經金流）：結帳時出示收款帳號，款項由後台人工對帳後入帳。" },
  icon: "landmark",
  menu: { section: "commerce", parent: "shop" },
  settings: [
    {
      key: "bankName",
      label: { en: "Bank name", "zh-Hant": "銀行名稱" },
      description: { en: "For example “Cathay United Bank”.", "zh-Hant": "如「國泰世華銀行」。" },
      type: "text",
      required: true,
      default: "",
    },
    {
      key: "bankCode",
      label: { en: "Bank code", "zh-Hant": "銀行代碼" },
      description: { en: "Three-digit bank code (such as 013). Optional.", "zh-Hant": "三碼銀行代碼（如 013）。可留空。" },
      type: "text",
      default: "",
    },
    {
      key: "accountNumber",
      label: { en: "Account number", "zh-Hant": "帳號" },
      type: "text",
      required: true,
      default: "",
    },
    {
      key: "accountName",
      label: { en: "Account name", "zh-Hant": "戶名" },
      type: "text",
      required: true,
      default: "",
    },
    {
      key: "reportWith",
      label: { en: "What customers report", "zh-Hant": "回報匯款時要填" },
      type: "select",
      options: [
        { value: "reference", label: { en: "Reference (by default the last 5 digits of the account)", "zh-Hant": "參考碼（預設是帳號末五碼）" } },
        { value: "payerName", label: { en: "Payer name", "zh-Hant": "匯款人姓名" } },
        { value: "either", label: { en: "Reference or payer name, either one", "zh-Hant": "參考碼或匯款人姓名，擇一" } },
        { value: "both", label: { en: "Both reference and payer name", "zh-Hant": "參考碼與匯款人姓名都要填" } },
      ],
      default: "reference",
    },
    {
      key: "referenceLabel",
      label: { en: "Reference label", "zh-Hant": "參考碼名稱" },
      description: { en: "The field name customers see, for example “Last 5 digits”.", "zh-Hant": "客人看到的欄位名稱，例如「帳號末五碼」。" },
      type: "text",
      default: "帳號末五碼",
    },
    {
      key: "referenceDigits",
      label: { en: "Reference length", "zh-Hant": "參考碼位數" },
      description: { en: "0 means any format, up to 40 characters. Empty means 5 digits.", "zh-Hant": "填 0 表示不限格式，最多 40 字；留空是 5 位數字。" },
      type: "number",
      default: 5,
    },
  ],
  agentSkills: banktransferSkills,
  migrations: [
    {
      id: "0001_orders",
      sql: `
        CREATE TABLE IF NOT EXISTS ext_banktransfer_orders (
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
        CREATE INDEX IF NOT EXISTS idx_ext_banktransfer_orders_created
          ON ext_banktransfer_orders (created_at)
      `,
    },
  ],
  uninstall: [
    {
      id: "0001_drop_orders",
      sql: `
        DROP INDEX IF EXISTS idx_ext_banktransfer_orders_created;
        DROP TABLE IF EXISTS ext_banktransfer_orders
      `,
    },
  ],
  adminPages: [
    {
      slug: "",
      title: { en: "Bank transfer", "zh-Hant": "銀行轉帳" },
      component: BankTransferAdminPage,
    },
  ],
  provides: [
    {
      capability: "payment",
      id: "banktransfer",
      create: (services) =>
        createManualPaymentProvider({
          services,
          providerId: "banktransfer",
          table: ORDERS_TABLE,
          instructions: (req) => buildInstructions(services, req),
          reportSpec: () => readReportSpec(services),
          ready: () => checkReady(services),
        }),
    },
  ],
});
