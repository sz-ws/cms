import type { Locale } from "./index";

export { getMessages, type MessageKey, type Locale } from "./index";

export async function getLocale(): Promise<Locale> {
  const { getSetting } = await import("@/lib/settings");
  const locale = await getSetting<string>("core.locale", "en");
  if (locale === "zh-Hant") return "zh-Hant";
  return "en";
}

/**
 * 訪客看到的、兩種語言寫在一起的文字(say / useSay:購物車、結帳、付款結果)用哪一種。
 * 選過 core.locale 就照它;**從沒選過是中文**,不是 getLocale() 的英文:這些頁面以前只有中文,升級不該讓
 * 開著的店忽然換語言。新網站在安裝時就會存一個。讀不到設定時也是中文:收款不能因為一句話的語言失敗。
 */
export async function getSiteLocale(): Promise<Locale> {
  const { getSetting } = await import("@/lib/settings");
  const chosen = await getSetting<string>("core.locale", "").catch(() => "");
  return chosen === "en" ? "en" : "zh-Hant";
}
