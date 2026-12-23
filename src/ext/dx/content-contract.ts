import { sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { contents } from "@/lib/schema";
import type { LocalizedString } from "@/lib/i18n/localized";
import type {
  DeclarativeContentType,
  DeclarativeField,
  DeclarativeManifest,
} from "./manifest";
import { submissionTypeNames } from "./submission";

// 更新宣告式插件之前,比對新舊兩版的內容型別:哪些改動會讓已經存在的內容看不到、存不回去,
// 各影響幾筆。安裝路由(api/registry/install)有影響就先擋下、列給管理員看,確認過這一份清單
// (帶回它的 hash)才裝 —— 同 scripts 的核准。
//
// 只列真的有內容受影響的:沒有內容用到的欄位拿掉、新增選填欄位、放寬限制,都不會打斷更新。
// 「會怎樣」照 content-provider 的規則:
//   - 型別拿掉:整批內容在後台與前台都找不到(列還在資料庫)。
//   - 最外層欄位拿掉:值留在資料裡但看不到。巢狀欄位(group / repeater / blocks 裡)拿掉:
//     那一筆下次儲存時值就不見了(validateFieldSet 不留沒宣告的 key)。
//   - 其餘(換型別、少了選項、少了 block、降低上限、變成必填):那一筆要改過才存得回去。

export type ContentChangeKind =
  | "type_removed"
  | "field_removed"
  | "field_type_changed"
  | "options_removed"
  | "block_removed"
  | "limit_lowered"
  | "field_required";

export interface ContentChange {
  kind: ContentChangeKind;
  /** content type 的 local name 與名稱。 */
  type: string;
  typeLabel?: LocalizedString;
  /** 欄位的位置,例如 "ingredients.unit";blocks 裡的是 "sections.hero.title"。 */
  path?: string;
  /** path 每一段的名稱(沒寫 label 的用 key)。 */
  labels?: LocalizedString[];
  /** 在 group / repeater / blocks 裡面。 */
  nested?: boolean;
  /** field_type_changed。 */
  from?: string;
  to?: string;
  /** options_removed:拿掉的選項。 */
  options?: string[];
  /** limit_lowered:新的上限。 */
  max?: number;
  /** 受影響的內容筆數(每個語言、草稿都算)。 */
  entries: number;
}

type Candidate = { change: Omit<ContentChange, "entries">; affected: SQL };

/** 一個值在 data 裡的位置。`some` 把「這個值符合條件」變成「這一筆內容符合條件」。 */
interface Place {
  keys: string[];
  labels: LocalizedString[];
  some: (test: (path: SQL) => SQL) => SQL;
}

const DATA = sql.raw("d");
const typeOf = (path: SQL) => sql`coalesce(json_type(${DATA}, ${path}), 'null')`;
const valueOf = (path: SQL) => sql`json_extract(${DATA}, ${path})`;
// JS 的 trim() 會去掉的常見空白(含全形)。
const isBlank = (path: SQL) => sql`trim(${valueOf(path)}, char(32, 9, 10, 13, 160, 12288)) = ''`;
const EMPTY_OBJECTS = JSON.stringify([
  "{}",
  '{"type":"doc","content":[]}',
  '{"type":"doc","content":[{"type":"paragraph"}]}',
]);

/** 有東西可以失去。 */
const isFilled = (path: SQL) => sql`CASE ${typeOf(path)}
  WHEN 'null' THEN 0
  WHEN 'text' THEN NOT (${isBlank(path)})
  WHEN 'array' THEN json_array_length(${DATA}, ${path}) > 0
  WHEN 'object' THEN ${valueOf(path)} NOT IN (SELECT value FROM json_each(${EMPTY_OBJECTS}))
  ELSE 1 END`;

/** content-provider 對必填欄位會回 "required" 的值。 */
const isMissing = (field: DeclarativeField) => (path: SQL) => sql`CASE ${typeOf(path)}
  WHEN 'null' THEN 1
  WHEN 'text' THEN ${isBlank(path)}
  WHEN 'array' THEN ${field.type === "gallery" ? sql`json_array_length(${DATA}, ${path}) = 0` : sql`0`}
  ELSE 0 END`;

const isOneOf = (options: readonly string[]) => (path: SQL) =>
  sql`(${typeOf(path)} = 'text' AND ${valueOf(path)} IN (SELECT value FROM json_each(${JSON.stringify(options)})))`;
const isNotOneOf = (options: readonly string[]) => (path: SQL) =>
  sql`(${isFilled(path)} AND NOT ${isOneOf(options)(path)})`;
const isLongerThan = (max: number) => (path: SQL) =>
  sql`(${typeOf(path)} = 'array' AND json_array_length(${DATA}, ${path}) > ${max})`;

const labelOf = (item: { label?: LocalizedString }, key: string): LocalizedString => item.label ?? key;

function topLevel(field: DeclarativeField): Place {
  return {
    keys: [field.key],
    labels: [labelOf(field, field.key)],
    some: (test) => test(sql`${`$.${field.key}`}`),
  };
}

function inGroup(parent: DeclarativeField, field: DeclarativeField): Place {
  const group = `$.${parent.key}`;
  return {
    keys: [parent.key, field.key],
    labels: [labelOf(parent, parent.key), labelOf(field, field.key)],
    some: (test) => sql`(${typeOf(sql`${group}`)} = 'object' AND ${test(sql`${`${group}.${field.key}`}`)})`,
  };
}

/** repeater 的每一列,或 blocks 裡指定的那一種。元素不是物件時路徑讀不到東西,不會出錯。 */
function inRows(parent: DeclarativeField, field: DeclarativeField, block?: { name: string; label?: LocalizedString }): Place {
  return {
    keys: [parent.key, ...(block ? [block.name] : []), field.key],
    labels: [
      labelOf(parent, parent.key),
      ...(block ? [labelOf(block, block.name)] : []),
      labelOf(field, field.key),
    ],
    some: (test) =>
      sql`EXISTS (SELECT 1 FROM json_each(${DATA}, ${`$.${parent.key}`}) AS item WHERE item.type = 'object'${
        block ? sql` AND json_extract(${DATA}, item.fullkey || '.block') = ${block.name}` : sql``
      } AND ${test(sql`(item.fullkey || ${`.${field.key}`})`)})`,
  };
}

/** 型別的名稱;關聯換了對象,等於換了型別。 */
const typeName = (field: DeclarativeField) => (field.to ? `${field.type} → ${field.to}` : field.type);

const PLAIN_TEXT = new Set(["text", "slug", "select"]);
/** 存的都是字串,而且新的型別收得下(richtext 會把舊字串當成一段文字)。 */
const keepsText = (from: DeclarativeField, to: DeclarativeField) =>
  PLAIN_TEXT.has(from.type) && (to.type === "text" || to.type === "slug" || to.type === "richtext");

function compareFields(
  previous: readonly DeclarativeField[],
  next: readonly DeclarativeField[],
  place: (field: DeclarativeField) => Place,
  /** 內容還會再被存檔(收件匣的訊息不會,變嚴的規則影響不到它)。 */
  editable: boolean,
  add: (change: Omit<Candidate["change"], "type" | "typeLabel">, affected: SQL) => void,
): void {
  const nextByKey = new Map(next.map((field) => [field.key, field]));
  const previousByKey = new Map(previous.map((field) => [field.key, field]));
  const at = (field: DeclarativeField) => {
    const where = place(field);
    return {
      some: where.some,
      info: {
        path: where.keys.join("."),
        labels: where.labels,
        ...(where.keys.length > 1 ? { nested: true } : {}),
      },
    };
  };

  for (const field of previous) {
    const after = nextByKey.get(field.key);
    const { some, info } = at(field);
    if (!after) {
      add({ kind: "field_removed", ...info }, some(isFilled));
      continue;
    }
    if (typeName(field) !== typeName(after)) {
      if (keepsText(field, after)) continue;
      const toSelect = after.type === "select" && PLAIN_TEXT.has(field.type);
      if (toSelect && !editable) continue;
      add(
        { kind: "field_type_changed", ...info, from: typeName(field), to: typeName(after) },
        some(toSelect ? isNotOneOf(after.options ?? []) : isFilled),
      );
      continue;
    }
    if (editable && field.type === "select") {
      const removed = (field.options ?? []).filter((option) => !(after.options ?? []).includes(option));
      if (removed.length > 0) add({ kind: "options_removed", ...info, options: removed }, some(isOneOf(removed)));
    }
    if (editable && after.max !== undefined && after.max < (field.max ?? Infinity)) {
      add({ kind: "limit_lowered", ...info, max: after.max }, some(isLongerThan(after.max)));
    }
    if (field.type === "group") {
      compareFields(field.fields ?? [], after.fields ?? [], (sub) => inGroup(field, sub), editable, add);
    } else if (field.type === "repeater") {
      compareFields(field.fields ?? [], after.fields ?? [], (sub) => inRows(field, sub), editable, add);
    } else if (field.type === "blocks") {
      for (const block of field.blocks ?? []) {
        const nextBlock = after.blocks?.find((b) => b.name === block.name);
        if (nextBlock) {
          compareFields(block.fields, nextBlock.fields, (sub) => inRows(field, sub, block), editable, add);
          continue;
        }
        add(
          {
            kind: "block_removed",
            path: `${info.path}.${block.name}`,
            labels: [...info.labels, labelOf(block, block.name)],
            nested: true,
          },
          sql`EXISTS (SELECT 1 FROM json_each(${DATA}, ${`$.${field.key}`}) AS item WHERE json_extract(${DATA}, item.fullkey || '.block') = ${block.name})`,
        );
      }
    }
  }

  if (!editable) return;
  for (const field of next) {
    if (!field.required) continue;
    const before = previousByKey.get(field.key);
    // 換了型別的已經列過:同一個欄位講一次就好。
    if (before?.required || (before && typeName(before) !== typeName(field) && !keepsText(before, field))) continue;
    const { some, info } = at(field);
    add({ kind: "field_required", ...info }, some(isMissing(field)));
  }
}

function candidates(previous: DeclarativeManifest, next: DeclarativeManifest): Map<string, Candidate[]> {
  const nextTypes = new Map<string, DeclarativeContentType>((next.contentTypes ?? []).map((ct) => [ct.name, ct]));
  const inboxes = submissionTypeNames(next);
  const byType = new Map<string, Candidate[]>();
  for (const ct of previous.contentTypes ?? []) {
    const list: Candidate[] = [];
    const type = { type: ct.name, ...(ct.label !== undefined ? { typeLabel: ct.label } : {}) };
    const after = nextTypes.get(ct.name);
    if (!after) {
      list.push({ change: { kind: "type_removed", ...type }, affected: sql`1` });
    } else {
      compareFields(ct.fields, after.fields, topLevel, !inboxes.has(ct.name), (change, affected) =>
        list.push({ change: { ...change, ...type }, affected }),
      );
    }
    if (list.length > 0) byType.set(ct.name, list);
  }
  return byType;
}

// D1 一個查詢最多 100 個參數;一項最多用到十幾個。
const CHANGES_PER_QUERY = 5;

/** 新版會影響到的既有內容,一項一列;空的 = 可以直接更新。 */
export async function contentContractChanges(
  previous: DeclarativeManifest,
  next: DeclarativeManifest,
): Promise<ContentChange[]> {
  const changes: ContentChange[] = [];
  for (const [name, list] of candidates(previous, next)) {
    for (let start = 0; start < list.length; start += CHANGES_PER_QUERY) {
      const part = list.slice(start, start + CHANGES_PER_QUERY);
      const columns = part.map((c, i) => sql`sum(${c.affected}) AS ${sql.raw(`c${i}`)}`);
      const row = await db().get<Record<string, number | null> | undefined>(
        sql`SELECT ${sql.join(columns, sql`, `)} FROM (
          SELECT CASE WHEN json_valid(${contents.data}) THEN ${contents.data} ELSE '{}' END AS d
          FROM ${contents} WHERE ${contents.type} = ${`${previous.id}.${name}`}
        )`,
      );
      part.forEach((c, i) => {
        const entries = row?.[`c${i}`] ?? 0;
        if (entries > 0) changes.push({ ...c.change, entries });
      });
    }
  }
  return changes;
}

/** 確認畫面看過的那一份清單的 hash(SHA-256,hex)。筆數也算:變多了要再看一次。 */
export async function hashContentChanges(changes: readonly ContentChange[]): Promise<string> {
  const canonical = JSON.stringify(
    changes.map((c) => [c.kind, c.type, c.path ?? null, c.from ?? null, c.to ?? null, c.options ?? [], c.max ?? null, c.entries]),
  );
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
