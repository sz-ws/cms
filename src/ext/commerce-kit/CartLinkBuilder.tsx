"use client";

import { useState, useSyncExternalStore } from "react";
import { useAdminPageTitle } from "@/components/admin/admin-titles";
import { useSiteCurrency } from "@/components/CurrencyProvider";
import { useT } from "@/lib/i18n/I18nProvider";
import type { CartProduct } from "./cart-items";
import { CART_LINK_MAX_ITEMS, CART_LINK_MAX_QTY, cartLink } from "./cart-link";
import { CopyButton } from "./CopyButton";
import { normalizePromoCode, PROMO_CODE_RE } from "./promo-code";
import { cls, money } from "./returns-ui";

// 後台:挑商品與數量,組一條購物車連結(cart-link.ts)。什麼都不存,關掉就沒了。

const CARD =
  "rounded-[14px] admin:rounded-[calc(14px*var(--admin-radius-scale,1))] bg-white admin:bg-surface px-5 py-5 shadow-[0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04)] admin:shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04))]";
const COPY =
  "inline-flex h-10 shrink-0 items-center justify-center rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] bg-black admin:bg-ink px-4 text-[13px] font-medium text-white transition-colors duration-150 hover:bg-black/85 admin:hover:bg-ink/85 disabled:opacity-40";
const SMALL =
  "inline-flex h-8 shrink-0 items-center rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] px-2.5 text-[12.5px] font-medium text-black/70 admin:text-ink/70 shadow-[inset_0_0_0_1px_rgba(0,0,0,0.12)] transition-colors duration-150 hover:bg-black/[0.04] admin:hover:bg-ink/[0.04] disabled:opacity-40";

const noChange = () => () => {};

export function CartLinkBuilder({
  products,
  limited,
  origin,
}: {
  products: readonly CartProduct[];
  /** 商品太多,沒有全部列出來。 */
  limited: boolean;
  /** 分享連結的開頭(網站網址);沒設定就用現在這個網址。 */
  origin: string;
}) {
  const t = useT();
  const currency = useSiteCurrency();
  const title = useAdminPageTitle(t("cartLink.title"));
  const here = useSyncExternalStore(noChange, () => window.location.origin, () => "");
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<readonly { product: CartProduct; qty: number }[]>([]);
  const [promo, setPromo] = useState("");

  const needle = query.trim().toLowerCase();
  const shown = needle ? products.filter((product) => product.name.toLowerCase().includes(needle)) : products;
  const full = picked.length >= CART_LINK_MAX_ITEMS;
  const promoOk = !promo.trim() || PROMO_CODE_RE.test(normalizePromoCode(promo));
  const link = cartLink(
    picked.map(({ product, qty }) => ({ productId: product.productId, qty })),
    { origin: origin || here, promo },
  );
  const setQty = (productId: string, qty: number) =>
    setPicked((prev) => prev.map((row) => (row.product.productId === productId ? { ...row, qty } : row)));

  return (
    <div className="flex max-w-5xl flex-col gap-5 text-black/85 admin:text-ink/85">
      <header>
        <h1 className="text-[22px] font-semibold tracking-[-0.02em]">{title}</h1>
        <p className="mt-1 max-w-2xl text-[13.5px] leading-relaxed text-black/55 admin:text-ink/55">{t("cartLink.intro")}</p>
      </header>
      {products.length === 0 ? (
        <p className={cls.notice}>{t("cartLink.noProducts")}</p>
      ) : (
        <div className="grid items-start gap-5 lg:grid-cols-2">
          <section className={`${CARD} flex min-w-0 flex-col gap-3`}>
            <label className={cls.label}>
              {t("cartLink.products")}
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("cartLink.search")} className={cls.field} />
            </label>
            {shown.length === 0 ? <p className={cls.hint}>{t("cartLink.none")}</p> : null}
            <ul className="max-h-[26rem] divide-y divide-black/[0.06] admin:divide-ink/[0.06] overflow-y-auto">
              {shown.map((product) => {
                const inLink = picked.some((row) => row.product.productId === product.productId);
                return (
                  <li key={product.productId} className="flex items-center justify-between gap-3 py-2 pr-1">
                    <span className="min-w-0 text-[13.5px] [overflow-wrap:anywhere]">
                      {product.name}
                      <span className="block text-[12px] tabular-nums text-black/45 admin:text-ink/45">{money(product.unitPrice, currency)}</span>
                    </span>
                    <button
                      type="button"
                      disabled={inLink || full}
                      aria-label={inLink ? undefined : t("cartLink.addNamed", { name: product.name })}
                      onClick={() => setPicked((prev) => [...prev, { product, qty: 1 }])}
                      className={SMALL}
                    >
                      {inLink ? t("cartLink.added") : t("cartLink.add")}
                    </button>
                  </li>
                );
              })}
            </ul>
            {limited ? <p className={cls.hint}>{t("cartLink.limited", { count: products.length })}</p> : null}
          </section>

          <section className={`${CARD} flex min-w-0 flex-col gap-4`}>
            <div className="flex flex-col gap-1">
              <h2 className="text-[13px] font-medium text-black/55 admin:text-ink/55">{t("cartLink.inLink")}</h2>
              {picked.length === 0 ? (
                <p className={cls.hint}>{t("cartLink.emptyLink")}</p>
              ) : (
                <ul className="divide-y divide-black/[0.06] admin:divide-ink/[0.06]">
                  {picked.map(({ product, qty }) => (
                    <li key={product.productId} className="flex items-center gap-2 py-2">
                      <span className="min-w-0 flex-1 text-[13.5px] [overflow-wrap:anywhere]">{product.name}</span>
                      <span className="w-[4.5rem] shrink-0">
                        <input
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={CART_LINK_MAX_QTY}
                          value={qty || ""}
                          onChange={(e) => setQty(product.productId, Math.min(Math.max(Math.floor(Number(e.target.value)) || 0, 0), CART_LINK_MAX_QTY))}
                          onBlur={() => { if (qty < 1) setQty(product.productId, 1); }}
                          aria-label={t("cartLink.qty", { name: product.name })}
                          className={`${cls.field} tabular-nums`}
                        />
                      </span>
                      <button
                        type="button"
                        aria-label={t("cartLink.removeNamed", { name: product.name })}
                        onClick={() => setPicked((prev) => prev.filter((row) => row.product.productId !== product.productId))}
                        className={SMALL}
                      >
                        {t("cartLink.remove")}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {full ? <p className={cls.hint}>{t("cartLink.full", { count: CART_LINK_MAX_ITEMS })}</p> : null}
            </div>
            {picked.length > 0 ? (
              <p className="flex justify-between gap-3 text-[13px] text-black/55 admin:text-ink/55">
                {t("cartLink.subtotal")}
                <span className="tabular-nums">{money(picked.reduce((sum, { product, qty }) => sum + product.unitPrice * qty, 0), currency)}</span>
              </p>
            ) : null}
            <label className={cls.label}>
              {t("cartLink.promo")}
              <input value={promo} onChange={(e) => setPromo(e.target.value)} maxLength={40} autoComplete="off" aria-invalid={!promoOk} className={`${cls.field} uppercase`} />
              {promoOk ? null : <span className="text-[12px] text-red-700">{t("cartLink.promoInvalid")}</span>}
            </label>
            <div className="flex items-end gap-2">
              <label className={`${cls.label} min-w-0 flex-1`}>
                {t("cartLink.link")}
                <input readOnly value={picked.length > 0 ? link : ""} onFocus={(e) => e.target.select()} className={`${cls.field} font-mono text-[12.5px]`} />
              </label>
              <CopyButton value={link} label={t("cartLink.link")} disabled={picked.length === 0 || picked.some((row) => row.qty < 1) || !promoOk} className={COPY} />
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
