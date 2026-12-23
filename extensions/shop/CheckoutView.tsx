"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import { useSiteCurrency } from "@/components/CurrencyProvider";
import { useSay } from "@/components/SiteLocaleProvider";
import type { Say } from "@/lib/i18n/localized";
import type { CheckoutSession } from "@/ext/capabilities";
import { DEFAULT_TRANSFER_REPORT_SPEC, type TransferReportSpec } from "@/ext/payment-kit/report-spec";
import { formatMoney } from "@/ext/commerce-kit/money";
import type { PublicCheckoutField } from "@/ext/commerce-kit/checkout-fields";
import { forgetCheckoutValue, readCheckoutValue } from "@/ext/commerce-kit/checkout-prefill";
import { forgetPromoLink, rememberedPromoCode } from "@/ext/commerce-kit/promo-link";
import {
  computeShippingOptions,
  regionNeeded,
  shippingRegions,
  type ShippingConfig,
} from "@/ext/commerce-kit/shipping-engine";
import {
  cartSubtotal,
  clearCart,
  forgetLeftCheckout,
  leftCheckout,
  placedOrder,
  rememberLeftCheckout,
  rememberPlacedOrder,
  repriceCart,
  getCartServerSnapshot,
  getCartSnapshot,
  subscribeCart,
} from "./cart-store";
import { prefillFromVisitor, resolveCheckoutOptions, shouldAskVisitor, type CheckoutContact, type ContactFields } from "./checkout-options";
import type { CheckoutVisitor } from "./checkout-visitor";
import {
  CHECKOUT_URL,
  changedTotal,
  checkoutBody,
  explainCheckoutError,
  explainProductError,
  explainPromoError,
  linkedPromoDisplay,
  linkedPromoOutcome,
  needsSignIn,
  parsePlacedOrder,
  paymentDeadline,
  requestFor,
  sendAsNew,
  type CheckoutAmounts,
  type CheckoutDraft,
  type ManualOrder,
} from "./checkout-request";
import { FIELD, LABEL, PRIMARY_BTN } from "./checkout-styles";
import {
  ExtraFields,
  OrderSummary,
  PaymentMethods,
  PromoField,
  ShippingChoices,
  SignInFirst,
  type AppliedPromo,
} from "./CheckoutParts";
import { ManualResult } from "./CheckoutResult";
import { PageHeader } from "./PageHeader";

export { InstructionLines } from "./CheckoutResult";

// 結帳頁(client)。三種 session 結局:
//   form-post → 動態 <form> 送出跳轉 gateway(付款結果由回呼寫回)
//   redirect  → 直接導向
//   manual    → 清空購物車,顯示匯款指示 + 回報表單(CheckoutResult.tsx)
// 忙碌狀態為靜態文字(無 pulsing —— 專案紅線)。
//
// 運費/優惠碼(Phase 3–4):
//   - 配送選項用 shipping-engine 純函式即時試算(免 round-trip;伺服器結帳時
//     用同一個函式重算定案,這裡顯示的只是預覽)。收件地區的選項是運費設定的 regions。
//   - 優惠碼按「套用」打 promo-quote 預覽;真正核銷在結帳送出時(伺服器原子佔用)。
//
// 0.9.0:插件宣告的結帳欄位(fields,commerce-kit checkout-fields)。瀏覽器記下的值
// (checkout-prefill)先帶入;hidden 的不畫、只送記下的值。伺服器回 field_invalid 時忘掉那個值,
// hidden 的一併清掉,請客人再送一次。送出的 body 只有一種(checkout-request.ts)。
//
// 受管訂單(訂單管理插件接手結帳時,public-pages.tsx 照它的 storefront() 給 props):
//   - 伺服器可能要求登入(guest 以上)、電話與地址必填;開放訪客結帳(guestCheckout)時,沒登入也能
//     填表下單,頂端改成「已經是會員？登入」。它給了訂單頁(ordersHref)才放「我的訂單」的連結。
//   - 站台的殼可以給 onSignIn(按「登入」時換回自己的會員流程)與 afterOrder(結局頁下面多放一段,
//     例如請訪客設定密碼)。兩個都是函式,只能從 client 元件傳進來。
//   - 電話地址必填、結帳頁說明由 checkout-options.ts 正規化;這裡對 props 再跑一次
//     resolveCheckoutOptions,自訂殼層少給幾個 prop 也會得到一致的預設。
//
// 0.11.0:
//   - 頁面標題(h1)由這裡畫(PageHeader.tsx),跟著走到哪一步換:填表時「結帳」+「回購物車」,
//     成立訂單之後「訂單已成立」(CheckoutResult.tsx),購物車空了只有「結帳」。殼不要再放一個標題。
//   - 要登入才能結帳、還沒登入:不畫表單,改成「先登入」那一塊(SignInFirst)+ 訂單摘要,免得填完才被擋、
//     登入回來又要重填。訪客也能結帳時照舊是表單 +「已經是會員？登入」。伺服器仍回 unauthorized
//     (例如登入過期)時,錯誤旁邊放「登入」。
//   - 結帳回覆帶付款期限(expiresAt)時,結局頁寫在匯款指示上面;空的結帳頁連回 shopHref。

function submitToGateway(gatewayUrl: string, fields: Record<string, string>): void {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = gatewayUrl;
  for (const [name, value] of Object.entries(fields)) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.appendChild(input);
  }
  document.body.appendChild(form);
  form.submit();
}

/** 沒給 signInHref 時的登入連結:/login 會轉到網站的登入頁,?next= 一起帶過去。 */
const DEFAULT_SIGN_IN_HREF = "/login?next=%2Fshop%2Fcheckout";
const CART_HREF = "/shop/cart";
/** 2.0:問「這位訪客是誰」(checkout-visitor.ts)。 */
const VISITOR_URL = "/api/ext/shop/checkout-visitor";
const networkError = (t: Say) => t("Network error. Please try again.", "網路錯誤，請重試。");
const INLINE_LINK = "ml-1 underline underline-offset-4";

type CheckoutReply =
  | { ok: true; orderNo: string; session: CheckoutSession; expiresAt?: unknown }
  | { ok: false; error: string; field?: string; message?: string; orderNo?: string; productId?: unknown; lines?: unknown; amounts?: unknown };

/** 表單底下的錯誤;signIn = 旁邊放「登入」。 */
type FormError = { text: string; signIn: boolean };

type PromoQuote = ({ ok: true } & AppliedPromo) | { ok: false; error: string; reason?: string };

/** 優惠碼試算(唯讀,不佔用量);真正核銷在結帳送出時。 */
async function quotePromoCode(code: string, subtotal: number): Promise<PromoQuote> {
  const res = await fetch("/api/ext/shop/promo-quote", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, subtotal }),
  });
  return (await res.json()) as PromoQuote;
}

/** 試算的回覆 → 表單上要畫的:套用的優惠碼,或不能用的原因。 */
function quoteResult(data: PromoQuote, t: Say): { promo: AppliedPromo | null; error: string | null } {
  if (!data.ok) return { promo: null, error: explainPromoError(data.error, data.reason, t) };
  return { promo: { code: data.code, label: data.label, discount: data.discount, freeShipping: data.freeShipping }, error: null };
}

/** 瀏覽器記下的結帳欄位值(微任務內讀,避開 effect 直接 setState 的 lint;已經填過的不蓋掉)。 */
function usePrefilledFields(fields: readonly PublicCheckoutField[]) {
  const [values, setValues] = useState<Record<string, string>>({});
  const names = fields.map((field) => field.name).join("\n");
  useEffect(() => {
    if (!names) return;
    Promise.resolve().then(() => {
      const stored = Object.fromEntries(
        names
          .split("\n")
          .map((name) => [name, readCheckoutValue(name)] as const)
          .filter(([, value]) => value !== ""),
      );
      if (Object.keys(stored).length > 0) setValues((prev) => ({ ...stored, ...prev }));
    });
  }, [names]);
  return [values, setValues] as const;
}

export function CheckoutView({
  cardEnabled,
  transferEnabled,
  shippingConfig = null,
  promoEnabled = false,
  managedOrders = false,
  signedIn = false,
  guestCheckout = false,
  ordersHref = null,
  reportSpec = DEFAULT_TRANSFER_REPORT_SPEC,
  fields = [],
  onSignIn,
  signInHref = DEFAULT_SIGN_IN_HREF,
  shopHref = "/",
  afterOrder,
  requireContact,
  notice = "",
  contact = {},
  emailLocked = false,
  onChangeEmail,
  visitor: givenVisitor,
}: {
  cardEnabled: boolean;
  transferEnabled: boolean;
  /** 運費設定(null = 店家未啟用運費,不出現配送選擇)。 */
  shippingConfig?: ShippingConfig | null;
  /** 店家有啟用中的優惠碼才顯示輸入欄。 */
  promoEnabled?: boolean;
  /** 訂單管理插件接手結帳(`commerce:orders`)。 */
  managedOrders?: boolean;
  /** 受管模式下是否已登入;未登入顯示登入提示(伺服器會拒絕未登入的結帳)。 */
  signedIn?: boolean;
  /** 0.7.0:受管模式下開放訪客結帳(不擋登入,見 checkout-options.ts)。 */
  guestCheckout?: boolean;
  /** 0.9.0:客人看自己訂單的站內頁面(訂單管理插件的 storefront());沒有就不放「我的訂單」。 */
  ordersHref?: string | null;
  /** 0.9.0:匯款方式要客人回報什麼(收款的 manual provider 的 reportSpec);沒給 = 帳號末五碼。 */
  reportSpec?: TransferReportSpec;
  /** 0.9.0:插件宣告的結帳欄位(commerce-kit checkout-fields)。 */
  fields?: readonly PublicCheckoutField[];
  /** 0.7.0:按「登入」時要做的事;沒給就連到 signInHref。只能從 client 元件傳。 */
  onSignIn?: () => void;
  /** 「登入」連到哪(帶著回結帳頁的 ?next=);public-pages.tsx 給網站的登入頁,沒給是 /login(也會轉過去)。 */
  signInHref?: string;
  /** 0.11.0:購物車空了,「繼續購物」連去哪(同 CartView);站台的殼給自己的商品頁,沒給回首頁。 */
  shopHref?: string;
  /** 0.7.0:匯款訂單成立後,結局頁下面多放的東西。只能從 client 元件傳。 */
  afterOrder?: (order: { orderNo: string; email: string }) => ReactNode;
  /** 電話與收件地址必填(設定 ext.shop.requireContact);受管模式照插件的 storefront(),沒給 = 必填。 */
  requireContact?: boolean;
  /** 結帳頁最上方的說明(設定 ext.shop.checkoutNotice);空 = 不顯示。 */
  notice?: string;
  /** 0.7.0:表單一開始帶入的姓名與 Email(已登入的人,見 checkoutContact);電話、地址、地區由別的插件補(會員)。 */
  contact?: CheckoutContact;
  /**
   * 0.11.0:Email 已經由頁面確認過(例如先驗證過信箱),照 contact.email 送出、不能在這裡改。
   * onChangeEmail 有給就在旁邊放「改用其他 Email」,由頁面決定怎麼換。只能從 client 元件傳。
   */
  emailLocked?: boolean;
  onChangeEmail?: () => void;
  /**
   * 2.0:包著結帳表單的元件(例如插槽 ShopCheckout 的 wrap)已經問過這位訪客是誰,就把回答傳進來;表單照它畫、
   * 照它帶入,不再自己問(一頁只問伺服器一次)。null = 它還在問,先照還沒登入畫。沒給 = 表單自己問。
   */
  visitor?: CheckoutVisitor | null;
}) {
  // 2.0:結帳頁是存起來的公開頁,伺服器不知道訪客是誰。頁面出現之後問一次(checkout-visitor.ts):
  // 登入了沒、要帶入的姓名、Email、電話、地址與地區。問到之前 visitor 是 null。
  // 0.14.1:購物車空著、或瀏覽器沒有登入提示就不問(shouldAskVisitor),visitor 留在 null = 還沒登入;
  // 一定要登入才能結帳時沒有提示照樣問。
  const [asked, setAsked] = useState<CheckoutVisitor | null>(null);
  const supplied = givenVisitor !== undefined;
  const visitor = supplied ? givenVisitor : asked;
  const options = resolveCheckoutOptions({
    managedOrders,
    signedIn: signedIn || visitor?.signedIn === true,
    guestCheckout,
    requireContact,
    ordersHref,
    checkoutNotice: notice,
  });
  const items = useSyncExternalStore(subscribeCart, getCartSnapshot, getCartServerSnapshot);
  const currency = useSiteCurrency();
  const t = useSay();
  const money = (amount: number) => formatMoney(amount, currency);
  // 一開始的值:頁面給的 contact 優先,傳進來的回答補空著的欄位;Email 被頁面鎖住時只用頁面的。
  const [start] = useState<ContactFields>(() => {
    const regions = shippingConfig ? shippingRegions(shippingConfig) : [];
    const own = prefillFromVisitor({ name: "", email: "", phone: "", address: "", region: "" }, contact, regions);
    const filled = prefillFromVisitor(own, visitor?.contact ?? {}, regions);
    return emailLocked ? { ...filled, email: own.email } : filled;
  });
  const [name, setName] = useState(start.name);
  const [email, setEmail] = useState(start.email);
  const [phone, setPhone] = useState(start.phone);
  const [address, setAddress] = useState(start.address);
  const [region, setRegion] = useState(start.region);
  const [shipChoice, setShipChoice] = useState<string | null>(null);
  const [promoInput, setPromoInput] = useState("");
  const [promo, setPromo] = useState<AppliedPromo | null>(null);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [method, setMethod] = useState<"card" | "transfer">(cardEnabled ? "card" : "transfer");
  const [fieldValues, setFieldValues] = usePrefilledFields(fields);
  const itemCount = items.length;
  // 已經為哪個 emailLocked 問過(null = 還沒問到);emailLocked 一改照舊再問一次,和以前一樣。
  const askedFor = useRef<boolean | null>(null);
  useEffect(() => {
    // 包著它的元件已經問過(或正在問):不再問一次。
    if (supplied) return;
    const signInRequired = options.managedOrders && !options.guestCheckout;
    if (askedFor.current === emailLocked || !shouldAskVisitor({ itemCount, cookie: document.cookie, signInRequired })) return;
    askedFor.current = emailLocked;
    let live = true;
    let pending = true;
    fetch(VISITOR_URL, { credentials: "same-origin", cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<CheckoutVisitor>) : null))
      .then((found) => {
        pending = false;
        if (live) setAsked(found ?? { signedIn: false, contact: {} });
      })
      .catch(() => {
        pending = false;
        if (live) setAsked({ signedIn: false, contact: {} });
      });
    return () => {
      live = false;
      // 回應回來之前就換掉了(emailLocked 改變、開發模式的雙重 effect):下一輪重新問。問到了就不再問。
      if (pending) askedFor.current = null;
    };
  }, [emailLocked, itemCount, options.managedOrders, options.guestCheckout, supplied]);
  // 問到(或傳進來)的回答:只填還空著的欄位 —— 回應回來之前客人已經打了字,就照他打的。Email 被頁面鎖住時不動。
  // 回答一換就在這一次 render 裡補(React 的「依 props 調整 state」寫法),不在 effect 裡設 state。
  const [filledFrom, setFilledFrom] = useState(visitor);
  if (visitor !== filledFrom) {
    setFilledFrom(visitor);
    if (visitor) {
      const regions = shippingConfig ? shippingRegions(shippingConfig) : [];
      const fill = (field: keyof ContactFields) => (typed: string) =>
        prefillFromVisitor({ name: "", email: "", phone: "", address: "", region: "", [field]: typed }, visitor.contact, regions)[field];
      setName(fill("name"));
      if (!emailLocked) setEmail(fill("email"));
      setPhone(fill("phone"));
      setAddress(fill("address"));
      setRegion(fill("region"));
    }
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [manual, setManual] = useState<ManualOrder | null>(null);
  // 伺服器剛說的金額(total_changed),和它是哪一份內容的金額:內容沒改就照它畫、照它再送。
  const [quoted, setQuoted] = useState<{ fingerprint: string; amounts: CheckoutAmounts } | null>(null);
  // 商店自己的匯款訂單:重新載入(手機切去銀行 App 再回來很常見)之後,付款指示還在。微任務內讀,理由同 usePrefilledFields。
  const keepsPlaced = !options.managedOrders;
  useEffect(() => {
    if (!keepsPlaced) return;
    Promise.resolve().then(() => {
      const placed = parsePlacedOrder(placedOrder());
      if (placed && getCartSnapshot().length === 0) setManual((now) => now ?? placed);
    });
  }, [keepsPlaced]);
  const request = useRef<{ fingerprint: string; id: string } | null>(null);
  // request 是上一次去刷卡的那筆(cart-store.ts 的 leftCheckout):同一份內容再送是重送那張訂單。
  const left = useRef(false);
  useEffect(() => {
    const kept = leftCheckout();
    if (kept && !request.current) {
      request.current = kept;
      left.current = true;
    }
  }, []);
  const noMethods = !cardEnabled && !transferEnabled;

  const subtotal = cartSubtotal(items);
  const totalQty = items.reduce((n, i) => n + i.qty, 0);
  // 配送選項即時試算(與伺服器同一個純函式;region 一改整排重算)。
  const shipOptions = useMemo(
    () =>
      shippingConfig
        ? computeShippingOptions({ subtotal, qty: totalQty, region: region || undefined }, shippingConfig)
        : [],
    [shippingConfig, subtotal, totalQty, region],
  );
  // 選擇不在目前選項裡(如地區改變)→ 落回第一個。
  const selectedShip = shipOptions.find((o) => o.id === shipChoice) ?? shipOptions[0] ?? null;
  const needsRegion = shippingConfig !== null && selectedShip !== null && regionNeeded(shippingConfig, selectedShip.id);
  const draft: CheckoutDraft = {
    items, name, email, phone, address, region,
    shippingMethodId: selectedShip?.id ?? "",
    promoCode: promo?.code,
    method,
    fields: fieldValues,
  };
  const known = quoted && quoted.fingerprint === JSON.stringify(checkoutBody(draft, "")) ? quoted.amounts : null;
  const shippingFee = known?.shipping ?? (promo?.freeShipping ? 0 : (selectedShip?.fee ?? 0));
  const shownPromo = promo && known ? { ...promo, discount: known.discount } : promo;
  const total = known?.total ?? subtotal - (promo?.discount ?? 0) + shippingFee;

  /** 客人自己用過優惠碼那一欄(打字、套用、拿掉):晚到的連結試算就不再改它(linkedPromoDisplay)。 */
  const promoTouched = useRef(false);

  async function applyPromo() {
    const code = promoInput.trim().toUpperCase();
    if (!code || busy) return;
    promoTouched.current = true;
    setPromoError(null);
    try {
      const shown = quoteResult(await quotePromoCode(code, subtotal), t);
      setPromo(shown.promo);
      setPromoError(shown.error);
    } catch {
      setPromoError(networkError(t));
    }
  }

  // 連結帶來的優惠碼(?promo=,PromoLinkCapture 記下的):購物車有東西時先帶入並試算一次,客人不用自己打。
  // 這個碼以後也不能用(不存在、停用、過期、用完)就忘掉,下次不再帶入;這次的原因照樣寫在欄位下面。
  // 連不上、或試算沒做成(太頻繁)就算了:欄位空著、不說話,客人照樣可以自己輸入。
  // 試算回來之前客人已經自己用過那一欄:不動他的(輸入框、套用的優惠碼、那一句錯誤),只照樣決定要不要忘掉。
  const linkedTried = useRef(false);
  useEffect(() => {
    if (!promoEnabled || subtotal <= 0 || linkedTried.current) return;
    linkedTried.current = true;
    const code = rememberedPromoCode();
    if (!code) return;
    quotePromoCode(code, subtotal)
      .then((data) => {
        if (linkedPromoOutcome(data) === "forget") forgetPromoLink(code);
        if (linkedPromoDisplay(data, promoTouched.current) === "leave") return;
        const shown = quoteResult(data, t);
        setPromoInput(code);
        setPromo(shown.promo);
        setPromoError(shown.error);
      })
      .catch(() => undefined);
  }, [promoEnabled, subtotal, t]);

  /** 伺服器拒絕一個結帳欄位:忘掉瀏覽器記下的那個值;hidden 的沒有地方讓客人改,一併清掉、請他再送一次。 */
  function rejectField(field: string, message: string | undefined) {
    forgetCheckoutValue(field, (fieldValues[field] ?? "").trim());
    if (fields.find((f) => f.name === field)?.input === "hidden") {
      setFieldValues((prev) => Object.fromEntries(Object.entries(prev).filter(([name]) => name !== field)));
    }
    setError({ text: message || explainCheckoutError("field_invalid", t), signIn: false });
  }

  /** 伺服器的錯誤代碼 → 表單底下那一句(要登入的,旁邊放「登入」)。 */
  function failWith(code: string) {
    setError({ text: explainCheckoutError(code, t), signIn: needsSignIn(code) });
  }

  function showSession(orderNo: string, session: CheckoutSession, expiresAt: number | null) {
    if (!session.ok) {
      failWith(session.error);
      return;
    }
    if (session.kind === "form-post") {
      submitToGateway(session.gatewayUrl, session.fields);
      return; // 離頁;購物車保留,付款失敗回來還在(付款完成時訂單頁清掉它)。
    }
    if (session.kind === "redirect") {
      window.location.href = session.url;
      return;
    }
    // manual:訂單已成立,顯示匯款指示。
    clearCart();
    const placed: ManualOrder = { orderNo, instructions: session.instructions, note: session.note, email: email.trim(), expiresAt };
    if (keepsPlaced) rememberPlacedOrder(placed);
    setManual(placed);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || items.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const send = async (id: string) => {
        const res = await fetch(CHECKOUT_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // 畫面上的合計一起送:伺服器算的不一樣就先問(total_changed),不收客人沒看過的金額。接手訂單的插件有自己的
          // body 格式,不多送它不認得的欄位。
          body: JSON.stringify({ ...checkoutBody(draft, id), ...(options.managedOrders ? {} : { expectedTotal: total }) }),
        });
        return (await res.json()) as CheckoutReply;
      };
      const next = requestFor(request.current, draft, () => crypto.randomUUID());
      const replay = left.current && next === request.current;
      request.current = next;
      // 送出之前先記下(商店自己的結帳):回覆沒收到、客人重新整理再送,伺服器認得是同一筆,不會變兩筆訂單。
      if (!options.managedOrders) rememberLeftCheckout(next);
      let data = await send(next.id);
      if (!data.ok && sendAsNew(data.error, { managed: options.managedOrders, replay })) {
        // 上次那張訂單已經不能再付(取消了、過了付款期限…):當成新的一筆再送一次。
        left.current = false;
        forgetLeftCheckout();
        request.current = { fingerprint: next.fingerprint, id: crypto.randomUUID() };
        if (!options.managedOrders) rememberLeftCheckout(request.current);
        data = await send(request.current.id);
      }
      if (!data.ok) {
        if (data.error === "order_already_paid") {
          // 說過一次之後忘掉那筆:客人再按一次送出,就是要再買一份。
          request.current = null;
          left.current = false;
          forgetLeftCheckout();
          setError({ text: `${data.orderNo ? t(`Order ${data.orderNo}: `, `訂單編號 ${data.orderNo}：`) : ""}${explainCheckoutError(data.error, t)}`, signIn: false });
          return;
        }
        const changed = changedTotal(data);
        if (changed) {
          repriceCart(changed.lines);
          if (promo) setPromo({ ...promo, discount: changed.amounts.discount });
          setQuoted({ fingerprint: next.fingerprint, amounts: changed.amounts });
          setError({ text: t(`A price or the shipping fee has just changed. The total is now ${money(changed.amounts.total)}. No order was placed and you were not charged. Please check it and submit again.`, `價格或運費剛剛有變動，合計現在是 ${money(changed.amounts.total)}。沒有成立訂單，也沒有收款；確認後請再送出一次。`), signIn: false });
          return;
        }
        if (data.error === "unknown_product" || data.error === "unpriced_product") {
          setError({ text: explainProductError(data.error, data.productId, items, t), signIn: false });
          return;
        }
        if (data.error === "field_invalid" && data.field) rejectField(data.field, data.message);
        else failWith(data.error);
        return;
      }
      if (data.session.ok && data.session.kind !== "manual") {
        // 要離開去付款:記著這一筆,按上一頁回來再送是同一張訂單。
        left.current = true;
        rememberLeftCheckout(request.current);
      } else {
        request.current = null;
        left.current = false;
        forgetLeftCheckout();
      }
      showSession(data.orderNo, data.session, paymentDeadline(data.expiresAt));
    } catch {
      setError({ text: networkError(t), signIn: false });
    } finally {
      setBusy(false);
    }
  }

  // 訪客下的受管訂單:沒有「我的訂單」,改用訂單編號查詢(0.7.0)。
  const asGuest = options.guestCheckout && !options.signedIn;
  // 0.11.0:要登入才能結帳、還沒登入 → 不畫表單,先登入(登入連結帶著回這一頁的 ?next=)。
  // 2.0:存起來的 HTML 一律是「還沒登入」的樣子;已登入的會員在 visitor 問到之後換成表單。
  const signInFirst = options.managedOrders && !options.signedIn && !options.guestCheckout;
  const signIn = (className: string) =>
    onSignIn ? (
      <button type="button" onClick={onSignIn} className={className}>
        {t("Sign in", "登入")}
      </button>
    ) : (
      <Link href={signInHref} className={className}>
        {t("Sign in", "登入")}
      </Link>
    );

  // 結局頁:匯款指示 + 回報匯款(標題「訂單已成立」也在那裡)。
  if (manual) {
    return (
      <ManualResult
        order={manual}
        spec={reportSpec}
        asGuest={asGuest}
        managed={options.managedOrders}
        ordersHref={options.ordersHref}
        afterOrder={afterOrder}
        onReported={keepsPlaced ? () => rememberPlacedOrder({ ...manual, reported: true }) : undefined}
      />
    );
  }

  // 購物車空了(例如成立訂單之後重新整理):回去挑商品,不是回空的購物車。
  if (items.length === 0) {
    return (
      <>
        <PageHeader title={t("Checkout", "結帳")} />
        <p className="text-[14px] text-black/60">
          {t("Your cart is empty.", "購物車是空的。")}
          <Link href={shopHref} className={INLINE_LINK}>
            {t("Continue shopping", "繼續購物")}
          </Link>
        </p>
      </>
    );
  }

  const header = <PageHeader title={t("Checkout", "結帳")} backHref={CART_HREF} backLabel={t("Back to cart", "回購物車")} />;
  const noticeLine = options.notice ? (
    <p className="whitespace-pre-line text-[13.5px] leading-relaxed text-black/70">{options.notice}</p>
  ) : null;
  const summary = (
    <OrderSummary
      items={items}
      subtotal={subtotal}
      promo={shownPromo}
      shipping={selectedShip ? { name: selectedShip.name, fee: shippingFee } : null}
      total={total}
      money={money}
    />
  );

  if (signInFirst) {
    return (
      <>
        {header}
        <div className="flex flex-col gap-5">
          {noticeLine}
          <SignInFirst signIn={signIn(PRIMARY_BTN)} />
          {summary}
        </div>
      </>
    );
  }

  return (
    <>
      {header}
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-5">
        {noticeLine}
        {asGuest ? (
          <p className="text-[13.5px] text-black/60">{t("Already a member?", "已經是會員？")}{signIn(INLINE_LINK)}</p>
        ) : options.managedOrders ? (
          // 走到這裡的受管訂單都已登入。一行兩段,中間用 · 隔開:句尾不加句號(「。 ·」兩個標點撞在一起)。
          <p className="text-[13.5px] text-black/60">
            {t("Signed in", "已登入會員")}
            {options.ordersHref ? (
              <>
                {" · "}
                <Link href={options.ordersHref} className="underline underline-offset-4">
                  {t("My orders", "我的訂單")}
                </Link>
              </>
            ) : null}
          </p>
        ) : null}

        {summary}

        <div>
          <label htmlFor="shop-name" className={LABEL}>
            {t("Name", "姓名")}
          </label>
          <input id="shop-name" className={FIELD} required maxLength={100} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <label htmlFor="shop-email" className={LABEL}>
            Email
          </label>
          <input
            id="shop-email"
            className={emailLocked ? `${FIELD} bg-black/[0.03] text-black/60` : FIELD}
            type="email"
            required
            maxLength={200}
            autoComplete="email"
            readOnly={emailLocked}
            aria-describedby={emailLocked && onChangeEmail ? "shop-email-change" : undefined}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          {emailLocked && onChangeEmail ? (
            <button id="shop-email-change" type="button" className="mt-1.5 text-[12.5px] text-black/60 underline underline-offset-4" onClick={onChangeEmail}>
              {t("Use another email", "改用其他 Email")}
            </button>
          ) : null}
        </div>
        <div>
          <label htmlFor="shop-phone" className={LABEL}>
            {options.requireContact ? t("Phone", "電話") : t("Phone (optional)", "電話（選填）")}
          </label>
          <input id="shop-phone" required={options.requireContact} type="tel" className={FIELD} maxLength={30} autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
        </div>
        {shippingConfig ? (
          <div>
            <label htmlFor="shop-region" className={LABEL}>
              {/* 接手訂單的插件要不要地區由它決定,不替它說選填。 */}
              {needsRegion || options.managedOrders ? t("Delivery region", "收件地區") : t("Delivery region (optional)", "收件地區（選填）")}
            </label>
            <select id="shop-region" required={needsRegion} className={FIELD} autoComplete="address-level1" value={region} onChange={(e) => setRegion(e.target.value)}>
              <option value="">{t("Choose one", "請選擇")}</option>
              {shippingRegions(shippingConfig).map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <div>
          <label htmlFor="shop-address" className={LABEL}>
            {options.requireContact ? t("Delivery address", "收件地址") : t("Delivery address (optional)", "收件地址（選填）")}
          </label>
          <input id="shop-address" required={options.requireContact} className={FIELD} maxLength={200} autoComplete="street-address" value={address} onChange={(e) => setAddress(e.target.value)} />
        </div>

        <ShippingChoices options={shipOptions} selected={selectedShip?.id ?? null} onSelect={setShipChoice} money={money} />

        {promoEnabled ? (
          <PromoField
            promo={promo}
            input={promoInput}
            error={promoError}
            busy={busy}
            onInput={(value) => {
              promoTouched.current = true;
              setPromoInput(value);
              setPromoError(null);
            }}
            onApply={() => void applyPromo()}
            onRemove={() => {
              promoTouched.current = true;
              setPromo(null);
              setPromoInput("");
              // 客人自己拿掉的:連結記下的那一個也忘掉,下次不再帶入。
              forgetPromoLink();
            }}
            money={money}
          />
        ) : null}

        <ExtraFields
          fields={fields}
          values={fieldValues}
          onChange={(fieldName, value) => setFieldValues((prev) => ({ ...prev, [fieldName]: value }))}
        />

        <PaymentMethods cardEnabled={cardEnabled} transferEnabled={transferEnabled} method={method} onSelect={setMethod} />

        {error ? (
          <p role="alert" className="text-[13px] text-red-700">
            {error.text}
            {error.signIn ? signIn(INLINE_LINK) : null}
          </p>
        ) : null}

        <button type="submit" disabled={busy || noMethods} className={PRIMARY_BTN}>
          {busy ? t("Working…", "處理中…") : method === "card" ? t("Continue to payment", "前往付款") : t("Place the order and get the bank details", "成立訂單，取得匯款帳號")}
        </button>
        {noMethods ? (
          <p className="text-center text-[12.5px] text-black/60">{t("No payment method is available yet (the shop has not set one up).", "目前沒有可用的付款方式（店家尚未設定）。")}</p>
        ) : null}
      </form>
    </>
  );
}
