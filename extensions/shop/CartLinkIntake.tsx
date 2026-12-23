"use client";

import { useEffect, useState } from "react";
import { MoneyText } from "@/components/CurrencyProvider";
import { useSay } from "@/components/SiteLocaleProvider";
import type { Say } from "@/lib/i18n/localized";
import { parseCartLink, withoutCartLink, type CartLinkRequest } from "@/ext/commerce-kit/cart-link";
import { rememberPromoLink } from "@/ext/commerce-kit/promo-link";
import { readCart, replaceCart, type CartItem } from "./cart-store";
import { planIntake, skippedText, type CartItemsReply } from "./cart-link-intake";

// 購物車連結:/shop/cart?add=<商品>:2,<商品>:1&promo=代碼。
//
// 購物車頁是存起來的公開頁,每個訪客拿到同一份 HTML,所以網址在瀏覽器裡讀,伺服器渲染時不看它。沒有 ?add=
// 的訪客什麼都不多問。名稱與價格問 GET cart-items(連結上沒有價格);購物車已經有別的東西就先問要不要換。
// 處理完把 add、promo 從網址拿掉,重新整理不會再放一次;還沒回答、或連不上時網址留著,重新整理再來一次。

const ITEMS_URL = "/api/ext/shop/cart-items";
const PANEL = "mb-6 flex flex-col gap-3 rounded-[12px] bg-black/[0.03] px-4 py-3.5 text-[14px] leading-relaxed text-black/75";
const PRIMARY = "inline-flex min-h-10 items-center justify-center rounded-[10px] bg-black px-4 text-[14px] font-medium text-white hover:bg-black/85";
const QUIET = "inline-flex min-h-10 items-center justify-center rounded-[10px] px-4 text-[14px] text-black/70 shadow-[inset_0_0_0_1px_rgba(0,0,0,0.14)] hover:bg-black/[0.04]";

type State =
  | { step: "idle" }
  | { step: "loading" }
  | { step: "ask"; items: CartItem[]; skipped: number }
  | { step: "done"; text: string; skipped: number }
  | { step: "failed"; text: string };

const failedText = (t: Say) => t("We could not load the items in this link. Please try again.", "沒有讀到連結裡的商品，請再試一次。");
const busyText = (t: Say) => t("This link was opened too many times. Please try again in a few minutes.", "開啟太多次了，請過幾分鐘再試。");
const noStorageText = (t: Say) => t("This browser does not let the site store data, so nothing can be added to the cart.", "這個瀏覽器不讓網站存資料，沒辦法放進購物車。");

// state 給 null:Next 才會跟著記住新網址,之後重新整理資料時不會把舊的查詢字串放回來。
function cleanUrl(): void {
  window.history.replaceState(null, "", withoutCartLink(window.location.href));
}

function fill(items: CartItem[], skipped: number, t: Say): State {
  try {
    replaceCart(items);
  } catch {
    return { step: "failed", text: noStorageText(t) };
  }
  cleanUrl();
  return { step: "done", text: t("The items in the link are in your cart.", "已放進連結裡的商品。"), skipped };
}

/** 問伺服器連結裡的商品。只讀,不動購物車。 */
async function askItems(link: CartLinkRequest): Promise<CartItemsReply | null> {
  if (link.items.length === 0) return { ok: true, items: [], missing: [] };
  const ids = link.items.map((item) => item.productId).join(",");
  try {
    const res = await fetch(`${ITEMS_URL}?ids=${encodeURIComponent(ids)}`, { cache: "no-store" });
    return (await res.json()) as CartItemsReply;
  } catch {
    return null;
  }
}

/** 照伺服器回的做:放進去、先問、或說沒有東西可放。 */
function settle(link: CartLinkRequest, reply: CartItemsReply | null, t: Say): State {
  if (!reply) return { step: "failed", text: failedText(t) };
  if (!reply.ok) return { step: "failed", text: reply.error === "rate_limited" ? busyText(t) : failedText(t) };
  const plan = planIntake(link, reply.items, readCart());
  if (plan.kind === "ask") return { step: "ask", items: plan.items, skipped: plan.skipped };
  if (plan.kind === "fill") return fill(plan.items, plan.skipped, t);
  cleanUrl();
  return { step: "done", text: plan.skipped > 0 ? "" : t("There are no items in this link.", "這個連結裡沒有商品。"), skipped: plan.skipped };
}

export function CartLinkIntake() {
  const t = useSay();
  const [state, setState] = useState<State>({ step: "idle" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const link = parseCartLink(window.location.search);
    if (!link) return;
    // 優惠碼平常由 PromoLinkCapture 記;這裡先記一次,不靠它比「把 promo 從網址拿掉」早跑。
    rememberPromoLink(window.location.href);
    let live = true;
    // 頁面已經換掉(或開發模式重跑的 effect)的那一次,什麼都不動。
    Promise.resolve()
      .then(() => {
        if (!live) return null;
        setState({ step: "loading" });
        return askItems(link);
      })
      .then((reply) => { if (live) setState(settle(link, reply, t)); });
    return () => { live = false; };
  }, [attempt, t]);

  if (state.step === "idle") return null;
  if (state.step === "loading") return <p role="status" className={PANEL}>{t("Adding the items in the link…", "正在放進連結裡的商品…")}</p>;
  if (state.step === "failed") {
    return (
      <div role="alert" className={PANEL}>
        <p>{state.text}</p>
        <button type="button" className={`${QUIET} self-start`} onClick={() => setAttempt((n) => n + 1)}>{t("Try again", "再試一次")}</button>
      </div>
    );
  }
  const skipped = skippedText(state.skipped, t);
  if (state.step === "done") {
    return (
      <div role="status" className={PANEL}>
        {state.text ? <p>{state.text}</p> : null}
        {skipped ? <p>{skipped}</p> : null}
      </div>
    );
  }
  return (
    <section aria-label={t("Cart link", "購物車連結")} className={PANEL}>
      <p className="font-medium text-black/85">{t("Your cart already has items. Replace them with the ones in this link?", "購物車裡已經有商品，要換成連結裡的這些嗎？")}</p>
      <ul className="flex flex-col gap-1">
        {state.items.map((item) => (
          <li key={item.productId} className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 [overflow-wrap:anywhere]">{item.name} × {item.qty}</span>
            <span className="shrink-0 tabular-nums"><MoneyText amount={item.unitPrice * item.qty} /></span>
          </li>
        ))}
      </ul>
      {skipped ? <p>{skipped}</p> : null}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={PRIMARY} onClick={() => setState(fill(state.items, state.skipped, t))}>{t("Use these items", "換成這些商品")}</button>
        <button type="button" className={QUIET} onClick={() => { cleanUrl(); setState({ step: "idle" }); }}>{t("Keep my cart", "保留原本的購物車")}</button>
      </div>
    </section>
  );
}
