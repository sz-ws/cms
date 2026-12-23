import { cache } from "react";
import { db } from "./db";
import { settings } from "./schema";
import { getEnv } from "./cf";
import { forgetRequestStamps, getRequestStamps } from "./request-stamps";
import { dropColdSnapshot, takeColdSettings } from "./cold-snapshot";
import { DEFAULT_INSIGHT_CONFIG } from "./dashboard-insights-config";
import { decryptSecretWithKey, encryptSecretWithKey } from "./secret-envelope";

import type { LocalizedString } from "./i18n/localized";
import type { BatchItem } from "drizzle-orm/batch";
import { ADMIN_ACCENT_SWATCHES, DEFAULT_ADMIN_ACCENT } from "./admin-accent";
import { DEFAULT_TIME_ZONE, TIME_ZONE_OPTIONS } from "./datetime";
import { CURRENCY_OPTIONS, DEFAULT_CURRENCY } from "./units";
import { SITE_NOTICE_KEYS, SITE_NOTICE_MAX_LENGTH } from "./site-notice";
import { AI_NOTES_MAX_LENGTH, AI_NOTES_SETTING } from "./ai-notes";
import { AI_SKILLS_SETTING } from "./ai-skills";
import { declareVisitorFacing, wrote } from "./visitor-facing";

// SettingField 型別(03 §1)。Phase 4 的 src/ext/types.ts 會 re-export 同一形狀;
// 為讓 Phase 3 不依賴尚未建立的 ext 模組,型別在此獨立定義(欄位一字不差照 03 §1)。
// spec-extension-i18n.md §1 #9–#11:label/description/option.label 可 localize
// (union;CORE_SETTINGS 的純字串全相容)。SettingsWorkspace 以 useLocale() resolve。
export interface SettingFieldBase {
  key: string;
  label: LocalizedString;
  description?: LocalizedString;
  default: unknown;
  /** Empty/blank values are rejected by the shared server-side validator. */
  required?: boolean;
  secret?: boolean;
  /**
   * 2.0 頁面快取的記號(src/lib/visitor-facing.ts):訪客看得到依賴這個值的輸出,存檔時讓存起來的
   * 公開頁全部重算。宣告過的欄位預設 true;只在後台或伺服器裡用的值(後台風格、金鑰、收件人)標 false。
   * 沒宣告的 key(程式自己記的帳)一律不算。
   */
  visitorFacing?: boolean;
  /**
   * AI 助理可以提案改這個設定(core.settings.update),管理者看過改前改後、核准才寫入。沒標 = 不行。
   * 只標一般的顯示設定:金鑰、付款、登入、權限、來源、AI、自訂程式碼一律不標;secret 欄位標了也不算。
   */
  agentEditable?: boolean;
  /**
   * 顯示分組(settings 頁一組一張卡)。設定頁的卡片完全由此欄位推導:任何
   * group id 都會長出自己的卡,不必另外登記;省略 → 落到
   * DEFAULT_SETTING_GROUP("general")。卡片順序與標題/說明取自
   * src/lib/settings-ui.ts 的 SETTING_GROUPS(未登記的 group 排在最後,
   * 標題由 id 推導)。extension settings 不分組(單卡),此欄位對其無效。
   */
  group?: string;
  /**
   * 1.44.0:另一個欄位是某個值時才顯示(例如選了 Resend 才出現 API 金鑰)。
   * key 是同一區的欄位 key(core 寫完整 key,extension 寫自己的 key)。隱藏只影響
   * 畫面,值照舊保存。
   */
  showWhen?: { key: string; equals: string | boolean };
  /**
   * 1.67.0:另一個欄位是 oneOf 其中一個值時才能填;其他時候欄位照樣顯示,但反灰、不能改
   * (例如 AI 服務選 Workers AI 時的 API 金鑰)。key 的寫法同 showWhen;值照舊保存。
   * 跟 showWhen 的差別:showWhen 是「換了一組欄位」,enabledWhen 是「同一組欄位,這次用不到」。
   */
  enabledWhen?: { key: string; oneOf: readonly (string | boolean)[] };
}

/** select 的一個選項。logo / description 只在 presentation: "tabs" 時畫出來。 */
export interface SettingOption {
  value: string;
  label: LocalizedString;
  /** 1.44.0:選項上的標誌(站內圖片路徑,如 /brand/email/resend.svg)。 */
  logo?: string;
  /** 1.44.0:選到這個選項時,欄位下方顯示的說明。 */
  description?: LocalizedString;
}

/**
 * 1.52.0:數字設定的單位。存的值不變(仍是這個單位的數字),設定頁在欄位旁邊換算成
 * 好讀的說法,例如 1440 分鐘旁邊寫「= 24 小時」。
 */
export type SettingNumberUnit = "minutes";

/**
 * 1.56.0:單行文字的格式(只給 core 設定用;extension manifest 的 settingSchema 不收)。
 *   - "line":一行純文字,不能換行、不能有 HTML 標籤。
 *   - "link":站內路徑(/products)或 https 網址。
 *   - "date":`YYYY-MM-DD`,設定頁畫成日期選擇器。
 * 驗證在 lib/setting-validation.ts,規則本體在 lib/site-notice.ts。
 */
export type SettingTextFormat = "line" | "link" | "date" | "origin";

export type SettingField = SettingFieldBase &
  (
    // 1.56.0:maxLength 以字數(code point)算,伺服器擋、輸入框也限制。
    | { type: "text"; format?: SettingTextFormat; maxLength?: number }
    // 1.60.0:textarea 也可以有字數上限(同 text,只給 core 設定用)。
    | { type: "textarea"; maxLength?: number }
    | { type: "number"; unit?: SettingNumberUnit }
    | { type: "boolean" }
    // 1.44.0:presentation: "tabs" 畫成一排分頁(佔整列),適合二選一、三選一的「用哪個服務」。
    | { type: "select"; options: SettingOption[]; presentation?: "tabs" }
    // 1.40.0:顏色(#rrggbb),設定頁畫成一排色票 + 自訂;swatches 省略時只有自訂。
    | { type: "color"; swatches?: { value: string; label: LocalizedString }[] }
  );

/**
 * 內容的預設語言(migrations/0011)。與 core.locale(管理介面語言)刻意分離 ——
 * 詳見 CORE_SETTINGS 內 core.content.defaultLocale 的註解。
 *
 * 這個常數也是「讀不到設定時」的保底值,故同時被 content-provider 的
 * update()(既有列缺 locale 的極端情形)與 index 路徑使用。
 */
export const DEFAULT_CONTENT_LOCALE = "en";

// 密碼 work factor 與 dummy hash 是 auth.ts 的單一 profile；這個 key 仍登記在
// CORE_SETTINGS，讓設定白名單、匯出遮罩與 runtime cache 都有同一個真相來源。
// 它不可由通用 PUT /api/settings 改寫，只能由校準路由原子地寫入完整 profile。

/** 站台的內容預設語言;未設定 → DEFAULT_CONTENT_LOCALE。 */
export async function getDefaultContentLocale(): Promise<string> {
  const v = await getSetting<string>("core.content.defaultLocale");
  return typeof v === "string" && v.trim().length > 0
    ? v.trim()
    : DEFAULT_CONTENT_LOCALE;
}

// ---- Core settings 定義(05 §3)----
// Key 慣例:CORE_SETTINGS 的 key 寫「完整 key」(含 core. 前綴,直接等於 D1 key)。
// 所以 core section 的 keyPrefix=""。

// 1.43.0:核心設定的標題、說明、選項都附中英兩版。之前大多只有英文,中文後台的設定頁
// 一半中文一半英文。說明只寫管理者需要知道的事(會影響什麼、留空會怎樣),不寫規格章節。
export const CORE_SETTINGS: SettingField[] = [
  {
    key: "core.adminTheme",
    visitorFacing: false,
    group: "general",
    label: { en: "Admin style", "zh-Hant": "後台風格" },
    type: "textarea",
    default: null,
  },
  {
    key: "core.siteTitle",
    agentEditable: true,
    group: "general",
    label: { en: "Site title", "zh-Hant": "網站名稱" },
    type: "text",
    default: "My Site",
  },
  {
    key: "core.siteUrl",
    group: "general",
    label: { en: "Site URL", "zh-Hant": "網站網址" },
    description: {
      en: "The address people use to reach the site, e.g. https://example.com. Payment returns, third-party sign-in and the sitemap build full links from it.",
      "zh-Hant": "客人連到網站的網址，例如 https://example.com。付款完成後的返回、第三方登入與 sitemap 都用它組出完整連結。",
    },
    type: "text",
    format: "origin",
    default: "",
  },
  {
    // 1.82.0:第二個打開同一份網站的網址。誰讀它、怎麼判斷客人在哪個網址,見 src/lib/site-origins.ts。
    key: "core.shareUrl",
    group: "general",
    label: { en: "Share address", "zh-Hant": "分享用網址" },
    description: {
      en: "Another address that opens the site, such as a short domain. Shared links start with it, and visitors who come in through it stay on it through sign-in and payment. Search engines still go by the site URL, and third-party sign-in such as Google or LINE must allow this address too. Leave empty to use the site URL only.",
      "zh-Hant": "能連到網站的另一個網址（例如好記的短網址）。分享連結會以它開頭，客人點進來後，登入與付款也都會回到這裡。搜尋引擎仍以網站網址為主，Google、LINE 等第三方登入也要允許此網址。沒填就只用網站網址。",
    },
    type: "text",
    format: "origin",
    default: "",
  },
  {
    key: "core.siteDescription",
    agentEditable: true,
    group: "general",
    label: { en: "Site description", "zh-Hant": "網站介紹" },
    description: {
      en: "Shown on the home page, in search results and in the RSS feed.",
      "zh-Hant": "顯示在首頁、搜尋結果與 RSS 訂閱裡。",
    },
    type: "textarea",
    default: "",
  },
  {
    key: "core.locale",
    agentEditable: true,
    group: "general",
    label: { en: "Admin language", "zh-Hant": "後台語言" },
    type: "select",
    options: [
      { value: "en", label: "English" },
      { value: "zh-Hant", label: "繁體中文" },
    ],
    default: "en",
  },
  {
    // migrations/0011:**內容**的預設語言,與上面的 core.locale(管理介面語言)
    // 刻意分開。合併成一個會造成:管理員把自己的後台切成英文,匿名訪客看到的
    // 內容也跟著變。新內容未指定 locale 時套用此值;既有內容不受影響
    //(locale 建立後不可變更)。
    key: "core.content.defaultLocale",
    group: "general",
    label: { en: "Default content language", "zh-Hant": "內容預設語言" },
    description: {
      en: "New content is written in this language unless you pick another. Set separately from the admin language.",
      "zh-Hant": "新增內容時預設用這個語言。跟後台語言分開設定。",
    },
    type: "select",
    options: [
      { value: "en", label: "English" },
      { value: "zh-Hant", label: "繁體中文" },
    ],
    default: DEFAULT_CONTENT_LOCALE,
  },
  {
    // 1.41.0:日期與時間顯示用的時區(lib/datetime.ts)。Workers 本身是 UTC,
    // 沒有這個設定時 server 畫出來的時間在台灣會差 8 小時。儲存一律是 UTC 的 epoch ms,
    // 改這裡只改顯示與「某一天」的換算,不動資料。
    key: "core.timeZone",
    agentEditable: true,
    group: "general",
    label: { en: "Time zone", "zh-Hant": "時區" },
    description: {
      en: "Dates and times across the site and admin, CSV exports, and date filters use this time zone.",
      "zh-Hant": "前台、後台、CSV 匯出與日期篩選的時間都以這個時區顯示。",
    },
    type: "select",
    options: TIME_ZONE_OPTIONS,
    default: DEFAULT_TIME_ZONE,
  },
  {
    // 1.62.0:站台的幣別(lib/units.ts)。儀表板上沒有指定幣別的金額用它寫;只是寫法,不換算金額。
    // 1.63.0:商店的金額(commerce-kit formatMoney、CurrencyProvider)也照它寫。
    key: "core.currency",
    group: "general",
    label: { en: "Currency", "zh-Hant": "幣別" },
    description: {
      en: "Amounts in the shop, on the dashboard and in reports are shown in this currency. Changing it only changes how they are shown; it doesn't convert them.",
      "zh-Hant": "商店、儀表板與報表上的金額以這個幣別顯示。改了只換顯示方式，不會換算金額。",
    },
    type: "select",
    options: CURRENCY_OPTIONS,
    default: DEFAULT_CURRENCY,
  },
  {
    key: "core.brandLogo",
    group: "general",
    label: { en: "Brand logo URL", "zh-Hant": "品牌標誌網址" },
    description: {
      en: "Shown top-left in the admin sidebar. Upload an image to the Media Library and paste its URL here. Leave empty for the default mark.",
      "zh-Hant": "顯示在後台側欄左上角。先把圖片上傳到媒體庫，再把圖片網址貼在這裡；留空就用預設圖示。",
    },
    type: "text",
    default: "",
  },
  {
    // 1.68.0:瀏覽器分頁上的網站圖示。讀的地方與規則見 src/lib/site-icon.ts。
    key: "core.siteIcon",
    group: "general",
    label: { en: "Site icon URL", "zh-Hant": "網站圖示網址" },
    description: {
      en: "The small picture on the browser tab. Upload a square image (PNG, at least 180 × 180) to the Media Library and paste its URL here. Leave empty for the default icon.",
      "zh-Hant": "瀏覽器分頁上的小圖。先把正方形圖片（PNG，至少 180 × 180）上傳到媒體庫，再把圖片網址貼在這裡；留空就用預設圖示。",
    },
    type: "text",
    default: "",
  },
  {
    // 1.40.0:後台主色。選中的項目、連結、勾選、焦點框都用它;淡色與深色由 CSS 的
    // color-mix() 從這一色推(globals.css 的 --admin-accent)。只收 #rrggbb。
    // AdminTheme 的 SSR/sync 讀這個值;保留原 key 供舊站與 API 相容。
    key: "core.adminAccent",
    agentEditable: true,
    visitorFacing: false,
    group: "general",
    label: { en: "Admin accent colour", "zh-Hant": "後台主色" },
    description: {
      en: "Used for the selected item, links, checkmarks and focus rings across the admin.",
      "zh-Hant": "後台選中的項目、連結、勾選與焦點框都用這個顏色。",
    },
    type: "color",
    default: DEFAULT_ADMIN_ACCENT,
    swatches: ADMIN_ACCENT_SWATCHES,
  },
  {
    // 1.56.0:網站公告 —— 前台每一頁最上方的一行字(lib/site-notice*.ts)。core 的
    // (public)/layout.tsx 預設畫出來;站台自己的外框用 getSiteNotice() 自己畫。
    key: SITE_NOTICE_KEYS.enabled,
    agentEditable: true,
    group: "notice",
    label: { en: "Show announcement", "zh-Hant": "顯示公告" },
    type: "boolean",
    default: false,
  },
  {
    key: SITE_NOTICE_KEYS.text,
    agentEditable: true,
    group: "notice",
    showWhen: { key: SITE_NOTICE_KEYS.enabled, equals: true },
    label: { en: "Announcement", "zh-Hant": "公告內容" },
    description: {
      en: `Up to ${SITE_NOTICE_MAX_LENGTH} characters of plain text on one line.`,
      "zh-Hant": `一行純文字，最多 ${SITE_NOTICE_MAX_LENGTH} 字。`,
    },
    type: "text",
    format: "line",
    maxLength: SITE_NOTICE_MAX_LENGTH,
    default: "",
  },
  {
    key: SITE_NOTICE_KEYS.href,
    agentEditable: true,
    group: "notice",
    showWhen: { key: SITE_NOTICE_KEYS.enabled, equals: true },
    label: { en: "Link", "zh-Hant": "連結" },
    description: {
      en: "Optional. A page on this site such as /products, or a full address starting with https://.",
      "zh-Hant": "選填。站內頁面（例如 /products），或 https:// 開頭的完整網址。",
    },
    type: "text",
    format: "link",
    default: "",
  },
  {
    key: SITE_NOTICE_KEYS.startsOn,
    agentEditable: true,
    group: "notice",
    showWhen: { key: SITE_NOTICE_KEYS.enabled, equals: true },
    label: { en: "Show from", "zh-Hant": "開始日期" },
    description: {
      en: "Optional. Leave empty to show it now.",
      "zh-Hant": "選填。留空就馬上顯示。",
    },
    type: "text",
    format: "date",
    default: "",
  },
  {
    key: SITE_NOTICE_KEYS.endsOn,
    agentEditable: true,
    group: "notice",
    showWhen: { key: SITE_NOTICE_KEYS.enabled, equals: true },
    label: { en: "Show until", "zh-Hant": "結束日期" },
    description: {
      en: "Optional. It comes down when this day ends. Leave empty to keep it up.",
      "zh-Hant": "選填。這一天過完就收起來；留空就一直顯示。",
    },
    type: "text",
    format: "date",
    default: "",
  },
  {
    key: "core.seo.robots",
    agentEditable: true,
    group: "seo",
    label: { en: "Allow search engines", "zh-Hant": "允許搜尋引擎收錄" },
    description: {
      en: "When off, /robots.txt asks every crawler to stay out of the whole site. When on, search engines may also list images and files your pages link to. Changes take up to 5 minutes.",
      "zh-Hant": "關閉後，/robots.txt 會要求所有搜尋引擎不要收錄整個網站。開啟時，頁面上的圖片與連結的檔案也可能被收錄。改動最多 5 分鐘後生效。",
    },
    type: "boolean",
    default: true,
  },
  {
    key: "core.seo.sitemap",
    agentEditable: true,
    group: "seo",
    label: { en: "Publish sitemap.xml", "zh-Hant": "提供 sitemap.xml" },
    description: {
      en: "Lists your published pages at /sitemap.xml so search engines find them. Changes take up to 5 minutes.",
      "zh-Hant": "在 /sitemap.xml 列出已發布的頁面，方便搜尋引擎找到。改動最多 5 分鐘後生效。",
    },
    type: "boolean",
    default: true,
  },
  {
    key: "core.seo.rss",
    agentEditable: true,
    group: "seo",
    label: { en: "Publish RSS feed", "zh-Hant": "提供 RSS 訂閱" },
    description: {
      en: "Lists the 50 most recently updated published entries at /feed.xml. Changes take up to 5 minutes.",
      "zh-Hant": "在 /feed.xml 列出最近更新的 50 篇已發布內容。改動最多 5 分鐘後生效。",
    },
    type: "boolean",
    default: true,
  },
  {
    // 1.44.0:寄信服務。值是 provider registry 的 id(ext/providers.ts):"core" = 內建的
    // Resend,"cloudflare" = Cloudflare Email Service(send_email 綁定)。registry 本來就
    // 讀 core.provider.<capability> 決定用誰,這裡只是把它放上設定頁。
    key: "core.provider.email:send",
    group: "email",
    label: { en: "Email service", "zh-Hant": "寄信服務" },
    type: "select",
    presentation: "tabs",
    options: [
      {
        value: "core",
        label: "Resend",
        logo: "/brand/email/resend.svg",
        description: {
          en: "Sends through your Resend account. Paste its API key below.",
          "zh-Hant": "用你的 Resend 帳號寄信，在下方貼上 API 金鑰。",
        },
      },
      {
        value: "cloudflare",
        label: "Cloudflare",
        logo: "/brand/email/cloudflare.svg",
        description: {
          en: "Sends through Cloudflare Email Service. Add a send_email binding named EMAIL in wrangler.jsonc and verify the sending domain in the Cloudflare dashboard. No API key needed.",
          "zh-Hant": "用 Cloudflare Email Service 寄信，不需要 API 金鑰。wrangler.jsonc 要加上名為 EMAIL 的 send_email 綁定，並在 Cloudflare 後台驗證寄件網域。",
        },
      },
    ],
    default: "core",
  },
  {
    key: "core.emailFrom",
    group: "email",
    label: { en: "From address", "zh-Hant": "寄件地址" },
    description: {
      en: 'Every email the site sends comes from this address, e.g. "Acme <noreply@yourdomain.com>". Verify the domain with your email provider first.',
      "zh-Hant": "網站寄出的信都用這個寄件人，例如 Acme <noreply@yourdomain.com>。網域要先在寄信服務驗證過。",
    },
    type: "text",
    default: "",
  },
  {
    key: "core.resendApiKey",
    group: "email",
    showWhen: { key: "core.provider.email:send", equals: "core" },
    label: { en: "Resend API key", "zh-Hant": "Resend API 金鑰" },
    description: {
      en: "Needed to send email. Create one at resend.com. Stored encrypted.",
      "zh-Hant": "寄信需要這把金鑰，可到 resend.com 建立。儲存時會加密。",
    },
    type: "text",
    secret: true,
    default: "",
  },
  {
    key: "core.notifyEmail",
    visitorFacing: false,
    group: "email",
    label: { en: "Notification email", "zh-Hant": "通知信收件人" },
    description: {
      en: "Gets an email whenever someone submits a form that has notifications turned on. Leave empty to send none.",
      "zh-Hant": "有人送出開啟通知的表單時，通知信寄到這個信箱。留空就不寄。",
    },
    type: "text",
    default: "",
  },
  {
    key: "core.ai.mode",
    visitorFacing: false,
    group: "ai",
    label: { en: "AI provider", "zh-Hant": "AI 服務" },
    description: {
      en: "Turns on AI features. Workers AI also needs the AI binding in wrangler.jsonc.",
      "zh-Hant": "開啟 AI 功能。選 Workers AI 時，wrangler.jsonc 也要加上 AI binding。",
    },
    type: "select",
    options: [
      { value: "off", label: { en: "Off", "zh-Hant": "關閉" } },
      { value: "openai", label: { en: "OpenAI-compatible", "zh-Hant": "OpenAI 相容" } },
      { value: "anthropic", label: { en: "Anthropic-compatible", "zh-Hant": "Anthropic 相容" } },
      { value: "workers-ai", label: "Workers AI" },
    ],
    default: "off",
  },
  {
    key: "core.ai.baseUrl",
    visitorFacing: false,
    group: "ai",
    enabledWhen: { key: "core.ai.mode", oneOf: ["openai", "anthropic"] },
    label: { en: "API base URL", "zh-Hant": "API 網址" },
    description: {
      en: "Leave empty to use the provider's own address. Not used with Workers AI.",
      "zh-Hant": "留空就用該服務的預設網址。Workers AI 不用填。",
    },
    type: "text",
    default: "",
  },
  {
    key: "core.ai.apiKey",
    visitorFacing: false,
    group: "ai",
    enabledWhen: { key: "core.ai.mode", oneOf: ["openai", "anthropic"] },
    label: { en: "API key", "zh-Hant": "API 金鑰" },
    description: {
      en: "Needed for OpenAI and Anthropic, not for Workers AI. Stored encrypted.",
      "zh-Hant": "OpenAI 與 Anthropic 需要，Workers AI 不用。儲存時會加密。",
    },
    type: "text",
    secret: true,
    default: "",
  },
  {
    key: "core.ai.model",
    visitorFacing: false,
    group: "ai",
    enabledWhen: { key: "core.ai.mode", oneOf: ["openai", "anthropic", "workers-ai"] },
    label: { en: "Model", "zh-Hant": "模型" },
    description: {
      en: "For example gpt-4o-mini, claude-haiku-4-5-20251001, or @cf/meta/llama-3.1-8b-instruct.",
      "zh-Hant": "例如 gpt-4o-mini、claude-haiku-4-5-20251001 或 @cf/meta/llama-3.1-8b-instruct。",
    },
    type: "text",
    default: "",
  },
  {
    // 1.60.0:給 AI 的說明。接在內建說明後面,後台助理與 AI 連線都讀(src/ext/agent-guide.ts)。
    // 排在 AI 卡的最後一格,緊鄰下面的「AI 連線」卡。
    key: AI_NOTES_SETTING,
    visitorFacing: false,
    group: "ai",
    label: { en: "Notes for AI", "zh-Hant": "給 AI 的說明" },
    description: {
      en: "Your AI assistant and connected AI apps follow these, for example tone, naming, or which categories to use.",
      "zh-Hant": "後台的 AI 小幫手和連線的 AI App 都會照著做，例如語氣、命名方式、該用哪些分類。",
    },
    type: "textarea",
    maxLength: AI_NOTES_MAX_LENGTH,
    default: "",
  },
  {
    // 站長自己寫的技能(lib/ai-skills.ts)。值是 OwnerSkill[],只由設定頁的「AI 技能」卡寫入,不進
    // 通用設定表單(settings/page.tsx 排除);setting-validation 用同一份 zod schema 擋壞值。
    key: AI_SKILLS_SETTING,
    visitorFacing: false,
    group: "ai",
    label: { en: "AI skills", "zh-Hant": "AI 技能" },
    type: "textarea",
    default: [],
  },
  {
    // 1.59.0:AI 連線(外部 AI App 經 /api/mcp 操作後台,src/lib/mcp/)。預設關:關著時
    // MCP、探索文件、登記、換權杖與同意畫面全部回「沒有開放」,已連線的 App 暫停。
    // 不進通用設定表單 —— 設定頁的「AI 連線」卡有自己的開關(settings/page.tsx 排除)。
    key: "core.mcp.enabled",
    visitorFacing: false,
    group: "ai",
    label: { en: "Let AI apps connect", "zh-Hant": "開放 AI 連線" },
    type: "boolean",
    default: false,
  },
  {
    // spec-login-providers.md §5:第三方登入(Google/LINE/OIDC)找不到已連結的身分時
    // 怎麼辦。email 相同也絕不自動連結(防帳號接管)。
    key: "core.auth.oauthRegistration",
    visitorFacing: false,
    group: "advanced",
    label: { en: "New third-party sign-ins", "zh-Hant": "第三方登入的新使用者" },
    description: {
      en: "When someone signs in with Google, LINE or another provider that isn't linked to an account yet. Existing users sign in with their password first, then link the provider on their account page. A matching email never links accounts on its own.",
      "zh-Hant": "有人用 Google、LINE 等第三方登入、但還沒連結任何帳號時怎麼處理。已有帳號的人要先用密碼登入，再到帳號頁連結。email 相同也不會自動連結。",
    },
    type: "select",
    options: [
      {
        value: "guest",
        label: { en: "Create a guest account", "zh-Hant": "自動建立訪客帳號" },
      },
      {
        value: "off",
        label: { en: "Turn them away", "zh-Hant": "不讓他登入" },
      },
    ],
    default: "guest",
  },
  {
    // 1.56.0:忘記密碼(src/lib/password-reset.ts)。關掉時後台人員(管理員、工作人員、
    // 自訂角色)申請重設只會收到「請聯絡網站管理員」,不會收到驗證碼;會員不受影響。
    key: "core.auth.staffPasswordReset",
    visitorFacing: false,
    group: "advanced",
    label: { en: "Staff can reset their password by email", "zh-Hant": "後台人員可用 Email 重設密碼" },
    description: {
      en: "Admins and staff who forget their password get a code by email and set a new one. When off, an admin sets it for them on the Users page. Members can always reset their own.",
      "zh-Hant": "管理員與工作人員忘記密碼時，收 Email 驗證碼就能自己設定新密碼。關閉後，要由管理員在「成員」頁幫他們設定。會員一律可以自己重設。",
    },
    type: "boolean",
    default: true,
  },
  {
    key: "core.apiSecret",
    visitorFacing: false,
    group: "advanced",
    label: { en: "API secret", "zh-Hant": "API 密鑰" },
    type: "text",
    secret: true,
    default: "",
    // v1 唯一的 core secret:驗證加密管線用(Phase 3 secret 驗收測此欄位)。
  },
  {
    key: "core.demoCallbackSecret",
    visitorFacing: false,
    group: "advanced",
    label: { en: "Demo callback signing secret", "zh-Hant": "示範回呼的簽章密鑰" },
    description: {
      en: "Only used by the demo echo callback at /api/callback/demo-callback/echo.",
      "zh-Hant": "只有示範用的 echo 回呼（/api/callback/demo-callback/echo）會用到。",
    },
    // core-v2 §2.5 DEMO ONLY:demo `echo` callback provider 的 HMAC-SHA256 簽章密鑰。
    // 真的付款/擷取 provider 上線後跟 demo provider 一起拿掉。
    type: "text",
    secret: true, // 加密儲存;verifyCallback 讀取明文比對簽章。
    default: "",
  },
  {
    key: "core.registrySources",
    visitorFacing: false,
    label: "Registry Sources",
    description:
      "JSON array of https base URLs used as extension registry sources (core-v2 §3.4). Fetches are restricted to exactly these values (SSRF guard).",
    type: "textarea",
    // SettingField 目前無專用陣列 type;沿用 textarea + JSON 字串(值本身仍是 JSON.stringify 的陣列,
    // 與其他 setting 相同儲存慣例),讀取端 JSON.parse 後即為 string[]。
    default: ["https://raw.githubusercontent.com/sz-ws/registry/main"],
  },
  {
    key: "core.registryTokens",
    visitorFacing: false,
    label: "Registry Access Tokens",
    description:
      "Encrypted map of registry source URL → access token. Written only via the registry sources manager (tokens are split out of core.registrySources so they never persist in plaintext); never rendered in the generic settings form.",
    type: "text",
    secret: true, // 明文為 JSON.stringify 的 Record<url, token>;走 AES-GCM 管線。
    default: "",
  },
  {
    key: "core.dashboard.insights",
    visitorFacing: false,
    group: "advanced",
    label: "Dashboard Insights Widgets",
    description:
      "JSON array controlling which dashboard Insights widgets are shown, their preset, and order. Written only via the dashboard edit mode; never rendered in the generic settings form.",
    type: "textarea",
    default: DEFAULT_INSIGHT_CONFIG,
  },
  {
    key: "core.content.extraFields",
    group: "advanced",
    label: { en: "Additional fields", "zh-Hant": "額外欄位" },
    description: {
      en: "Extra fields editors fill in on each entry, per content type.",
      "zh-Hant": "每種內容額外要填的欄位。",
    },
    // 值是 { "<extId>.<typeName>": ExtraFieldDef[] },只由設定頁的額外欄位管理元件寫入,
    // 不進通用設定表單(settings/page.tsx 排除)。形狀與驗證在 lib/extra-fields.ts;
    // PUT /api/settings 經 setting-validation 用同一份 zod schema 擋壞值(同 core.adminTheme)。
    type: "textarea",
    default: {},
  },
];

/** extension settings 的完整 key:ext.<extId>.<key>(03 §7 / 05 §3)。 */
// 2.0 頁面快取:core 的設定欄位跟插件的一樣,用欄位上的 visitorFacing 宣告(src/lib/visitor-facing.ts)。
declareVisitorFacing(
  "core",
  "setting",
  CORE_SETTINGS.map((f) => [f.key, f.visitorFacing ?? true] as const),
);

export const extSetting = (extId: string, key: string): string =>
  `ext.${extId}.${key}`;

// ---- Secret 加密(02 §1:AES-GCM,金鑰 = Worker secret SECRETS_KEY)----

const SECRET_MASK = "•••";

// 信封本體(IV ‖ 密文 → base64)住在 ./secret-envelope —— 那是純函式模組,金鑰材料
// 當參數收。這裡只負責「金鑰從哪來」:request 生命週期內經 getEnv() 讀 SECRETS_KEY。
//
// 為什麼要拆:custom-worker.ts 的 `scheduled` handler 也要解 ext.cron.secret,但它拿到的
// 是 Cloudflare 直接傳入的 `env`,沒有 request context(getCloudflareContext() 會 throw),
// 且不能把 Next module graph 拖進 worker 入口。兩邊共用同一份信封實作 → 格式不會漂移。
// 本檔的對外函式簽章完全不變,呼叫端無感。

/** 取 Worker secret SECRETS_KEY(base64 32-byte AES-256 金鑰);缺 → fail-loud。 */
function secretsKey(): string {
  const env = getEnv() as unknown as { SECRETS_KEY?: string };
  const raw = env.SECRETS_KEY;
  if (!raw) throw new Error("SECRETS_KEY not configured");
  return raw;
}

async function encryptSecret(plaintext: string): Promise<string> {
  return encryptSecretWithKey(secretsKey(), plaintext);
}

async function decryptSecret(stored: string): Promise<string> {
  return decryptSecretWithKey(secretsKey(), stored);
}

// ---- 全表讀取(React per-request cache + stamp-based module memo)----
// settings 表小,一次 SELECT * 快取整包(05 §3)。value 一律 JSON.stringify 存 / JSON.parse 讀。
//
// 兩層快取:
//   1. React cache() —— 同一 request 內去重(一個請求裡多處 getSetting 只讀一次)。
//   2. module 級 memo,以 stamp 驗新鮮度(手法同 loader.ts 的 getExtRuntime)——
//      每個 request 對 settings 表算一次指紋(與 extension runtime 的指紋同一趟查詢,
//      見 ./request-stamps.ts),指紋不變就重用已 parse
//      的整包 Map,省下列傳輸 + Map 重建 + secret 判定的 JSON.parse;省的是常見的「沒改
//      過 settings」路徑(getLocale、public 首頁、幾乎每個頁面都讀 settings)。
//
// 為何不用純 TTL(seo-cache 模式):Next 把 Server Component 與 Route Handler 放在
// 不同的 module 實例圖(RSC 的 react-server 層 vs route handler 層),同 isolate 的
// 「寫入即失效」無法跨 graph 傳播(實測:PUT /api/settings 後 public 首頁仍讀到舊
// siteTitle)。純 TTL 會讓非 SEO 的 settings(siteTitle/locale/email…,無「5 分鐘生效」
// 文案承諾)出現未告知的 staleness。stamp 每 request 對 DB 現況重新指紋,任一寫入
// (bump updated_at 或改 row 數)都必然改變指紋,所有 graph/isolate 於「下一個 request」
// 立即看到新值——保住既有「即時生效」語意(非 TTL 收斂)。
//
// 為何不用 next/cache 的 unstable_cache:prod 的 D1 tag cache 每次讀都要打 revalidations
// 表(hasBeenRevalidated → SELECT ... WHERE tag IN (...)),對「單表一次讀」沒省到,還多
// 一次 R2 incremental cache get。
//
// 失敗一律降級:stamp query 失敗 → 直接走全表讀(不寫 memo,無法驗新鮮度);任何一步
// throw 都往上拋(維持原 readAll 的行為),絕不因快取 plumbing 弄壞讀取路徑。

// 指紋:COUNT + MAX(updated_at)。所有寫入路徑(setSettings / setExtensionSettingsRaw、
// manager enable/uninstall、install route)都 upsert updated_at=now 或改 row 數,故任一
// mutation 必然改變此值(同 runtime-stamp.ts 的精神)。查詢本身在 ./request-stamps.ts。
let settingsMemo: { stamp: string; value: Map<string, string> } | null = null;

async function loadAllSettings(): Promise<Map<string, string>> {
  const rows = await db().select().from(settings);
  return new Map(rows.map((r): [string, string] => [r.key, r.value]));
}

const readAll = cache(async (): Promise<Map<string, string>> => {
  // stamp 失敗 → null,強制走全表讀且不寫 memo(無法在下個 request 驗證新鮮度)。
  const stamped = (await getRequestStamps()).settings;
  if (!stamped.ok) {
    console.error("[settings] stamp query failed; reading full table", stamped.error);
  }
  const stamp = stamped.ok ? stamped.stamp : null;
  if (stamp !== null && settingsMemo !== null && settingsMemo.stamp === stamp) {
    return settingsMemo.value; // 命中:重用已 parse 的整包 Map。
  }
  // memo 是空的(冷的 isolate):先看冷啟動的合併讀取(./cold-snapshot.ts)—— 與 extension
  // runtime 的列同一趟 D1,戳對得上這個請求才會拿到。
  const cold = stamp !== null && settingsMemo === null ? await takeColdSettings(stamp) : null;
  const value = cold ?? (await loadAllSettings());
  if (stamp !== null) settingsMemo = { stamp, value };
  return value;
});

/**
 * 主動清 module 級 settings memo(belt-and-braces:同 graph 的寫入後立即清,讓下個
 * request 連 stamp 都不必比就重讀)。跨 graph / 跨 isolate 的正確性已由每 request 的
 * stamp 重算涵蓋 —— 與 loader.ts 的 invalidateExtRuntimeMemo 對稱。測試亦以此重置。
 * 這個請求先前算好的戳也一起作廢(./request-stamps.ts)。
 */
export function invalidateSettingsCache(): void {
  settingsMemo = null;
  dropColdSnapshot();
  forgetRequestStamps();
}

/**
 * 讀單一 setting(明文;server 端內核用途)。
 * secret key 存的是密文,此處解密後回傳明文——僅供 server 端邏輯,絕不進 API 回應。
 */
export async function getSetting<T = unknown>(
  key: string,
  fallback?: T,
): Promise<T> {
  const all = await readAll();
  const raw = all.get(key);
  if (raw === undefined) return fallback as T;
  const stored = JSON.parse(raw) as unknown;
  const secretKeys = await secretKeySetAsync();
  if (secretKeys.has(key) && typeof stored === "string" && stored.length > 0) {
    return (await decryptSecret(stored)) as T;
  }
  return stored as T;
}

/**
 * 1.49.0:讀單一**非 secret** setting,不經過 secretKeySetAsync。getSetting 要判斷
 * secret 會呼叫 getExtRuntime,loader 自己在建 runtime 時就不能用它(會等自己)。
 * secret 欄位絕不可用這個讀 —— 拿到的是密文。
 */
export async function getPlainSetting<T = unknown>(
  key: string,
  fallback?: T,
): Promise<T> {
  const raw = (await readAll()).get(key);
  return raw === undefined ? (fallback as T) : (JSON.parse(raw) as T);
}

/**
 * upsert 多筆 + doAction("settings:saved", keys)(05 §3)。
 * secret key(由 field 定義判定)寫入前 AES-GCM 加密;空字串視為「不變更」由呼叫端過濾。
 */
export async function setSettings(
  entries: Record<string, unknown>,
): Promise<void> {
  const now = Date.now();
  const keys = Object.keys(entries);
  const secretKeys = await secretKeySetAsync();
  const prepared = await prepareExtensionSettingValues(entries, secretKeys);
  const batch = keys.map((key) =>
    db()
      .insert(settings)
      .values({ key, value: prepared[key], updatedAt: now })
      .onConflictDoUpdate({
        target: settings.key,
        set: { value: prepared[key], updatedAt: now },
      }),
  );
  if (batch.length > 0) {
    const [first, ...rest] = batch;
    await db().batch([first, ...rest] as [
      BatchItem<"sqlite">,
      ...BatchItem<"sqlite">[],
    ]);
  }
  // 同 graph 立即失效(admin 存檔後下一個 request 讀到新值);跨 graph/isolate 靠
  // 每 request 的 stamp 重算(見 readAll 註解)。
  invalidateSettingsCache();
  // hook 分派:settings:saved(03 §1)。enabled extension 的 handler 收得到。
  try {
    const { getExtRuntime } = await import("@/ext/loader");
    const rt = await getExtRuntime();
    await rt.hooks.doAction("settings:saved", keys);
  } catch (e) {
    console.error("[settings] post-commit hook dispatch failed", e);
  }
  // 2.0:寫到帶著 visitorFacing 的設定,存起來的公開頁全部重算(src/lib/visitor-facing.ts)。
  // 背景記帳寫的是沒宣告的 key 或標了 false 的欄位(授權回報、示範回呼、後台風格),不會讓頁面按排程失效。
  // 插件的宣告由 loader 登記;上面的 secretKeySetAsync 已經建好這個請求的 runtime。
  wrote("setting", keys);
}

/**
 * install-time 專用寫入:extension 尚未進 enabled runtime(ext:enabled 這次 request
 * 才要 fire),所以 secretKeySetAsync()(讀 rt.enabled)看不到它 —— setSettings 的
 * 自動加密判定在這個時間點必定漏判。此函式改由呼叫端(install route)直接依
 * manifest.settings[].secret 算好 secretKeys 傳入,對命中的 key 沿用同一支
 * module-private encryptSecret 加密;其餘 upsert 邏輯與 setSettings 相同
 * (onConflictDoUpdate,無 settings:saved hook —— install 已用 ext:enabled 通知)。
 */
export async function setExtensionSettingsRaw(
  entries: Record<string, unknown>,
  secretKeys: Set<string>,
): Promise<void> {
  const now = Date.now();
  const prepared = await prepareExtensionSettingValues(entries, secretKeys);
  for (const [key, json] of Object.entries(prepared)) {
    await db()
      .insert(settings)
      .values({ key, value: json, updatedAt: now })
      .onConflictDoUpdate({
        target: settings.key,
        set: { value: json, updatedAt: now },
      });
  }
  // 同 setSettings:直接寫表後失效 isolate 快取(install route 於此後仍會再失效一次,無害)。
  // 公開頁的重算由 install route 做(同 setSettings 的理由)。
  invalidateSettingsCache();
}

/**
 * Prepare extension setting values before an atomic install batch. Encryption
 * and serialization can fail, so callers run this before any DB mutation.
 */
export async function prepareExtensionSettingValues(
  entries: Record<string, unknown>,
  secretKeys: ReadonlySet<string>,
): Promise<Record<string, string>> {
  const prepared: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(entries)) {
    let value = rawValue;
    if (secretKeys.has(key) && typeof value === "string") {
      value = await encryptSecret(value);
    }
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
    } catch {
      throw new Error(`setting "${key}" is not JSON serializable`);
    }
    if (json === undefined) {
      throw new Error(`setting "${key}" is not JSON serializable`);
    }
    prepared[key] = json;
  }
  return prepared;
}

// ---- Secret 判定與遮罩(讀寫兩端都經由 field 定義,D1 資料不帶旗標;05 §4)----

/**
 * 允許的 setting keys(白名單):CORE_SETTINGS + 每個 enabled extension 的 settings。
 * 05 §4:allowed = new Set([...CORE_SETTINGS.map(key), ...rt.enabled.flatMap(extSetting)])。
 */
export async function allowedSettingKeys(): Promise<Set<string>> {
  const { getExtRuntime } = await import("@/ext/loader");
  const rt = await getExtRuntime();
  return new Set([
    ...CORE_SETTINGS.map((f) => f.key),
    ...rt.enabled.flatMap((e) =>
      (e.settings ?? []).map((f) => extSetting(e.id, f.key)),
    ),
  ]);
}

/**
 * Setting definitions keyed exactly as they are persisted/submitted. This is
 * the value-validation counterpart to `allowedSettingKeys()`; callers should
 * use both the key allowlist and each field's declared contract.
 */
export async function allowedSettingFields(): Promise<Map<string, SettingField>> {
  const { getExtRuntime } = await import("@/ext/loader");
  const rt = await getExtRuntime();
  const fields = new Map<string, SettingField>(CORE_SETTINGS.map((f) => [f.key, f]));
  for (const ext of rt.enabled) {
    for (const field of ext.settings ?? []) {
      fields.set(extSetting(ext.id, field.key), field);
    }
  }
  return fields;
}

/**
 * secret key 集合:CORE_SETTINGS.secret + 每個 enabled extension 宣告 secret 的 settings。
 * 讀取端遮罩、寫入端加密都靠此 field 定義(D1 資料本身不帶 secret 旗標;05 §4)。
 */
export async function secretKeySetAsync(): Promise<Set<string>> {
  const { getExtRuntime } = await import("@/ext/loader");
  const rt = await getExtRuntime();
  const keys = CORE_SETTINGS.filter((f) => f.secret).map((f) => f.key);
  for (const e of rt.enabled)
    for (const f of e.settings ?? [])
      if (f.secret) keys.push(extSetting(e.id, f.key));
  return new Set(keys);
}

/** 同步版:只含 CORE secret keys(在無 request runtime 的極少數場合可用)。 */
function coreSecretKeySet(): Set<string> {
  return new Set(CORE_SETTINGS.filter((f) => f.secret).map((f) => f.key));
}

export function isSecretKey(key: string): boolean {
  return coreSecretKeySet().has(key);
}

export const SECRET_PLACEHOLDER = SECRET_MASK;

// ---- Registry source tokens(core.registryTokens;A2 token 加密管線)----

/**
 * 讀 registry token map(url → token,明文)。僅供 server 端(registry-client
 * fetch 前查 token、settings 頁算 hasToken 旗標)——絕不進 API 回應 / client props。
 */
export async function getRegistryTokenMap(): Promise<Record<string, string>> {
  const raw = await getSetting<string>("core.registryTokens", "");
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [url, token] of Object.entries(parsed)) {
      if (typeof token === "string" && token.length > 0) out[url] = token;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * core.registrySources 寫入前處理:把 source 陣列裡的 `token` 欄位拆出來,
 * 併入 core.registryTokens(secret,AES-GCM 加密儲存),registrySources 本體
 * 永不落地 token 明文。語意:
 *   - item.token 非空字串 → 設為該 url 的新 token
 *   - item.token 缺 / 空 → 沿用既有 token(前端遮罩後不回傳,空值 = 不變更)
 *   - source 從清單移除 → 其 token 一併移除
 * 回傳兩個 entries,直接交給 setSettings(registryTokens 由 secret 管線加密)。
 */
export async function splitRegistrySourceTokens(
  incoming: unknown,
): Promise<Record<string, unknown>> {
  const existing = await getRegistryTokenMap();
  const stored = await getSetting<unknown>("core.registrySources", []);
  const tokens: Record<string, string> = {};
  const sources: unknown[] = [];
  if (Array.isArray(incoming)) {
    for (const item of incoming) {
      if (typeof item === "string") {
        sources.push(item);
        if (existing[item]) tokens[item] = existing[item];
        continue;
      }
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { url?: unknown }).url === "string"
      ) {
        // hasToken 是 UI 顯示旗標,不落地(讀取端由 token map 重新計算)。
        const { token, hasToken, ...rest } = item as {
          url: string;
          token?: unknown;
          hasToken?: unknown;
        };
        void hasToken;
        if (typeof token === "string" && token.length > 0) {
          tokens[rest.url] = token;
        } else if (existing[rest.url]) {
          tokens[rest.url] = existing[rest.url];
        }
        sources.push(stampNoticesSince(rest, stored, new Date().toISOString()));
      }
    }
  }
  return {
    "core.registrySources": sources,
    "core.registryTokens": JSON.stringify(tokens),
  };
}

/**
 * 1.56.0:上新通知的 noticesSince 由伺服器決定,不收瀏覽器送來的值 ——
 *   - notices 打開、而且存著的同一個來源本來就開著 → 沿用原本的時間
 *   - 這次才打開 → now(早於它發布的通知不補跳)
 *   - 關掉 → 兩個欄位都拿掉(之後再打開算新的一次)
 */
export function stampNoticesSince<T extends { url: string; notices?: unknown; noticesSince?: unknown }>(
  source: T,
  stored: unknown,
  now: string,
): Omit<T, "notices" | "noticesSince"> & { notices?: true; noticesSince?: string } {
  const { notices, noticesSince, ...rest } = source;
  void noticesSince;
  if (notices !== true) return rest;
  const before = Array.isArray(stored)
    ? (stored as unknown[]).find(
        (item): item is { url: string; notices?: unknown; noticesSince?: unknown } =>
          !!item && typeof item === "object" && (item as { url?: unknown }).url === source.url,
      )
    : undefined;
  const kept =
    before?.notices === true && typeof before.noticesSince === "string" && !Number.isNaN(Date.parse(before.noticesSince))
      ? before.noticesSince
      : now;
  return { ...rest, notices: true, noticesSince: kept };
}

/** Shape guard for core.registrySources before token extraction mutates it. */
export function isValidRegistrySources(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((item) => {
    const validUrl = (raw: unknown): raw is string => {
      if (typeof raw !== "string") return false;
      try {
        const url = new URL(raw);
        return (
          url.protocol === "https:" &&
          url.hostname.length > 0 &&
          url.username === "" &&
          url.password === "" &&
          url.hash === ""
        );
      } catch {
        return false;
      }
    };
    if (typeof item === "string") return validUrl(item);
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const source = item as Record<string, unknown>;
    if (!validUrl(source.url)) return false;
    return (
      (source.token === undefined || typeof source.token === "string") &&
      (source.hasToken === undefined || typeof source.hasToken === "boolean") &&
      (source.allowScripts === undefined || typeof source.allowScripts === "boolean") &&
      (source.notices === undefined || typeof source.notices === "boolean") &&
      (source.noticesSince === undefined || typeof source.noticesSince === "string")
    );
  });
}

/**
 * 讀取面:把一份 key→明文值 map 轉為「可外洩」形式(存過值的 secret key 一律 "•••")。
 * 供 settings 頁 initial props 與 GET settings 回應使用(05 §4)。
 * 沒存過的 secret(空字串、null)給 "" —— 設定頁看到 "•••" 會寫「已設定」,空的寫成
 * 已設定會讓人以為金鑰填好了(啟用插件時預設值就是一列空字串)。
 */
export async function maskSecrets(
  values: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const masked: Record<string, unknown> = {};
  const secretKeys = await secretKeySetAsync();
  for (const [k, v] of Object.entries(values)) {
    if (!secretKeys.has(k)) masked[k] = v;
    else masked[k] = v === "" || v === null || v === undefined ? "" : SECRET_MASK;
  }
  return masked;
}
