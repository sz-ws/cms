import { expect, it } from "vitest";
import { localeFromAcceptLanguage } from "../src/lib/i18n/accept-language";

// 第一次打開 /setup 時還沒有語言設定,照瀏覽器的 Accept-Language。
it("picks the first language the browser wants that we have", () => {
  expect(localeFromAcceptLanguage("zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7")).toBe("zh-Hant");
  expect(localeFromAcceptLanguage("en-US,en;q=0.9,zh-TW;q=0.8")).toBe("en");
  expect(localeFromAcceptLanguage("en;q=0.5, zh-Hant;q=0.9")).toBe("zh-Hant");
  expect(localeFromAcceptLanguage("ja,zh-CN;q=0.9,en;q=0.8")).toBe("zh-Hant");
  expect(localeFromAcceptLanguage("zh;q=0,fr")).toBe("en");
  expect(localeFromAcceptLanguage(null)).toBe("en");
});
