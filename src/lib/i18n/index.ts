import { en } from "./en";
import { zhHant } from "./zh-hant";

// 不需要字典的 client 元件直接 import ./format:這個檔帶著兩份完整字典。
export { format } from "./format";

export type MessageKey = keyof typeof en;
export type Locale = "en" | "zh-Hant";

export function getMessages(locale: Locale): Record<MessageKey, string> {
  if (locale === "zh-Hant") {
    return { ...en, ...zhHant } as Record<MessageKey, string>;
  }
  return { ...en } as Record<MessageKey, string>;
}
