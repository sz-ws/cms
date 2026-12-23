import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { lazySchema } from "@/lib/lazy-schema";
import type { PaymentProvider } from "../capabilities";
import type { CoreServices } from "../services";
import type { ApiCtx } from "../types";
import { resolveOrderOwner } from "./order-manager";
import {
  orderColumns,
  paymentEvent,
  paymentLabel,
  recordPaymentIssue,
  rowToOrder,
  settleOrder,
  type CommerceDb,
  type OrderRow,
  type PaymentEvent,
} from "./orders";
import { promoTakeAgain } from "./promo-use";
import type { Say } from "@/lib/i18n/localized";
import { siteSay } from "./site-say";
import { batchSql } from "./sql-batch";
import type { CommerceOrder } from "./types";
import { kitTableWritten } from "./visitor-facing";

// commerce-kit:錢和訂單對不上的時候。
//
//   補做  付款列已經是 paid、訂單卻沒跟著改(payment:succeeded 的監聽器那一次失敗了)。兩個機會:金流再送來一次
//         通知(payment:repeated → reconcilePayment),或定時對一次(sweepPayments)。兩條都可以重複執行。
//   記下  不能補的(訂單取消了、第二筆付款、接手的插件停用)寫在訂單的 payment_issue(orders.ts 的
//         recordPaymentIssue),訂單頁列給店家看。
//   處理  店家的動作(resolvePaymentIssue):重新成立訂單、記成已退款、或標成處理好了。每一個都是單一條件式 UPDATE。
//
// 這裡永遠不呼叫金流的退款。managed_by 有值的訂單屬於接手的插件:只寫 payment_issue 這兩欄,狀態、附註都不動。

/** 還等著處理的條件。unsettled 在訂單後來付款成立之後就不算了(同 orders.ts 的 rowIssue)。 */
const OPEN = sql.raw(
  "payment_issue IS NOT NULL AND (payment_issue <> 'unsettled' OR status IN ('pending_payment', 'awaiting_verify', 'cancelled'))",
);

async function recordsIssues(deps: CommerceDb, table: string): Promise<boolean> {
  return (await orderColumns(deps, table)).has("payment_issue_log");
}

/** 等著處理的訂單,新的在前。表還沒有這一欄(還沒套用更新)→ 空陣列。 */
export async function listPaymentIssues(deps: CommerceDb, table: string, limit = 50): Promise<CommerceOrder[]> {
  if (!(await recordsIssues(deps, table))) return [];
  // `+created_at`:不讓 SQLite 為了排序去走 created_at 的索引 —— 那會讀完每一張訂單。沒問題的訂單不必看,
  // payment_issue 的 partial index 只有幾筆,讀出來再排。
  const rows = await deps.db.all<OrderRow>(sql`
    SELECT * FROM ${sql.raw(table)} WHERE ${OPEN} ORDER BY +created_at DESC, order_no DESC LIMIT ${limit}
  `);
  return rows.map(rowToOrder);
}

export async function countPaymentIssues(deps: CommerceDb, table: string): Promise<number> {
  if (!(await recordsIssues(deps, table))) return 0;
  const row = await deps.db.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM ${sql.raw(table)} WHERE ${OPEN}`);
  return row?.n ?? 0;
}

/**
 * payment:repeated 的監聽器(extension 在 hooks 綁定):付款列早就是 paid。訂單還沒跟上就補;交易序號不同的是
 * 第二筆付款,記下來。平常的付款也會走到這裡(Notify 之後還有 Return),那時每一步都是沒有事。
 */
export async function reconcilePayment(deps: CommerceDb, table: string, payload: unknown): Promise<void> {
  const event = paymentEvent(payload);
  if (event) await reconcile(deps, table, event);
}

async function reconcile(deps: CommerceDb, table: string, event: PaymentEvent, note?: string): Promise<void> {
  const { orderNo, providerId, tradeNo } = event;
  const first = { orderNo, providerId, tradeNo: event.firstTradeNo ?? tradeNo };
  const owner = await resolveOrderOwner(deps, table, orderNo);
  if (owner.kind === "core") {
    await settleOrder(deps, table, first, note);
  } else {
    // 接手的插件啟用中:它取消的訂單由它自己處理;還在等付款的才是沒跟上。
    await recordPaymentIssue(deps, table, {
      ...first,
      kind: "unsettled",
      when: owner.kind === "managed"
        ? sql`status IN ('pending_payment', 'awaiting_verify')`
        : sql`status IN ('pending_payment', 'awaiting_verify', 'cancelled')`,
    });
  }
  if (!tradeNo || !event.firstTradeNo || tradeNo === event.firstTradeNo) return;
  const t = await siteSay();
  const paid = paymentLabel(event, t);
  const second = {
    orderNo, providerId, tradeNo, duplicate: true, note: t(`Second payment received (${paid})`, `收到第二筆付款（${paid}）`),
  };
  // 取消的訂單維持 cancelled 那一種(店家要能重新成立它);其他的是重複付款。
  const cancelled = await recordPaymentIssue(deps, table, {
    ...second, kind: "cancelled", when: sql`status = 'cancelled' AND managed_by IS NULL`,
  });
  if (!cancelled) await recordPaymentIssue(deps, table, { ...second, kind: "duplicate", when: sql`1 = 1` });
}

/** 對多久以內成立的訂單,一次最多幾張(每張問付款方式一次,一次一個查詢)。 */
const SWEEP_WINDOW_MS = 7 * 24 * 60 * 60_000;
const SWEEP_LIMIT = 50;
/** 剛成立的先不看:客人還在付款,或通知正在處理。 */
const SWEEP_SETTLE_MS = 2 * 60_000;

/**
 * 定時對一次:還沒付款(或已取消)的訂單,付款那一邊其實已經收到錢的,補上或記下來。回傳處理了幾張。
 * 只看最近成立的 50 張:每半小時跑一次時,一張漏掉的訂單在付款後第一次就會被看到。
 */
export async function sweepPayments(
  services: Pick<CoreServices, "db" | "providers">,
  table: string,
  now: number = Date.now(),
): Promise<number> {
  if (!(await recordsIssues(services, table))) return 0;
  const orders = await services.db.all<{ orderNo: string; providerId: string }>(sql`
    SELECT order_no AS orderNo, payment_provider AS providerId FROM ${sql.raw(table)}
    WHERE status IN ('pending_payment', 'awaiting_verify', 'cancelled') AND payment_issue_log IS NULL
      AND created_at BETWEEN ${now - SWEEP_WINDOW_MS} AND ${now - SWEEP_SETTLE_MS}
    ORDER BY created_at DESC LIMIT ${SWEEP_LIMIT}
  `);
  let found = 0;
  for (const { orderNo, providerId } of orders) {
    try {
      const provider = services.providers.getById<PaymentProvider>("payment", providerId);
      if ((await provider?.getStatus?.(orderNo))?.status !== "paid") continue;
      found++;
      const t = await siteSay();
      const note = t(`Recorded by the system: payment received (${providerId})`, `系統補記：已收到付款（${providerId}）`);
      await reconcile(services, table, { orderNo, providerId, tradeNo: null, firstTradeNo: null }, note);
    } catch (error) {
      // 一張出錯不擋其他張;下一輪再對。
      console.error(`[commerce-kit] payment sweep: order ${orderNo}`, error);
    }
  }
  return found;
}

export type PaymentIssueAction =
  /** 取消後才付款:重新成立訂單(→ 已付款)。 */
  | "reopen"
  /** 取消後才付款:店家自己退了款(→ 已退款)。 */
  | "refunded"
  /** 重複付款、或別的插件的訂單:店家處理好了,只收起提示。 */
  | "handled";

const actionLabels = (t: Say): Record<PaymentIssueAction, string> => ({
  reopen: t("Order reopened (paid after cancelling)", "重新成立訂單（取消後收到付款）"),
  refunded: t("Refunded by hand (paid after cancelling)", "已人工退款（取消後收到付款）"),
  handled: t("Payment problem handled", "付款問題已處理"),
});

/**
 * 店家處理一件對不上的事。回 false = 已經不是那個狀態(別人先處理了,或這個動作不適用)。
 *
 * reopen 刻意不進 ORDER_TRANSITIONS:那張表的 → paid 是付款通知走的路,放進去就變成自動重新成立。優惠碼的用量在取消時
 * 還過(promo_returned_at)就在同一個 batch 再佔一次。
 */
export async function resolvePaymentIssue(
  deps: CommerceDb,
  table: string,
  orderNo: string,
  action: PaymentIssueAction,
  opts: { by: string; note?: string; promoTable?: string },
): Promise<boolean> {
  if (!(await recordsIssues(deps, table))) return false;
  const now = Date.now();
  const orders = sql.raw(table);
  const stamp = `${actionLabels(await siteSay())[action]} by ${opts.by}${opts.note ? ` — ${opts.note}` : ""}`;
  const entry = JSON.stringify({ kind: "resolved", action, by: opts.by, at: now });
  const closeLog = sql`payment_issue_log = json_insert(COALESCE(payment_issue_log, '[]'), '$[#]', json(${entry}))`;

  if (action === "handled") {
    const rows = await deps.db.all<{ orderNo: string }>(sql`
      UPDATE ${orders} SET payment_issue = NULL, ${closeLog},
        note = CASE WHEN managed_by IS NOT NULL THEN note ELSE COALESCE(note || char(10), '') || ${stamp} END
      WHERE order_no = ${orderNo} AND payment_issue IN ('duplicate', 'unsettled')
      RETURNING order_no AS orderNo
    `);
    return rows.length > 0;
  }

  const open: SQL = sql`order_no = ${orderNo} AND status = 'cancelled' AND payment_issue = 'cancelled' AND managed_by IS NULL`;
  // 取消之後付了不只一次:重新成立只用掉一筆,其餘的還要退 —— 改列成重複付款。
  const left = action === "reopen"
    ? sql`CASE WHEN (
        SELECT COUNT(*) FROM json_each(payment_issue_log) AS paid WHERE json_extract(paid.value, '$.kind') = 'payment'
      ) > 1 THEN 'duplicate' END`
    : sql`NULL`;
  const update = sql`
    UPDATE ${orders} SET
      status = ${action === "reopen" ? "paid" : "refunded"},
      payment_issue = ${left}, ${closeLog},
      ${action === "reopen" ? sql`promo_returned_at = NULL,` : sql.raw("")}
      note = COALESCE(note || char(10), '') || ${stamp}, updated_at = ${now}
    WHERE ${open}
    RETURNING order_no
  `;
  const rows = action === "reopen" && opts.promoTable
    ? (await batchSql(deps, [
        promoTakeAgain(opts.promoTable, table, sql`${open} AND promo_returned_at IS NOT NULL`, now),
        update,
      ]))[1]
    : await deps.db.all(update);
  if (rows.length === 0) return false;
  kitTableWritten(table);
  return true;
}

const issueSchema = lazySchema(() => z
  .object({
    action: z.enum(["reopen", "refunded", "handled"]),
    note: z.string().trim().max(200).optional(),
  })
  .strict());

/** admin handler(POST orders/:orderNo/payment-issue,預設 auth:editor+)。 */
export function createPaymentIssueHandler(opts: { table: string; promoTable?: string }) {
  return async function paymentIssueHandler(
    req: Request,
    params: Record<string, string>,
    ctx: ApiCtx,
  ): Promise<Response> {
    let body: z.infer<ReturnType<typeof issueSchema>>;
    try {
      body = issueSchema().parse(await req.json());
    } catch {
      return Response.json({ ok: false, error: "invalid_input" }, { status: 400 });
    }
    const done = await resolvePaymentIssue(ctx.services, opts.table, params.orderNo ?? "", body.action, {
      by: ctx.user.email,
      note: body.note,
      promoTable: opts.promoTable,
    });
    if (!done) return Response.json({ ok: false, error: "illegal_transition" }, { status: 409 });
    return Response.json({ ok: true });
  };
}
