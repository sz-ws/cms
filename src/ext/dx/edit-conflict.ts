import type { DeclarativeField } from "./manifest";
import { sameFieldValues } from "./views/form-dirty";
import { richtextToPlainText } from "./fields/richtext-schema";

// 兩個人(或同一個人的兩個分頁)同時編輯一筆內容。server 與兩個編輯器(views/FormView、
// extensions/blog/layout)共用的契約與純函式。
//
// 流程:編輯器記著載入時的 updatedAt,存檔時放在 ENTRY_VERSION_HEADER;資料庫裡已經是別的
// 值就回 409,body 帶著目前那一份。沒帶 header 的呼叫(API、批次列、AI 工具)照舊直接寫入。
// 版本走 header 而不是 body:body 裡沒宣告的 key 會原樣存進 data。

export const ENTRY_VERSION_HEADER = "x-entry-version";

/** 目前存著的那一份:409 的 `entry`,也是 AdminFormSurface 給表單的初始值。 */
export interface StoredEntry {
  data: Record<string, unknown>;
  status: "draft" | "published";
  publishAt: number | null;
  updatedAt: number | undefined;
  /** 最後存檔的人;不知道(排程發佈、版本歷史關掉)是 null。 */
  changedBy: string | null;
}

/** 409 的 body → 目前那一份;形狀不對 → null。 */
export function readConflict(body: unknown): StoredEntry | null {
  if (typeof body !== "object" || body === null) return null;
  const { error, entry } = body as { error?: unknown; entry?: Partial<StoredEntry> };
  if (error !== "edit_conflict" || !entry || typeof entry.updatedAt !== "number") return null;
  return {
    data: entry.data && typeof entry.data === "object" ? entry.data : {},
    status: entry.status === "published" ? "published" : "draft",
    publishAt: typeof entry.publishAt === "number" ? entry.publishAt : null,
    updatedAt: entry.updatedAt,
    changedBy: typeof entry.changedBy === "string" ? entry.changedBy : null,
  };
}

/** 編輯器裡的一份內容(欄位值是編輯器的形狀,不是存的形狀)。 */
export interface FormSnapshot {
  values: Record<string, unknown>;
  status: "draft" | "published";
  publishAt: number | null;
  extra: Record<string, unknown>;
}

/** 已發佈沒有排程;存檔時一律送 null,比較時也當成 null。 */
const scheduleOf = (s: FormSnapshot): number | null => (s.status === "published" ? null : s.publishAt);

export function sameSnapshot(a: FormSnapshot, b: FormSnapshot): boolean {
  return (
    a.status === b.status &&
    scheduleOf(a) === scheduleOf(b) &&
    sameFieldValues(a.values, b.values) &&
    sameFieldValues(a.extra, b.extra)
  );
}

export interface ConflictField {
  key: string;
  label: string;
  type: DeclarativeField["type"] | "status" | "schedule";
}

export interface ConflictRow extends ConflictField {
  theirs: unknown;
  mine: unknown;
}

const same = (a: unknown, b: unknown) => sameFieldValues({ v: a }, { v: b });

/**
 * 直接存下去會蓋掉對方哪些東西:對方改過(跟我載入的不同),而且跟我現在的不一樣。
 * 空陣列 = 沒有東西會被蓋掉,換上新的版本號再送一次就好,不必打擾人(對方改成跟我一樣、
 * 只是按了存檔、或那其實是我自己上一次沒收到回應的存檔)。
 *
 * `base` 是 null = 不知道我是從哪一份改起的(從本機副本復原的):跟我不同的都算。
 * `attempt` = 我上一次送出去、但沒收到回應的內容;跟它一樣的不是別人改的。
 */
export function conflictRows(
  fields: { values: readonly ConflictField[]; extra: readonly ConflictField[]; status: ConflictField; schedule: ConflictField },
  copies: { base: FormSnapshot | null; mine: FormSnapshot; theirs: FormSnapshot; attempt?: FormSnapshot | null },
): ConflictRow[] {
  const { base, mine, theirs, attempt } = copies;
  const rows: ConflictRow[] = [];
  const compare = (field: ConflictField, read: (s: FormSnapshot) => unknown) => {
    const value = read(theirs);
    if (base && same(value, read(base))) return;
    if (attempt && same(value, read(attempt))) return;
    if (same(value, read(mine))) return;
    rows.push({ ...field, theirs: value, mine: read(mine) });
  };
  for (const f of fields.values) compare(f, (s) => s.values[f.key]);
  for (const f of fields.extra) compare(f, (s) => s.extra[f.key]);
  compare(fields.status, (s) => s.status);
  compare(fields.schedule, scheduleOf);
  return rows;
}

const EXCERPT = 160;
const LEAD = 30;

/** 任意欄位值 → 一段純文字(內文攤平、清單列出來);空的是 ""。 */
export function plainValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "object") return String(value);
  if ((value as { type?: unknown }).type === "doc") return richtextToPlainText(value, Number.MAX_SAFE_INTEGER);
  const parts = Array.isArray(value) ? value : Object.values(value);
  return parts.map(plainValue).filter(Boolean).join(", ");
}

/**
 * 兩段文字各取看得到差異的那一截:長文章的不同可能在第三段,只印開頭的話兩邊看起來一樣。
 */
export function excerptPair(a: string, b: string): [string, string] {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const start = i > LEAD && Math.max(a.length, b.length) > EXCERPT ? i - LEAD : 0;
  const cut = (s: string) =>
    (start > 0 ? "…" : "") + s.slice(start, start + EXCERPT) + (s.length > start + EXCERPT ? "…" : "");
  return [cut(a), cut(b)];
}
