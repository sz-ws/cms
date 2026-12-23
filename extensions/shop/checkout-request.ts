import type { ManualInstructionLine } from "@/ext/capabilities";
import { say, type Say } from "@/lib/i18n/localized";
import type { CartItem } from "./cart-store";

// 結帳頁送出的內容與伺服器錯誤的說法(0.9.0 從 CheckoutView 拆出來;沒有 React,測試直接呼叫)。
//
// 不管結帳由商店自己處理還是交給訂單管理插件,body 都是同一種:requestId(重送不重複建單)、
// 商品、聯絡資料、配送、優惠碼、付款方式,以及插件宣告的結帳欄位(fields,commerce-kit checkout-fields)。
// 回覆是 { ok: true, orderNo, session, expiresAt? }:expiresAt(0.11.0)是付款期限,只有訂單管理插件會帶。

export const CHECKOUT_URL = "/api/ext/shop/checkout";

// 下面幾支的 t 沒給是中文(別的插件直接呼叫的照舊)。
const errorHints = (t: Say): Record<string, string> => ({
  invalid_input: t("Something is missing or in the wrong format. Please check and submit again.", "資料不完整或格式不對，請檢查後再送出。"),
  unknown_product: t("An item in your cart is no longer sold. Please remove it from the cart and try again.", "購物車內有商品已下架，請回購物車移除後重試。"),
  unpriced_product: t("An item in your cart cannot be bought right now. Please remove it from the cart and try again.", "購物車內有商品目前無法結帳，請回購物車移除後重試。"),
  invalid_total: t("The total is below 1 or over the limit, so you cannot check out. Please change the items or the promo code.", "合計不到 1 元或超過上限，沒辦法結帳，請調整商品或優惠碼。"),
  invalid_shipping: t("The shipping methods have just changed. Please reload this page and choose again.", "配送方式剛剛有變動，請重新整理這一頁再選一次。"),
  invalid_region: t("Please choose a delivery region. Shipping depends on it.", "請選擇收件地區，運費會照地區計算。"),
  promo_invalid: t("The promo code cannot be used. Please remove it and try again.", "優惠碼無法使用，請移除後重試。"),
  method_not_enabled: t("This payment method is not available right now.", "此付款方式目前未開放。"),
  not_available: t("The payment service is unavailable for the moment. Please try again later.", "付款服務暫時無法使用，請稍後再試。"),
  not_configured: t("This payment method is not fully set up. Please contact the shop.", "付款方式尚未設定完成，請聯絡店家。"),
  rate_limited: t("Too many attempts. Please try again later.", "嘗試次數過多，請稍後再試。"),
  unauthorized: t("Please sign in before checking out.", "請先登入會員再結帳。"),
  checkout_paused: t("Checkout is paused. Please try again later.", "目前暫停結帳，請稍後再試。"),
  order_already_paid: t("The order for this cart is already paid, so you do not need to pay again. To buy it once more, submit again.", "這份購物車的訂單已經付款，不用再付一次。要再買一份，請再按一次送出。"),
});

const promoReasons = (t: Say): Record<string, string> => ({
  not_found: t("This promo code does not exist.", "查無此優惠碼。"),
  disabled: t("This promo code is turned off.", "此優惠碼已停用。"),
  not_started: t("This promo code has not started yet.", "此優惠碼尚未開始。"),
  expired: t("This promo code has expired.", "此優惠碼已過期。"),
  exhausted: t("This promo code has been used up.", "此優惠碼已被用完。"),
  below_min_subtotal: t("Your order is below the minimum for this promo code.", "未達此優惠碼的低消門檻。"),
});

/** 中文的說法。 */
export const PROMO_REASON = promoReasons(say("zh-Hant"));

/** 伺服器的錯誤代碼 → 一句話;不認得的(例如接手訂單的插件回的一句話)接在「結帳失敗：」後面。 */
export function explainCheckoutError(code: string, t: Say = say("zh-Hant")): string {
  return errorHints(t)[code] ?? t(`Checkout failed: ${code}`, `結帳失敗：${code}`);
}

/** 商品下架或不能賣時,說得出是哪一個(伺服器回 productId);不知道是哪一個就用一般的說法。 */
export function explainProductError(
  code: string,
  productId: unknown,
  items: readonly CartItem[],
  t: Say = say("zh-Hant"),
): string {
  const name = items.find((item) => item.productId === productId)?.name;
  if (!name) return explainCheckoutError(code, t);
  return code === "unknown_product"
    ? t(`“${name}” is no longer sold. Please remove it from the cart and try again.`, `「${name}」已下架，請回購物車移除後重試。`)
    : t(`“${name}” cannot be bought right now. Please remove it from the cart and try again.`, `「${name}」目前無法結帳，請回購物車移除後重試。`);
}

export interface CheckoutAmounts {
  subtotal: number;
  discount: number;
  shipping: number;
  total: number;
}

/**
 * 409 total_changed:客人看到的合計和伺服器算的不一樣(商品改價、運費或折扣改了),沒有成立訂單。回新的單價與
 * 金額;形狀不對是 null。
 */
export function changedTotal(
  reply: { error?: unknown; amounts?: unknown; lines?: unknown },
): { amounts: CheckoutAmounts; lines: Pick<CartItem, "productId" | "name" | "unitPrice">[] } | null {
  if (reply.error !== "total_changed") return null;
  const amounts = reply.amounts as Partial<CheckoutAmounts> | undefined;
  const numbers = [amounts?.subtotal, amounts?.discount, amounts?.shipping, amounts?.total];
  if (!numbers.every(Number.isSafeInteger) || !Array.isArray(reply.lines)) return null;
  return { amounts: amounts as CheckoutAmounts, lines: reply.lines as Pick<CartItem, "productId" | "name" | "unitPrice">[] };
}

export interface ManualOrder {
  orderNo: string;
  instructions: ManualInstructionLine[];
  note?: string;
  /** 下單時填的 Email(回報匯款的憑證、給 afterOrder)。 */
  email: string;
  /** 0.11.0:付款期限(epoch ms,結帳回覆的 expiresAt);沒有 = 不知道(商店自己的訂單、較舊的訂單管理插件)。 */
  expiresAt?: number | null;
  /** 已經回報過匯款(重新載入這一頁時,不再請客人回報一次)。 */
  reported?: boolean;
}

/** cart-store.ts 的 placedOrder() 記下的那筆;不像樣就是 null。 */
export function parsePlacedOrder(value: unknown): ManualOrder | null {
  if (value === null || typeof value !== "object") return null;
  const { orderNo, instructions, note, email, expiresAt, reported } = value as Partial<ManualOrder>;
  const lines = Array.isArray(instructions) && instructions.every((line) => typeof line?.label === "string" && typeof line.value === "string");
  if (typeof orderNo !== "string" || !orderNo || typeof email !== "string" || !lines) return null;
  return {
    orderNo,
    instructions,
    email,
    ...(typeof note === "string" ? { note } : {}),
    expiresAt: paymentDeadline(expiresAt),
    reported: reported === true,
  };
}

/** 這個錯誤要客人先登入(說法旁邊放「登入」連結)。 */
export function needsSignIn(code: string): boolean {
  return code === "unauthorized";
}

/**
 * 結帳回覆的付款期限(0.11.0,`expiresAt`,epoch ms)。有期限的一方才帶(訂單管理插件);沒帶、
 * 或不是合理的時間,當作不知道 —— 結局頁照舊不寫期限。
 */
export function paymentDeadline(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** 優惠碼試算失敗的說法。 */
export function explainPromoError(error: string, reason?: string, t: Say = say("zh-Hant")): string {
  return (reason && promoReasons(t)[reason]) ?? errorHints(t)[error] ?? t("The promo code cannot be used.", "優惠碼無法使用。");
}

/** 優惠碼試算(POST promo-quote)的回覆裡,這裡用得到的部分。 */
export type PromoQuoteReply = { ok: true } | { ok: false; error: string; reason?: string };

/** 這幾種原因是這個碼以後也不能用了。 */
const PROMO_GONE: ReadonlySet<string> = new Set(["not_found", "disabled", "expired", "exhausted"]);

/**
 * 連結帶來的優惠碼(commerce-kit promo-link)在結帳頁試算之後怎麼辦:
 *   applied = 套用了;forget = 這個碼以後也不能用(不存在、停用、過期、用完),忘掉它,下次不再帶入;
 *   keep    = 這次不能用但之後可能可以(還沒開始、沒到低消),或試算沒做成(太頻繁),留著。
 */
export function linkedPromoOutcome(reply: PromoQuoteReply): "applied" | "forget" | "keep" {
  if (reply.ok) return "applied";
  return reply.error === "promo_invalid" && PROMO_GONE.has(reply.reason ?? "") ? "forget" : "keep";
}

/**
 * 連結帶來的優惠碼試算回來之後,表單上優惠碼那一欄要不要照它改(輸入框、套用的優惠碼、欄位下面那一句):
 *   show  = 帶入這個碼:能用就套用,不能用把原因寫在欄位下面。
 *   leave = 三樣都不動。touched:客人在等的這段時間已經自己用過那一欄(打了字、按了套用、拿掉一個碼),以他的為準,
 *           晚到的試算不蓋掉。試算沒有做成(太頻繁、格式錯誤:不是這個碼的答案)也不動、不說話,和連不上一樣。
 * 記下的碼要不要忘掉是另一件事(linkedPromoOutcome),不看客人有沒有用過那一欄。
 */
export function linkedPromoDisplay(reply: PromoQuoteReply, touched: boolean): "show" | "leave" {
  if (touched) return "leave";
  return reply.ok || reply.error === "promo_invalid" ? "show" : "leave";
}

export interface CheckoutDraft {
  items: readonly CartItem[];
  name: string;
  email: string;
  phone: string;
  address: string;
  region: string;
  /** 選到的配送方式;沒有選項時是 ""(店家還沒設運費時,接手訂單的插件回一句話,不是格式錯誤)。 */
  shippingMethodId: string;
  promoCode?: string;
  method: "card" | "transfer";
  /** 結帳欄位的值(`<providerId>.<key>` → 值)。 */
  fields: Readonly<Record<string, string>>;
}

/** 要送出的 body。空白的選填欄位不送。 */
export function checkoutBody(draft: CheckoutDraft, requestId: string): Record<string, unknown> {
  const trimmed = (value: string) => value.trim();
  const fields = Object.fromEntries(
    Object.entries(draft.fields)
      .map(([name, value]) => [name, trimmed(value)] as const)
      .filter(([, value]) => value !== ""),
  );
  return {
    requestId,
    items: draft.items.map((item) => ({ productId: item.productId, qty: item.qty })),
    name: trimmed(draft.name),
    email: trimmed(draft.email),
    ...(trimmed(draft.phone) ? { phone: trimmed(draft.phone) } : {}),
    ...(trimmed(draft.address) ? { address: trimmed(draft.address) } : {}),
    ...(draft.region ? { region: draft.region } : {}),
    shippingMethodId: draft.shippingMethodId,
    ...(draft.promoCode ? { promoCode: draft.promoCode } : {}),
    method: draft.method,
    ...(Object.keys(fields).length > 0 ? { fields } : {}),
  };
}

/**
 * 同一份內容重送沿用同一個 requestId(伺服器認得是同一筆,不重複建單);內容改了換一個新的。
 * previous 是上一次送出的指紋與編號。
 */
export function requestFor(
  previous: { fingerprint: string; id: string } | null,
  draft: CheckoutDraft,
  newId: () => string,
): { fingerprint: string; id: string } {
  const fingerprint = JSON.stringify(checkoutBody(draft, ""));
  return previous?.fingerprint === fingerprint ? previous : { fingerprint, id: newId() };
}

/**
 * 伺服器沒有接受這次送出時,要不要換一個新的 requestId 再送一次(= 當成新的一筆訂單)。
 *
 * 商店自己的結帳說得出原因:request_used(編號被不同的內容用過)、order_closed(那筆訂單取消或退款了)才換。
 * 太頻繁、付款方式暫時不能用這類一時的錯誤留著原本的編號:那筆訂單可能已經成立,換了就變兩筆。已經付過
 * (order_already_paid)也不換,先告訴客人;他再按一次才是新的一筆。
 *
 * 訂單管理插件接手時照舊:重送上次去付款的那一筆(replay)被拒絕,不管原因都當成新的一筆。
 */
export function sendAsNew(error: string, { managed, replay }: { managed: boolean; replay: boolean }): boolean {
  return managed ? replay : error === "request_used" || error === "order_closed";
}
