import type { ContentEntry, ContentProvider } from "../capabilities";
import { getMessages, format } from "@/lib/i18n/index";
import type { Locale } from "@/lib/i18n/index";
import type { DeclarativeContentType } from "./manifest";
import { pickTitleField } from "./views/field-utils";

// 複製一筆內容(列表的批次列與編輯頁;crud.ts 的 `<type>/:id/duplicate`)。一定是新的草稿:沒有
// 排程、沒有版本紀錄、不接在原本的翻譯上(自己一組)。

/** 複本要存的內容。標題加上「(copy)」,列表上才分得出哪一筆是新的。 */
export function duplicateData(
  ct: Pick<DeclarativeContentType, "fields" | "slugField">,
  source: Pick<ContentEntry, "data" | "locale">,
  locale: Locale,
): Record<string, unknown> {
  const data: Record<string, unknown> = { ...source.data };
  // data 裡可能留著存檔時送的 status / publishAt(provider 保留沒宣告的 key),不能帶過去。
  if (!ct.fields.some((f) => f.key === "status")) delete data.status;
  delete data.publishAt;

  const titleField = pickTitleField(ct.fields, ct.slugField);
  const title = titleField?.type === "text" ? data[titleField.key] : undefined;
  if (titleField && typeof title === "string" && title.trim() !== "") {
    data[titleField.key] = format(getMessages(locale)["collection.copyTitle"], { title: title.trim() });
  }
  // 手打的 slug 不帶:讓它跟著標題,改了標題網址就跟著改。必填的 slug 欄位才留一個不一樣的。
  const slug = data.slug;
  if (ct.fields.some((f) => f.key === "slug" && f.required) && typeof slug === "string" && slug !== "") {
    data.slug = `${slug}-copy`;
  } else {
    delete data.slug;
  }
  return { ...data, ...(source.locale ? { locale: source.locale } : {}) };
}

/** 複製一筆;不存在 → null。provider 要先 ensureType。 */
export async function duplicateEntry(
  provider: ContentProvider,
  type: string,
  ct: DeclarativeContentType,
  id: string,
  locale: Locale,
): Promise<ContentEntry | null> {
  const source = await provider.get(type, id);
  if (!source) return null;
  return provider.create(type, duplicateData(ct, source, locale));
}
