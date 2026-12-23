import { say, type Say } from "@/lib/i18n/localized";
import { getSiteLocale } from "@/lib/i18n/server";

// commerce-kit:API 回給客人與店家的句子、寫進訂單附註的字,用網站語言(getSiteLocale)。

export { getSiteLocale as siteLocale };

export async function siteSay(): Promise<Say> {
  return say(await getSiteLocale());
}
