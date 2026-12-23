import { checkContent, type ContentProblemKind } from "./content-checks";
import type { DeclarativeContentType } from "./manifest";
import { richtextToPlainText } from "./fields/richtext-schema";
import { pickTitleField } from "./views/field-utils";

// 發佈前的檢查(編輯頁的 views/PublishCheck.tsx;crud.ts 的 `<type>/check`)。對表單上還沒存的內容
// 檢查:沒有標題、沒有描述、圖片沒有替代文字、站內連結連不到。連結與圖片的規則是助理也在用的
// content-checks.ts。只告訴人,從不擋發佈。

/** 當作「描述」的欄位:搜尋結果與分享時會用到的那一句。有好幾個時,有一個填了就好。 */
const DESCRIPTION_KEYS = ["excerpt", "summary", "description", "seoDescription", "metaDescription"];
/** 一次最多問幾張圖的替代文字。 */
const MAX_IMAGES = 25;
/** 最多列幾件事:再多就先修這些。 */
const MAX_FINDINGS = 20;

export interface PublishFinding {
  kind: "missing_title" | "missing_description" | ContentProblemKind;
  /** 哪個欄位(`body`、`rows[2].photo`)。 */
  field: string;
  /** 出問題的那個連結或圖片 key;沒填的欄位沒有。 */
  subject?: string;
}

const isBlank = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === "object" ? richtextToPlainText(value) : String(value)).trim() === "";

export async function checkBeforePublish(
  ct: Pick<DeclarativeContentType, "fields" | "slugField">,
  data: Record<string, unknown>,
): Promise<PublishFinding[]> {
  const findings: PublishFinding[] = [];
  const title = pickTitleField(ct.fields, ct.slugField);
  if (title?.type === "text" && isBlank(data[title.key])) findings.push({ kind: "missing_title", field: title.key });
  const descriptions = ct.fields.filter((f) => DESCRIPTION_KEYS.includes(f.key) && f.key !== title?.key);
  if (descriptions.length > 0 && descriptions.every((f) => isBlank(data[f.key]))) {
    findings.push({ kind: "missing_description", field: descriptions[0].key });
  }
  const [problems = []] = await checkContent([{ fields: ct.fields, data }], { maxImages: MAX_IMAGES });
  // 同一個連結或圖片在同一欄出現好幾次,說一次就好。
  const seen = new Set<string>();
  for (const { kind, field, subject } of problems) {
    const key = JSON.stringify([kind, field, subject]);
    if (!seen.has(key)) findings.push({ kind, field, subject });
    seen.add(key);
  }
  return findings.slice(0, MAX_FINDINGS);
}
