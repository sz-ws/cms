import type { Promo } from "./promo";
import type { Locale } from "@/lib/i18n";
import { say, type Say } from "@/lib/i18n/localized";

// commerce-kit:一個優惠碼的效果寫成一句話(後台列表,以及別的插件要列出優惠碼時)。沒有 React。

/** 打折的說法:折 10% = 打 9 折,折 15% = 打 85 折(店家和客人都這樣講)。 */
function percentEffect(percentOff: number, t: Say): string {
  if (percentOff >= 100) return t("100% off", "全額折抵");
  const rest = Math.round((100 - percentOff) * 100) / 100;
  return t(`${percentOff}% off`, `打 ${rest % 10 === 0 ? rest / 10 : rest} 折`);
}

/** 打 9 折、折抵 NT$100、免運(英文是 10% off…;locale 沒給是中文)。money:把金額寫成站台貨幣的函式(例如 formatMoney 配 useSiteCurrency)。 */
export function promoEffect(
  promo: Pick<Promo, "type" | "value">,
  money: (amount: number) => string,
  locale: Locale = "zh-Hant",
): string {
  const t = say(locale);
  if (promo.type === "percent") return percentEffect(promo.value, t);
  if (promo.type === "flat") return t(`${money(promo.value)} off`, `折抵 ${money(promo.value)}`);
  return t("Free shipping", "免運");
}
