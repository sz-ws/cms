"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useOptionalLocale } from "@/lib/i18n/I18nProvider";
import type { Locale } from "@/lib/i18n";
import { say, type Say } from "@/lib/i18n/localized";

// client 端的網站語言(getSiteLocale:選過的 core.locale,沒選過是中文)。同時區(DateTimeProvider)與幣別(CurrencyProvider):root layout 讀一次包在
// 最外層。公開頁沒有 I18nProvider,也不該載入整份字典,所以公開頁的元件用這裡的 useSay() 把兩種語言寫在一起。

const SiteLocaleContext = createContext<Locale | null>(null);

export function SiteLocaleProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <SiteLocaleContext.Provider value={locale}>{children}</SiteLocaleContext.Provider>;
}

/** 現在的語言:後台語言(有 I18nProvider 時),否則網站語言。兩個都沒有時是中文(用它的元件原本只有中文)。 */
export function useSiteLocale(): Locale {
  const site = useContext(SiteLocaleContext);
  return useOptionalLocale() ?? site ?? "zh-Hant";
}

/** `const t = useSay()`,然後 `t("Subtotal", "小計")`。伺服器上用 `say(await getSiteLocale())`,後台頁用 `getLocale()`。 */
export function useSay(): Say {
  const locale = useSiteLocale();
  return useMemo(() => say(locale), [locale]);
}
