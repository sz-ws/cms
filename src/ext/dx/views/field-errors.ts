import type { getMessages } from "@/lib/i18n/index";

// 存檔被退回時,server 給每個欄位一個代碼(content-provider.ts 的 fail():"required"、
// "expected finite number"…)。那是給開發者看的;畫面上一律換成一句看得懂的話,原文留在網路回應裡。
export function fieldErrorText(code: string, m: ReturnType<typeof getMessages>): string {
  return m[code === "required" ? "extForm.public.requiredField" : "extForm.error.invalidValue"];
}
