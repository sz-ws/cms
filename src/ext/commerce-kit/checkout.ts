import { z } from "zod";
import type { Locale } from "@/lib/i18n";
import { say } from "@/lib/i18n/localized";
import { hitRateLimit } from "@/lib/rate-limit";
import { lazySchema } from "@/lib/lazy-schema";
import type { ApiCtx } from "../types";
import type {
  CheckoutSession,
  ContentProvider,
  PaymentProvider,
} from "../capabilities";
import { placeOrder } from "./orders";
import {
  discardOrder,
  findRequest,
  holdForPayment,
  requestHash,
  supportsRequests,
  type CheckoutRequestClaim,
} from "./order-request";
import { reconcilePayment } from "./payment-issues";
import { normalizePromoCode, quotePromo, type PromoQuote } from "./promo";
import { siteLocale } from "./site-say";
import { computeShippingOptions, regionNeeded, shippingRegions, type ShippingConfig } from "./shipping";
import type { OrderAmounts, OrderLine } from "./types";
import {
  checkoutFieldsBodySchema,
  fieldInvalidResponse,
  listCheckoutFields,
  validateCheckoutFields,
  type CheckoutFieldsResult,
} from "./checkout-fields";
import {
  ORDERS_CAPABILITY,
  checkoutPausedResponse,
  hasManagedOrders,
  type OrderManager,
} from "./order-manager";

// commerce-kit:公開結帳協調器(POST /api/ext/<extId>/checkout,ApiRoute.public)。
// 職責鏈:rate limit → 驗 body → 讀 catalog 重新計價(**永不信 client 價格**)→
// 結帳欄位(1.63.0)→ 解析付款方式 → 建訂單列(連同優惠碼用量)→ provider.createCheckout → 回 { orderNo, session }。
//
// 順序是「先 commerce 訂單、後 payment session」:訂單列上唯一的 request_id 是這次送出的名額,先寫下它,同一次
// 送出的第二個請求(連線逾時重送、連按兩下)才會回到這筆訂單,而不是再開一次付款。付款開不了時(先問
// provider.checkReady,再看 createCheckout 的回覆)把剛成立的訂單刪掉、還回優惠碼,不留付不了的訂單;中途
// Worker 停掉留下的那一筆,客人重送時會替它開付款。
//
// 重送(同一個 requestId)的規則:
//   內容不同             → 409 request_used,不透露那筆訂單的任何事(可能是別人的)
//   還在等付款           → 同一筆訂單,新的一份付款 session
//   已經付過(含取消後才付) → 409 order_already_paid,帶訂單編號
//   取消了、退款了        → 409 order_closed(結帳頁換一個編號再送一次,就是新的訂單)

const MAX_ITEMS = 50;
/** 一項商品一次最多幾件(同一項分成幾列時,是加起來的)。 */
const MAX_QTY = 99;

// 第一次收到結帳請求才建(lazySchema,前台頁面載入時用不到)。
const bodySchema = lazySchema(() => z
  .object({
    items: z
      .array(
        z
          .object({
            productId: z.string().min(1).max(64),
            qty: z.number().int().min(1).max(MAX_QTY),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_ITEMS),
    name: z.string().trim().min(1).max(100),
    email: z.string().email().max(200),
    phone: z.string().trim().max(30).optional(),
    address: z.string().trim().max(200).optional(),
    /** 付款方式:card(gateway)或 transfer(匯款)。實際 providerId 由 settings 解析。 */
    method: z.enum(["card", "transfer"]),
    /** 收件地區(縣市字串)—— 運費規則的 regions 條件比對用。 */
    region: z.string().trim().max(20).optional(),
    /** 配送方式 id。店家啟用運費時必填(伺服器驗),未啟用時忽略。 */
    shippingMethodId: z.string().trim().max(40).optional(),
    /** 優惠碼(伺服器 normalize + 原子核銷)。 */
    promoCode: z.string().trim().max(60).optional(),
    /** 1.63.0:插件宣告的結帳欄位(`<providerId>.<key>` → 值,見 checkout-fields.ts)。 */
    fields: checkoutFieldsBodySchema.optional(),
    /**
     * 1.63.0:結帳頁每次送出帶的請求編號:同一份內容重送用同一個,內容改了換一個。同一個編號只成立一筆
     * 訂單(檔頭)。沒帶、或訂單表還沒有 request_id 欄:每次送出都是新的一筆。
     */
    requestId: z.string().uuid().optional(),
    /**
     * 結帳頁上寫的合計。帶了、而且和這裡算出來的不一樣(商品改了價、運費或折扣改了)→ 409 total_changed,帶新的
     * 單價與金額,不成立訂單:客人沒看過的金額不收。只拿來比對,訂單的金額永遠是這裡算的。沒帶 = 不比。
     */
    expectedTotal: z.number().int().min(0).optional(),
  })
  .strict());

const BASE36 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** length 個 base36 大寫字元,crypto.getRandomValues(252 以上的 byte 丟掉重抽,每個字元機率一樣)。 */
function randomBase36(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (byte < 252 && out.length < length) out += BASE36[byte % 36];
    }
  }
  return out;
}

/**
 * 預設訂單編號:SO + base36 時戳 + 8 個亂數字元(共 18 字,≤30 字元,各家 gateway 交集字元集)。亂數用
 * crypto:訂單編號是回報匯款的線索之一,不能讓人照下單時間猜出來。
 */
function defaultOrderNo(): string {
  const time = Date.now().toString(36).toUpperCase();
  return `SO${time}${randomBase36(8)}`;
}

/** 一次送出的內容,排成固定的順序(requestHash 用):同樣的東西重送,指紋一樣。 */
function contentOf(body: z.infer<ReturnType<typeof bodySchema>>, qtyById: ReadonlyMap<string, number>): unknown {
  const sorted = <T>(entries: Iterable<[string, T]>) => [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return [
    sorted(qtyById),
    body.name, body.email, body.phone ?? "", body.address ?? "",
    body.region ?? "", body.shippingMethodId ?? "",
    normalizePromoCode(body.promoCode ?? ""),
    body.method,
    sorted(Object.entries(body.fields ?? {})),
  ];
}

/** gateway 商品描述:首件品名 + 件數,截到 50 字(newebpay 上限)。 */
function orderDescription(lines: OrderLine[], locale: Locale): string {
  const count = lines.reduce((n, l) => n + l.qty, 0);
  const first = lines[0].name;
  const label = lines.length === 1 && count === 1 ? first : say(locale)(`${first}${lines.length > 1 ? " and more" : ""} (${count} items)`, `${first} 等 ${count} 件`);
  if (label.length <= 50) return label;
  // 不切在一個字(例如 emoji)的兩半中間:半個字存進資料庫會變成別的字,付款那邊比對描述就對不上,結不了帳。
  return `${label.slice(0, 47).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** 結帳欄位:有插件宣告欄位時才問登入的是誰、逐一檢查,得出要存進訂單的 meta。 */
async function checkFields(
  ctx: ApiCtx,
  body: { email: string; fields?: Record<string, string> },
  lines: readonly OrderLine[],
  amounts: OrderAmounts,
): Promise<CheckoutFieldsResult> {
  const declared = await listCheckoutFields(ctx.services.providers);
  if (declared.length === 0) return { ok: true, meta: {} };
  const { getSessionUser } = await import("@/lib/auth");
  const user = await getSessionUser();
  // 錯誤訊息用網站語言,和結帳頁畫的欄位名稱(shop-providers.ts 的 loadCheckoutFields)一樣。
  return validateCheckoutFields(
    ctx.services.providers,
    body.fields,
    { lines, amounts, email: body.email, userId: user?.id ?? null },
    { declared, locale: await siteLocale() },
  );
}

export interface CommerceCheckoutOptions {
  /** 訂單表名(如 "ext_shop_orders")。 */
  table: string;
  /** 商品 content type key(預設 "catalog.product";data 需含 name + price)。 */
  productType?: string;
  /**
   * 付款方式 → providerId 解析(extension 從自家 settings 讀,如
   * ext.shop.cardProvider / ext.shop.transferProvider)。空字串 = 該方式未啟用。
   */
  resolveProvider: (
    ctx: ApiCtx,
    method: "card" | "transfer",
  ) => Promise<string>;
  /**
   * 運費設定(Phase 3)。extension 從自家 settings 讀 JSON 交給
   * parseShippingConfig;缺席/回 null = 未啟用運費(結帳不驗配送方式,運費 0)。
   */
  resolveShippingConfig?: (ctx: ApiCtx) => Promise<ShippingConfig | null>;
  /** 優惠碼表名(Phase 4)。缺席 = 未啟用優惠碼(body.promoCode 被忽略)。 */
  promoTable?: string;
  generateOrderNo?: () => string;
}

export interface CheckoutSuccessBody {
  ok: true;
  orderNo: string;
  amounts: OrderAmounts;
  session: CheckoutSession;
  /**
   * 付款期限(epoch ms),選填:結帳頁寫在匯款指示上面。訂單管理插件的 checkout() 回同一個形狀,
   * 有期限就帶上;沒帶的結帳頁照舊。這裡(商店自己的結帳)的訂單沒有期限,不帶。
   */
  expiresAt?: number;
}

/**
 * 同一個請求編號已經有訂單時的回覆;沒有 → null(照一般的結帳走)。內容比對過才會用到那筆訂單的資料,而回覆裡
 * 只有訂單編號、金額與付款 session。
 */
async function replayCheckout(ctx: ApiCtx, table: string, claim: CheckoutRequestClaim): Promise<Response | null> {
  const refuse = (error: string, extra: Record<string, unknown> = {}, status = 409) =>
    Response.json({ ok: false, error, ...extra }, { status });
  // 兩次:查到之後訂單剛好付款、取消或被刪掉時,照新的樣子再答一次。
  for (let attempt = 0; attempt < 2; attempt++) {
    const found = await findRequest(ctx.services, table, claim);
    if (found.kind === "none") return null;
    if (found.kind === "other") return refuse("request_used");
    const { order } = found;
    const paid = () => refuse("order_already_paid", { orderNo: order.orderNo });
    if (found.paidWhileCancelled) return paid();
    if (order.status === "cancelled" || order.status === "refunded") return refuse("order_closed");
    if (order.status !== "pending_payment" && order.status !== "awaiting_verify") return paid();

    // 用這筆訂單成立時的付款方式:設定之後改過也一樣。
    const provider = ctx.services.providers.getById<PaymentProvider>("payment", order.paymentProvider);
    if (!provider) return refuse("not_available", {}, 503);
    if ((await provider.getStatus?.(order.orderNo))?.status === "paid") {
      // 錢已經收到、訂單還沒跟上:補上,不要再給一份付款。
      await reconcilePayment(ctx.services, table, { providerId: order.paymentProvider, orderNo: order.orderNo });
      return paid();
    }
    if (!(await holdForPayment(ctx.services, table, order.orderNo))) continue;
    const again = (locale: Locale) => provider.createCheckout({
      orderNo: order.orderNo,
      amount: order.amounts.total,
      description: orderDescription(order.lines, locale),
      email: order.customerEmail,
    });
    const locale = await siteLocale();
    let session = await again(locale);
    // 付款那邊比對描述:網站語言在這之間改過的話,第一次寫的是另一種語言的描述。
    if (!session.ok && session.error === "idempotency_conflict") session = await again(locale === "en" ? "zh-Hant" : "en");
    if (!session.ok) return Response.json(session, { status: 422 });
    const res: CheckoutSuccessBody = { ok: true, orderNo: order.orderNo, amounts: order.amounts, session };
    return Response.json(res);
  }
  return null;
}

/** 公開結帳 handler 工廠。extension 以 `{ path: "checkout", public: true }` 掛上。 */
export function createCommerceCheckoutHandler(opts: CommerceCheckoutOptions) {
  const productType = opts.productType ?? "catalog.product";
  const generateOrderNo = opts.generateOrderNo ?? defaultOrderNo;

  return async function checkoutHandler(
    req: Request,
    _params: Record<string, string>,
    ctx: ApiCtx,
  ): Promise<Response> {
    // 1.63.0:有訂單管理插件接手這張表 → 整筆結帳交給它。沒有,但有它管過的訂單 → 暫停結帳
    // (fail closed:不讓一半的訂單走 core、一半等插件回來)。
    const manager = ctx.services.providers.getById<OrderManager>(ORDERS_CAPABILITY, opts.table);
    if (manager) return manager.checkout(req, ctx);
    if (await hasManagedOrders(ctx.services, opts.table)) return checkoutPausedResponse(await siteLocale());

    // 公開端點,session 不存在 → 以 IP 為 rate-limit key(callback route 前例)。
    const ip = req.headers.get("cf-connecting-ip") ?? "local";
    if (
      await hitRateLimit(ip, {
        namespace: "commerce-checkout",
        limit: 20,
        windowMs: 15 * 60 * 1000,
      })
    ) {
      return Response.json({ ok: false, error: "rate_limited" }, { status: 429 });
    }

    let body: z.infer<ReturnType<typeof bodySchema>>;
    try {
      body = bodySchema().parse(await req.json());
    } catch {
      return Response.json({ ok: false, error: "invalid_input" }, { status: 400 });
    }

    // 同一商品重複列 → 合併數量(client cart 理應已合併,伺服器不賭)。
    const qtyById = new Map<string, number>();
    for (const item of body.items) {
      qtyById.set(item.productId, (qtyById.get(item.productId) ?? 0) + item.qty);
    }
    // 加起來超過上限就不收;悄悄改成 99 件的話,客人付了錢才發現少寄。
    if ([...qtyById.values()].some((qty) => qty > MAX_QTY)) {
      return Response.json({ ok: false, error: "invalid_input" }, { status: 400 });
    }

    // 同一次送出的重送:回到那筆訂單。放在計價之前 —— 商品之後改價、下架都不影響已成立的訂單。
    const claim: CheckoutRequestClaim | null =
      body.requestId && (await supportsRequests(ctx.services, opts.table))
        ? { id: body.requestId, hash: await requestHash(contentOf(body, qtyById)) }
        : null;
    const replay = () => (claim ? replayCheckout(ctx, opts.table, claim) : null);
    const earlier = await replay();
    if (earlier) return earlier;

    // 伺服器計價:逐件讀 catalog,published-only,價格取自 content data。
    const content = ctx.services.providers.get<ContentProvider>("content");
    const lines: OrderLine[] = [];
    for (const [productId, qty] of qtyById) {
      const entry = await content.get(productType, productId);
      if (!entry || entry.status !== "published") {
        return Response.json(
          { ok: false, error: "unknown_product", productId },
          { status: 422 },
        );
      }
      const price = entry.data.price;
      const name = entry.data.name;
      if (
        typeof price !== "number" ||
        !Number.isInteger(price) ||
        price < 0 ||
        typeof name !== "string" ||
        name.length === 0
      ) {
        return Response.json(
          { ok: false, error: "unpriced_product", productId },
          { status: 422 },
        );
      }
      lines.push({ productId, name, unitPrice: price, qty });
    }

    const subtotal = lines.reduce((sum, l) => sum + l.unitPrice * l.qty, 0);
    const totalQty = lines.reduce((sum, l) => sum + l.qty, 0);

    // Phase 3 運費:店家啟用時,配送方式必填且必須存在;運費由同一個純函式
    // 伺服器重算(client 算的只是預覽)。未啟用 → 沿 Phase 1–2 行為,運費 0。
    const shippingConfig = (await opts.resolveShippingConfig?.(ctx)) ?? null;
    let shipping = 0;
    let shippingMethodName: string | undefined;
    if (shippingConfig) {
      const options = computeShippingOptions(
        { subtotal, qty: totalQty, region: body.region },
        shippingConfig,
      );
      const chosen = options.find((o) => o.id === body.shippingMethodId);
      if (!chosen) {
        return Response.json(
          { ok: false, error: "invalid_shipping" },
          { status: 422 },
        );
      }
      // 運費看地區時,地區要選、而且是店家列出來的:沒帶(或亂寫)的話,離島加收這類規則就不會算進去。
      if (regionNeeded(shippingConfig, chosen.id) && !shippingRegions(shippingConfig).includes(body.region ?? "")) {
        return Response.json({ ok: false, error: "invalid_region" }, { status: 422 });
      }
      shipping = chosen.fee;
      shippingMethodName = chosen.name;
    }

    // Phase 4 優惠碼:先唯讀試算(不合格 → 422 帶 reason,讓客人看得懂)。佔用量和訂單同一個 batch(placeOrder),
    // 而且只在折扣內容還是試算時的那一份才成立;期間被 admin 改過,就照新的再試算一次。
    const promoTable = opts.promoTable;
    const promoCode = promoTable && body.promoCode ? normalizePromoCode(body.promoCode) : "";
    type AppliedPromo = Extract<PromoQuote, { ok: true }>["promo"];
    const price = async (): Promise<{ ok: true; amounts: OrderAmounts; promo: AppliedPromo | null } | { ok: false; res: Response }> => {
      let discount = 0;
      let fee = shipping;
      let promo: AppliedPromo | null = null;
      if (promoCode) {
        const quote = await quotePromo(ctx.services, promoTable!, promoCode, subtotal);
        if (!quote.ok) {
          // 最後一次用量可能就是同一次送出的另一個請求剛佔走的:那筆訂單成立了,回到它。
          const other = await replay();
          return {
            ok: false,
            res: other ?? Response.json({ ok: false, error: "promo_invalid", reason: quote.reason }, { status: 422 }),
          };
        }
        discount = quote.discount;
        promo = quote.promo;
        if (quote.freeShipping) fee = 0;
      }
      const total = subtotal - discount + fee;
      if (total < 1 || total > 99_999_999) {
        return { ok: false, res: Response.json({ ok: false, error: "invalid_total" }, { status: 422 }) };
      }
      const amounts: OrderAmounts = { subtotal, discount, shipping: fee, total };
      if (body.expectedTotal !== undefined && body.expectedTotal !== total) {
        return { ok: false, res: Response.json({ ok: false, error: "total_changed", lines, amounts }, { status: 409 }) };
      }
      return { ok: true, promo, amounts };
    };
    let priced = await price();
    if (!priced.ok) return priced.res;

    const fields = await checkFields(ctx, body, lines, priced.amounts);
    if (!fields.ok) return fieldInvalidResponse(fields.body);

    const providerId = await opts.resolveProvider(ctx, body.method);
    if (!providerId) {
      return Response.json(
        { ok: false, error: "method_not_enabled" },
        { status: 422 },
      );
    }
    const provider = ctx.services.providers.getById<PaymentProvider>(
      "payment",
      providerId,
    );
    if (!provider) {
      return Response.json({ ok: false, error: "not_available" }, { status: 503 });
    }

    // 收款方式現在收不了款 → 訂單還沒寫就回答(和 createCheckout 失敗時同一種 body)。
    const ready = (await provider.checkReady?.()) ?? { ok: true };
    if (!ready.ok) return Response.json(ready, { status: 422 });

    const orderNo = generateOrderNo();
    for (let attempt = 0; ; attempt++) {
      const placed = await placeOrder(
        ctx.services,
        opts.table,
        {
          orderNo,
          lines,
          amounts: priced.amounts,
          paymentProvider: providerId,
          customerName: body.name,
          customerEmail: body.email,
          customerPhone: body.phone,
          shipAddress: body.address,
          region: body.region,
          shippingMethod: shippingMethodName,
          promoCode: promoCode || undefined,
          meta: fields.meta,
        },
        {
          request: claim,
          promo: priced.promo
            ? { table: promoTable!, code: promoCode, subtotal, type: priced.promo.type, value: priced.promo.value }
            : null,
        },
      );
      if (placed) break;
      // 沒成立:同一次送出的另一個請求先寫下了,或優惠碼在試算之後被用完、改掉。
      const other = await replay();
      if (other) return other;
      if (attempt >= 2) return Response.json({ ok: false, error: "not_available" }, { status: 503 });
      priced = await price();
      if (!priced.ok) return priced.res;
    }

    const { amounts } = priced;
    let session: CheckoutSession;
    try {
      session = await provider.createCheckout({
        orderNo,
        amount: amounts.total,
        description: orderDescription(lines, await siteLocale()),
        email: body.email,
      });
    } catch (error) {
      await discardOrder(ctx.services, opts.table, orderNo, promoTable);
      throw error;
    }
    if (!session.ok) {
      await discardOrder(ctx.services, opts.table, orderNo, promoTable);
      return Response.json(session, { status: 422 });
    }

    const res: CheckoutSuccessBody = { ok: true, orderNo, amounts, session };
    return Response.json(res);
  };
}
