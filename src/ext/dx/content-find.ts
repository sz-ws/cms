import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { zonedTimeToMs } from "@/lib/datetime";
import { getSiteTimeZone } from "@/lib/datetime-server";
import type { ExtraFieldDef } from "@/lib/extra-fields";
import { contents } from "@/lib/schema";
import type { ContentEntry } from "../capabilities";
import type { DeclarativeContentType } from "./manifest";

// 找內容:給 AI 工具的 list 用。「還沒寫摘要的文章」要是一次查詢,不是把每一篇讀一遍。
//
// 為什麼不走 provider.query:那是插件也在用的公開介面,只認「等於」與「包含」。這裡多的條件
// (空的、日期範圍、關聯裡有誰、游標)只有這個工具需要,讀的是同一張表,跟 lib/search.ts、儀表板的
// 聚合一樣直接查。值一律參數化綁定;欄位名來自 manifest(FIELD_KEY_RE)與額外欄位的定義,也走綁定。

export const FILTERS_MAX = 8;
export const FILTER_OPS = ["empty", "not_empty", "equals", "contains", "from", "to"] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

export interface ContentFilter {
  field: string;
  is: FilterOp;
  value?: string | number | boolean;
}

export interface FindQuery {
  status?: "draft" | "published";
  locale?: string;
  filters?: readonly ContentFilter[];
  sort?: string;
  dir?: "asc" | "desc";
  page?: number;
  perPage: number;
  cursor?: string;
}

export interface FindResult {
  entries: ContentEntry[];
  total: number;
  /** 下一頁的游標;沒有更多了是 null。 */
  nextCursor: string | null;
}

/** 可以拿來篩的名字:宣告的欄位、額外欄位(`extra.<key>`)、slug 與兩個時間。 */
export function filterFields(ct: DeclarativeContentType, extras: readonly ExtraFieldDef[]): string[] {
  return [...new Set([
    ...ct.fields.map((f) => f.key),
    ...extras.map((def) => `extra.${def.key}`),
    "slug",
    "createdAt",
    "updatedAt",
  ])];
}

type ValueKind = "text" | "richtext" | "list" | "number" | "date" | "boolean" | "object";

interface Column {
  kind: ValueKind;
  /** 值本身。 */
  value: SQL;
  /** JSON 欄位的路徑;row 欄位沒有。 */
  path?: string;
}

// data 不是合法 JSON 的列當成空的:一筆壞資料不該讓整個列表查不出來。
const DATA = sql`CASE WHEN json_valid(${contents.data}) THEN ${contents.data} ELSE '{}' END`;
/** 去頭尾時算空白的字:空格、tab、換行、不換行空格、全形空格。 */
const BLANK = sql`char(32, 9, 10, 13, 160, 12288)`;

function kindOf(type: string): ValueKind {
  switch (type) {
    case "richtext":
      return "richtext";
    case "relations":
    case "gallery":
    case "repeater":
    case "blocks":
      return "list";
    case "number":
      return "number";
    case "date":
      return "date";
    case "boolean":
      return "boolean";
    case "group":
    case "json":
      return "object";
    default:
      return "text";
  }
}

function columnOf(ct: DeclarativeContentType, extras: readonly ExtraFieldDef[], name: string): Column {
  // 宣告的欄位先認:插件可以有自己的 slug 欄位。
  const field = ct.fields.find((f) => f.key === name);
  const extra = extras.find((def) => `extra.${def.key}` === name);
  if (field || extra) {
    const path = extra ? `$."extra"."${extra.key}"` : `$."${name}"`;
    return { kind: kindOf(field?.type ?? extra!.type), value: sql`json_extract(${DATA}, ${path})`, path };
  }
  if (name === "slug") return { kind: "text", value: sql`${contents.slug}` };
  if (name === "createdAt") return { kind: "date", value: sql`${contents.createdAt}` };
  if (name === "updatedAt") return { kind: "date", value: sql`${contents.updatedAt}` };
  throw new Error(`filters: there is no field "${name}". Fields: ${filterFields(ct, extras).join(", ")}`);
}

function isEmpty(column: Column): SQL {
  const { value, path } = column;
  const blank = sql`(${value} IS NULL OR trim(${value}, ${BLANK}) = '')`;
  if (!path) return blank;
  switch (column.kind) {
    case "list":
      return sql`(${value} IS NULL OR json_array_length(${DATA}, ${path}) = 0 OR ${value} = '')`;
    case "richtext":
      // 舊資料是純字串;文件裡一個字、一張圖、一條分隔線都沒有才算空(只有空段落也是空)。
      return sql`(CASE WHEN json_type(${DATA}, ${path}) = 'object' THEN NOT EXISTS (
        SELECT 1 FROM json_tree(${DATA}, ${path}) AS node
        WHERE (node.key = 'text' AND node.type = 'text' AND trim(node.value, ${BLANK}) <> '')
           OR (node.key = 'type' AND node.value IN ('image', 'horizontalRule'))
      ) ELSE ${blank} END)`;
    case "object":
      return sql`(${value} IS NULL OR ${value} IN ('', '{}', '[]'))`;
    case "number":
    case "date":
    case "boolean":
      return sql`(${value} IS NULL OR ${value} = '')`;
    default:
      return blank;
  }
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 日期 → [開始, 結束):只寫日期的是站台時區的那一整天。 */
function dayRange(value: string | number | boolean, timeZone: string, label: string): [number, number] {
  if (typeof value === "number") return [value, value + 1];
  const day = typeof value === "string" ? DAY.exec(value.trim()) : null;
  if (day) {
    const [year, month, date] = [Number(day[1]), Number(day[2]), Number(day[3])];
    const start = zonedTimeToMs({ year, month, day: date }, timeZone);
    if (month >= 1 && month <= 12 && date >= 1 && date <= 31) {
      return [start, zonedTimeToMs({ year, month, day: date + 1 }, timeZone)];
    }
  }
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw new Error(`${label}: give a date such as 2026-10-01`);
  return [ms, ms + 1];
}

function toNumber(value: string | number | boolean, label: string): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) throw new Error(`${label}: give a number`);
  return n;
}

const likePattern = (value: string) => `%${value.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

function condition(column: Column, filter: ContentFilter, timeZone: string): SQL {
  const label = `filters (${filter.field} ${filter.is})`;
  if (filter.is === "empty") return isEmpty(column);
  if (filter.is === "not_empty") return sql`NOT ${isEmpty(column)}`;
  const { value } = filter;
  if (value === undefined) throw new Error(`${label}: needs a value`);
  const { kind } = column;

  if (filter.is === "contains") {
    const pattern = likePattern(String(value));
    if (kind === "text") return sql`${column.value} LIKE ${pattern} ESCAPE '\\'`;
    if (kind === "richtext") {
      return sql`EXISTS (SELECT 1 FROM json_tree(${DATA}, ${column.path!}) AS node
        WHERE node.type = 'text' AND (node.key = 'text' OR node.fullkey = ${column.path!}) AND node.value LIKE ${pattern} ESCAPE '\\')`;
    }
    if (kind === "list") return listHas(column, String(value));
    throw new Error(`${label}: contains works on text and lists; use equals, from or to here`);
  }

  if (filter.is === "equals") {
    if (kind === "list") return listHas(column, String(value));
    if (kind === "boolean") {
      const wanted = value === true || value === 1 || value === "true";
      // 沒勾過的欄位不會存:沒有值就是 false。
      return sql`coalesce(${column.value}, 0) = ${wanted ? 1 : 0}`;
    }
    if (kind === "number") return sql`${column.value} = ${toNumber(value, label)}`;
    if (kind === "date") {
      const [start, end] = dayRange(value, timeZone, label);
      return sql`(${column.value} >= ${start} AND ${column.value} < ${end})`;
    }
    if (kind === "text") return sql`${column.value} = ${String(value)}`;
    throw new Error(`${label}: equals does not work on this field; use contains, empty or not_empty`);
  }

  if (kind !== "number" && kind !== "date") throw new Error(`${label}: from and to work on dates and numbers`);
  const present = sql`${column.value} IS NOT NULL AND ${column.value} <> ''`;
  if (kind === "number") {
    const n = toNumber(value, label);
    return filter.is === "from" ? sql`(${present} AND ${column.value} >= ${n})` : sql`(${present} AND ${column.value} <= ${n})`;
  }
  const [start, end] = dayRange(value, timeZone, label);
  return filter.is === "from"
    ? sql`(${present} AND ${column.value} >= ${start})`
    : sql`(${present} AND ${column.value} < ${end})`;
}

/** 清單裡有這一項(關聯的 id、相簿的 media key)。 */
function listHas(column: Column, value: string): SQL {
  return sql`(json_type(${DATA}, ${column.path!}) = 'array' AND EXISTS (
    SELECT 1 FROM json_each(${DATA}, ${column.path!}) AS item WHERE item.value = ${value}))`;
}

// ── 游標 ────────────────────────────────────────────────────────────────────
// 停在哪一筆:排序的值加上 id。用值不用第幾頁,中間有人新增或刪除也不會漏掉、不會重複。

interface CursorPosition {
  sort: string;
  dir: "asc" | "desc";
  value: string | number | null;
  id: string;
}

const encodeCursor = (position: CursorPosition): string =>
  btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify([position.sort, position.dir, position.value, position.id]))));

function decodeCursor(raw: string, sort: string, dir: "asc" | "desc"): CursorPosition {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(raw), (ch) => ch.charCodeAt(0))));
  } catch {
    parsed = null;
  }
  const [s, d, value, id] = Array.isArray(parsed) ? parsed : [];
  if (typeof id !== "string" || !(value === null || typeof value === "string" || typeof value === "number")) {
    throw new Error("invalid_cursor: pass nextCursor exactly as the previous list returned it");
  }
  if (s !== sort || d !== dir) throw new Error("invalid_cursor: keep the same sort and dir as the call that returned this cursor");
  return { sort, dir, value, id };
}

/** 排序用的值:文字只比前 200 個字,游標才不會跟著長文一起變長。 */
const sortValue = (value: SQL): SQL => sql`CASE WHEN typeof(${value}) = 'text' THEN substr(${value}, 1, 200) ELSE ${value} END`;

/** 排在這個位置之後的列。SQLite 把沒有值的排在最小。 */
function after(value: SQL, position: CursorPosition): SQL {
  const sameValue = sql`${contents.id} > ${position.id}`;
  if (position.value === null) {
    return position.dir === "asc"
      ? sql`(${value} IS NOT NULL OR ${sameValue})`
      : sql`(${value} IS NULL AND ${sameValue})`;
  }
  const tie = sql`(${value} = ${position.value} AND ${sameValue})`;
  return position.dir === "asc"
    ? sql`(${value} > ${position.value} OR ${tie})`
    : sql`(${value} < ${position.value} OR ${tie} OR ${value} IS NULL)`;
}

function parseData(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** contents 的一列 → ContentEntry(同 content-provider.ts 的 rowToEntry)。 */
export function entryFromRow(row: typeof contents.$inferSelect): ContentEntry {
  return {
    id: row.id,
    type: row.type,
    locale: row.locale,
    translationGroup: row.translationGroup,
    slug: row.slug,
    status: row.status === "published" ? "published" : "draft",
    data: parseData(row.data),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function findContent(
  type: string,
  ct: DeclarativeContentType,
  extras: readonly ExtraFieldDef[],
  query: FindQuery,
): Promise<FindResult> {
  const filters = query.filters ?? [];
  const timeZone = filters.length > 0 ? await getSiteTimeZone() : "";
  const where: SQL[] = [
    eq(contents.type, type),
    ...(query.status ? [eq(contents.status, query.status)] : []),
    ...(query.locale ? [eq(contents.locale, query.locale)] : []),
    ...filters.map((filter) => condition(columnOf(ct, extras, filter.field), filter, timeZone)),
  ];
  const sort = query.sort ?? "updatedAt";
  const dir = query.dir ?? "desc";
  const column = columnOf(ct, [], sort);
  const value = column.path ? sortValue(column.value) : column.value;
  const position = query.cursor ? decodeCursor(query.cursor, sort, dir) : null;

  const conn = db();
  // sorted_by 要有自己的名字:D1 的 batch 用欄位名對應結果,跟 updated_at 同名就會少一欄。
  const [rows, counted] = await conn.batch([
    conn
      .select({ row: contents, sortedBy: sql<string | number | null>`${value}`.as("sorted_by") })
      .from(contents)
      .where(and(...where, ...(position ? [after(value, position)] : [])))
      .orderBy(dir === "asc" ? asc(value) : desc(value), asc(contents.id))
      .limit(query.perPage + 1)
      .offset(position ? 0 : ((query.page ?? 1) - 1) * query.perPage),
    conn.select({ n: sql<number>`count(*)` }).from(contents).where(and(...where)),
  ]);
  const shown = rows.slice(0, query.perPage);
  const last = shown[shown.length - 1];
  return {
    entries: shown.map(({ row }) => entryFromRow(row)),
    total: counted[0]?.n ?? 0,
    nextCursor: rows.length > query.perPage && last ? encodeCursor({ sort, dir, value: last.sortedBy, id: last.row.id }) : null,
  };
}
