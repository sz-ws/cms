import type { Locale } from "@/lib/i18n";
import { say, type Say } from "@/lib/i18n/localized";
import { getLocale } from "@/lib/i18n/server";

// commerce-kit:API 回給客人與店家的句子、寫進訂單附註的字,用網站語言(core.locale)。

/** 讀不到設定時是中文:收款與改訂單狀態不能因為一句附註的語言失敗。 */
export async function siteLocale(): Promise<Locale> {
  try {
    return await getLocale();
  } catch {
    return "zh-Hant";
  }
}

export async function siteSay(): Promise<Say> {
  return say(await siteLocale());
}
