import type { SettingField } from "@/ext/types";
import { isPlaceholderEmail } from "@/lib/placeholder-email";
import { sitePath } from "@/lib/sign-in-continue";
import { hasSignedInHint } from "@/lib/signed-in-hint";

// 結帳頁的開關(shop 0.2.0)。設定存在 settings 表(`ext.shop.<key>`),由 public-pages.tsx 在
// 伺服器讀出、經 resolveCheckoutOptions 正規化後交給 CheckoutView。這裡沒有任何 React,所以能直接用
// vitest 測。
//
// 「是否交給訂單管理插件」**沒有**開關:commerce-kit 的結帳 handler 只看 `commerce:orders` provider
// 在不在(接手訂單的插件啟用即交給它)。shop 端若加一個「關閉」開關,頁面會顯示舊表單、伺服器仍交給
// 插件,兩邊對不上 —— 所以只由插件啟用狀態決定,詳見 README「訂單管理插件」。
// 0.9.0:額外的結帳欄位由插件以 commerce-kit 的結帳欄位(commerce:checkout-fields)宣告,不在這裡。

export const REQUIRE_CONTACT_KEY = "ext.shop.requireContact";
export const CHECKOUT_NOTICE_KEY = "ext.shop.checkoutNotice";

/** 結帳頁開關;index.ts 把這批展開進 `settings`,測試對著同一份驗證預設值。 */
export const SHOP_CHECKOUT_SETTINGS: SettingField[] = [
  {
    key: "requireContact",
    label: { en: "Require phone and delivery address", "zh-Hant": "電話與收件地址必填" },
    description: { en: "When an order management plugin takes over checkout, its own rules apply.", "zh-Hant": "由訂單管理插件接手結帳時，照該插件的要求。" },
    type: "boolean",
    default: false,
  },
  {
    key: "checkoutNotice",
    label: { en: "Note on the checkout page", "zh-Hant": "結帳頁說明" },
    description: { en: "Shown at the top of the checkout page, for example shipping times, pre-orders or how to pick up.", "zh-Hant": "顯示在結帳頁最上方，例如出貨時間、預購或自取方式。" },
    type: "textarea",
    default: "",
  },
];

export interface CheckoutOptions {
  /** 有訂單管理插件接手結帳(`commerce:orders`)。 */
  managedOrders: boolean;
  /** 受管模式下是否已登入;非受管一律 false(訪客結帳不需要登入)。 */
  signedIn: boolean;
  /**
   * 0.7.0:受管模式下,訂單管理插件(storefront().signIn 是 optional)開放沒登入的人結帳。true 時
   * 不擋登入,頂端改成「已經是會員？登入」。非受管一律 false。
   */
  guestCheckout: boolean;
  /** 0.9.0:客人看自己訂單的站內頁面(訂單管理插件的 storefront().ordersHref);null = 沒有,不放連結。 */
  ordersHref: string | null;
  /** 電話與收件地址是否必填;受管模式照插件說的(沒說 = 必填)。 */
  requireContact: boolean;
  /** 結帳頁最上方的說明,已 trim;空字串 = 不顯示。 */
  notice: string;
}

/**
 * 把「插件啟用狀態 + 三個設定的原始值」正規化成 CheckoutView 用的選項。
 * 設定值來自 D1(JSON),型別不保證 —— 不合法的值一律退回預設,不擋結帳。
 * 冪等:餵回自己的輸出會得到相同結果,所以 CheckoutView 也能對 props 再跑一次。
 */
export function resolveCheckoutOptions(input: {
  managedOrders?: boolean;
  signedIn?: boolean;
  guestCheckout?: unknown;
  requireContact?: unknown;
  ordersHref?: unknown;
  checkoutNotice?: unknown;
}): CheckoutOptions {
  const managedOrders = input.managedOrders === true;
  return {
    managedOrders,
    signedIn: managedOrders && input.signedIn === true,
    guestCheckout: managedOrders && input.guestCheckout === true,
    requireContact: managedOrders ? input.requireContact !== false : input.requireContact === true,
    // 同站路徑才收(sitePath:單一 "/" 開頭,沒有 "//"、反斜線與控制字元;/\evil.com 在瀏覽器是別的網站)。
    ordersHref: managedOrders && typeof input.ordersHref === "string" ? sitePath(input.ordersHref) : null,
    notice:
      typeof input.checkoutNotice === "string" ? input.checkoutNotice.trim() : "",
  };
}

/** 結帳表單一開始帶入的聯絡資料(0.7.0)。 */
export interface CheckoutContact {
  name?: string;
  email?: string;
  /** 0.11.1:站台已經知道的電話與收件地址(例如會員存的),先帶入、照樣能改。 */
  phone?: string;
  address?: string;
  /** 0.14.0:收件地區;不在運費設定的地區裡(例如店家改過地區)就不帶。 */
  region?: string;
}

/**
 * 已登入的人結帳時,Email 與姓名先帶入帳號上的資料,不必再打一次(欄位照樣能改)。
 * 拿不到真實 Email 的第三方登入(placeholder)不帶;姓名只是 Email @ 前面那段(帳號
 * 建立時沒填名字的預設值)也不帶 —— 那不是收件人的名字。
 */
/** 結帳表單上可以先帶入的欄位(都是字串,空的 = 沒填)。 */
export interface ContactFields {
  name: string;
  email: string;
  phone: string;
  address: string;
  region: string;
}

/**
 * 2.0:瀏覽器問到登入會員的資料之後,只填還空著的欄位 —— 客人在回應回來之前已經打了字,就照他打的。
 * 地區只收 regions 裡的(運費設定現在的地區;不在裡面就不帶)。
 */
export function prefillFromVisitor(
  typed: ContactFields,
  contact: CheckoutContact,
  regions: readonly string[],
): ContactFields {
  const region = contact.region && regions.includes(contact.region) ? contact.region : "";
  return {
    name: typed.name || contact.name || "",
    email: typed.email || contact.email || "",
    phone: typed.phone || contact.phone || "",
    address: typed.address || contact.address || "",
    region: typed.region || region,
  };
}

/**
 * 0.14.1:結帳頁只在有用的時候問伺服器這位訪客是誰 —— 購物車有東西,而且瀏覽器有登入提示
 * (signed-in-hint.ts,登入時設、登出時清)。不問的時候頁面照「還沒登入」畫,和問到「沒登入」一樣。
 * 提示只決定要不要問;是不是登入照舊由伺服器回答。
 *
 * 例外:一定要登入才能結帳(受管模式、不開放訪客結帳)時,沒有提示照樣問。改版前登入的會員沒有
 * 提示(提示在第一個驗 session 的 route handler 才補上),不問就會被擋在「請先登入」。問的那一次
 * 也會把提示補上。
 */
export function shouldAskVisitor(input: { itemCount: number; cookie: string; signInRequired?: boolean }): boolean {
  return input.itemCount > 0 && (input.signInRequired === true || hasSignedInHint(input.cookie));
}

export function checkoutContact(user: { email?: string | null; name?: string | null } | null): CheckoutContact {
  if (!user) return {};
  const rawEmail = (user.email ?? "").trim();
  const email = isPlaceholderEmail(rawEmail) ? "" : rawEmail;
  const name = (user.name ?? "").trim();
  const local = email.split("@")[0] ?? "";
  return {
    ...(email ? { email } : {}),
    ...(name && name !== local && name !== email ? { name } : {}),
  };
}
