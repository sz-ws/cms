import type { Locale } from "./index";

// 還沒有任何設定的時候(第一次打開 /setup),照瀏覽器的 Accept-Language 決定用哪個語言。
// 照順序找第一個有翻譯的;中文只有繁體一份,簡體的瀏覽器也給它,總比英文好懂。都沒有就英文。
export function localeFromAcceptLanguage(header: string | null | undefined): Locale {
  const wanted = (header ?? "")
    .split(",")
    .map((part, index) => {
      const [tag = "", ...params] = part.trim().toLowerCase().split(";");
      const q = Number(params.find((p) => p.trim().startsWith("q="))?.trim().slice(2) ?? 1);
      return { tag, q: Number.isFinite(q) ? q : 0, index };
    })
    .filter(({ q }) => q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);
  for (const { tag } of wanted) {
    if (/^zh(-|$)/.test(tag)) return "zh-Hant";
    if (/^en(-|$)/.test(tag)) return "en";
  }
  return "en";
}
