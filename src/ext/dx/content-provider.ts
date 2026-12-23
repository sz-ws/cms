import { nanoid } from "nanoid";
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { contents } from "@/lib/schema";
import type {
  ContentDeleteOptions,
  ContentEntry,
  ContentFieldDef,
  ContentProvider,
  ContentQuery,
  ContentRestoreResult,
  ContentTypeDef,
  ContentUpdateOptions,
} from "../capabilities";
import type { HookBus } from "../hooks";
import { isTiptapDoc, isValidRichtextDoc, normalizeRichtextImages, stringToDoc } from "./fields/richtext-schema";
import { GALLERY_MAX, isMediaKey } from "./media-key";
import { rowsWithTotal, totalsChanged } from "./content-totals";
import { slugify } from "./slug";
import { declareVisitorFacing, wrote } from "@/lib/visitor-facing";
import { indexContentEntry, removeContentIndex } from "@/lib/search";
import {
  DEFAULT_CONTENT_LOCALE,
  getDefaultContentLocale,
} from "@/lib/settings";
import { captureRevision, revisionKeep } from "@/lib/revisions";
import { deleteForGood, getTrashed, moveOutOfTrash, moveToTrash } from "@/lib/content-trash";

// core-v2 §2.4:default ContentProvider("core")over the `contents` table。
//
// 儲存模型:JSON document(免 runtime DDL)。data 欄位為 JSON 字串;filter/sort 走
// SQLite json_extract(data,'$.field')。stored data 內的未知 key 一律保留、不動
// (schema 演變 = manifest 更新;§2.4 明確要求保留 unknown key)。
//
// 日期表示法決策(spec 留白 —— 「ISO string or epoch number, pick one, document it」):
//   **date 欄位一律以 epoch 毫秒 number 儲存與驗證。** 理由:與核心其他 timestamp
//   (createdAt/updatedAt、posts.createdAt)一致,且 json_extract 排序對 number 為
//   數值序、對 ISO 字串為字典序——number 較不易誤排。表單層以 <input type="date"> 提供
//   yyyy-mm-dd,送出前轉為 epoch(見 FormView)。為相容性,validator 亦接受可解析為
//   有限數字的 ISO/日期字串並正規化為 epoch。

const PER_PAGE_CAP = 100;
const SLUG_UNIQUE_MAX = 50; // 唯一化嘗試上限(禁止無界迴圈)。
const GET_MANY_CHUNK = 90; // 加上 type 仍在 D1 一句 100 個綁定值之內。

// Phase E §3: DoS caps. repeater/blocks arrays were previously unbounded
// whenever a manifest omitted `max` (and a manifest-declared `max` was
// honored with no upper ceiling). DEFAULT_ARRAY_MAX applies when `max` is
// absent; ARRAY_MAX_CEILING bounds it even when a manifest declares an
// absurd value (e.g. max: 1e9) — see effectiveArrayMax().
const DEFAULT_ARRAY_MAX = 200;
const ARRAY_MAX_CEILING = 1000;

// json field: reject values that are too large or nest too deep to bound
// worst-case parse/serialize/storage cost of a single field.
const JSON_MAX_CHARS = 100_000;
const JSON_MAX_DEPTH = 20;

/** repeater/blocks effective cap: explicit `max` honored but never above the
 * hard ceiling; absent `max` falls back to the default. */
function effectiveArrayMax(max: number | undefined): number {
  return Math.min(max ?? DEFAULT_ARRAY_MAX, ARRAY_MAX_CEILING);
}

/** Recursion depth of a JSON value (arrays/objects only; scalars = 0). Used to
 * reject pathologically nested `json` field values before they're stored. */
function jsonDepth(value: unknown, depth = 0): number {
  if (depth > JSON_MAX_DEPTH) return depth; // early out; caller only checks > cap
  if (Array.isArray(value)) {
    let max = depth;
    for (const el of value) max = Math.max(max, jsonDepth(el, depth + 1));
    return max;
  }
  if (value !== null && typeof value === "object") {
    let max = depth;
    for (const v of Object.values(value as Record<string, unknown>))
      max = Math.max(max, jsonDepth(v, depth + 1));
    return max;
  }
  return depth;
}

/** filter 值若為 { contains: string } 形狀,回傳該字串;否則 null(走等值)。 */
function isContainsOp(value: unknown): string | null {
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "contains" in value &&
    typeof (value as { contains: unknown }).contains === "string"
  ) {
    return (value as { contains: string }).contains;
  }
  return null;
}

/** 跳脫 LIKE 的 % _ \ 特殊字元(搭配 ESCAPE '\')。 */
function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// ---- 每欄位 validator:回傳正規化後的值,或丟出可讀錯誤 ----

function fail(key: string, msg: string): never {
  throw new ContentValidationError(`field "${key}": ${msg}`, { [key]: msg });
}

/**
 * entry data 驗證失敗;呼叫端(CRUD route)轉為 400。
 *
 * `fields`(field key → message)讓呼叫端能把錯誤對應回表單上的個別欄位,而不只是
 * 顯示一句 generic 訊息。單一欄位失敗即 throw(見 validateData),故目前每個
 * instance 最多帶一組 key/message;仍用 Record 而非單一 pair,方便未來若改成
 * 蒐集多筆錯誤時不必動呼叫端的形狀。`message` 維持不變,供未攜帶 fields 的既有
 * throw 站台(如 update() 的 not-found)相容。
 */
export class ContentValidationError extends Error {
  readonly fields: Readonly<Record<string, string>>;

  constructor(message: string, fields: Record<string, string> = {}) {
    super(message);
    this.name = "ContentValidationError";
    this.fields = { ...fields };
  }
}

/** update() 帶了 expectedUpdatedAt,而那一筆已經被改過;什麼都沒寫。CRUD route 轉為 409。 */
export class ContentConflictError extends Error {
  constructor(type: string, id: string) {
    super(`entry "${id}" in "${type}" changed since it was loaded`);
    this.name = "ContentConflictError";
  }
}

function toEpoch(key: string, v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return fail(key, "expected a date (epoch ms number or ISO string)");
}

/**
 * Tier 2 v1.2:把一組 field defs 對一個 data 物件做「必填檢查 + 逐欄位型別驗證」,
 * 回傳正規化後的新物件(不可變)。這是 top-level validateData 與 nested group/repeater/
 * blocks 共用的核心。`pathPrefix` 用來組合巢狀錯誤路徑(例如 `key[2].subkey`)。
 *
 * 與 validateData 的差異:validateData 額外保留「未在 def 宣告的 unknown key」(§2.4);
 * nested 情境「不」保留 unknown key（結構欄位的形狀由 def 完全決定，避免藏髒資料）。
 */
export function validateFieldSet(
  fields: readonly ContentFieldDef[],
  data: Record<string, unknown>,
  pathPrefix: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const path = pathPrefix ? `${pathPrefix}.${field.key}` : field.key;
    const present = Object.prototype.hasOwnProperty.call(data, field.key);
    const value = data[field.key];
    const emptyString = typeof value === "string" && value.trim().length === 0;
    if (!present || value === undefined || value === null || emptyString) {
      if (field.required) fail(path, "required");
      continue; // 空值:略過(稀疏 document)。
    }
    out[field.key] = validateField(field, value, path);
  }
  return out;
}

/**
 * validateField:單一欄位驗證。`path` 為此欄位在整份 data 的路徑（供巢狀錯誤定位，
 * 如 `items[2].title`）；預設等於 field.key（top-level）。leaf 型別回傳正規化純量/
 * 陣列;結構型別(group/repeater/blocks)遞迴驗證。所有回傳皆為不可變新值。
 */
function validateField(
  field: ContentFieldDef,
  raw: unknown,
  path: string = field.key,
): unknown {
  const { type } = field;
  // key 已被 path 取代作為錯誤定位；下方 leaf 分支沿用 path 當「key」傳給 fail。
  const key = path;
  switch (type) {
    case "text":
    case "slug":
      if (typeof raw !== "string") return fail(key, "expected string");
      return raw;
    case "richtext": {
      // C.5b: richtext stores a Tiptap JSON document object
      // ({ type: "doc", content: [...] }). Back-compat: a legacy plain STRING
      // is accepted and upgraded to a single-paragraph doc on write, so old
      // string entries validate + normalise without a separate migration. Any
      // other type is rejected.
      //
      // Phase E §6: defense-in-depth. isTiptapDoc only checked the root
      // `type === "doc"` shape; a doc could carry unknown node/mark types or
      // be pathologically large and still pass. isValidRichtextDoc walks the
      // whole tree against the SAME allowlist richtext-render.tsx renders
      // (see richtext-schema.ts for the shared const), plus depth/size caps,
      // so an unrenderable/oversized doc is rejected at write time instead of
      // silently dropped at render time.
      if (typeof raw === "string") return stringToDoc(raw);
      if (!isTiptapDoc(raw)) return fail(key, "expected Tiptap JSON document or string");
      if (!isValidRichtextDoc(raw)) return fail(key, "invalid richtext document");
      // 1.69.1:圖片的 src 收斂成 /api/files/<key>。助理(與 MCP)手上是 media key 或完整
      // 網址,原樣存進去的話前台不畫、也沒有錯誤。
      return normalizeRichtextImages(raw);
    }
    case "media":
      // v1:media 儲存為 storage key 字串。
      // Phase E §2: validate the key SHAPE at write time (mirrors the render-time
      // allowlist guard in DetailView/structural-render) — not just "is a string".
      if (typeof raw !== "string") return fail(key, "expected media key string");
      if (!isMediaKey(raw)) return fail(key, "invalid media key");
      return raw;
    case "gallery": {
      // 1.66.0:有序的 media key 陣列,每個照 media 欄位的規則驗;張數不超過 max。
      // 回傳新陣列(不回傳呼叫端傳入的同一個參考)。
      if (!Array.isArray(raw)) return fail(key, "expected an array of media keys");
      if (raw.length === 0 && field.required) return fail(key, "required");
      const limit = field.max ?? GALLERY_MAX;
      if (raw.length > limit) return fail(key, `at most ${limit} images`);
      const out: string[] = [];
      for (const el of raw) {
        if (typeof el !== "string" || !isMediaKey(el)) return fail(key, "invalid media key");
        out.push(el);
      }
      return out;
    }
    case "number":
      if (typeof raw !== "number" || !Number.isFinite(raw))
        return fail(key, "expected finite number");
      return raw;
    case "boolean":
      if (typeof raw !== "boolean") return fail(key, "expected boolean");
      return raw;
    case "date":
      return toEpoch(key, raw);
    case "select": {
      if (typeof raw !== "string") return fail(key, "expected string option");
      const opts = field.options ?? [];
      if (!opts.includes(raw)) return fail(key, `not one of [${opts.join(", ")}]`);
      return raw;
    }
    case "json": {
      // Phase E §3: bound worst-case size/nesting before storing arbitrary
      // JSON. 結構不限,但需通過大小 + 深度上限(避免超大/超深文件拖垮
      // 序列化、儲存或後續 render)。
      let serialized: string;
      try {
        serialized = JSON.stringify(raw);
      } catch {
        return fail(key, "json value is not serializable");
      }
      if (serialized.length > JSON_MAX_CHARS)
        return fail(key, "json value too large/deep");
      if (jsonDepth(raw) > JSON_MAX_DEPTH)
        return fail(key, "json value too large/deep");
      return raw;
    }
    case "relation": {
      // 08 §1:單一目標 entry id 字串。v1 CAVEAT:僅驗「形狀」(非空字串),
      // 不驗目標 entry 是否存在或屬正確 type(避免 create/update 熱路徑每次多一次
      // DB 查詢;referential integrity 為後續議題,見 report author-gap note)。
      if (typeof raw !== "string" || raw.length === 0)
        return fail(key, "expected a non-empty entry id");
      return raw;
    }
    case "relations": {
      // 08 §1:有序 entry id 字串陣列。同樣僅驗形狀(每個元素為非空字串),
      // 不驗存在性。回傳不可變複本(切勿回傳呼叫端傳入的同一陣列參考)。
      if (!Array.isArray(raw)) return fail(key, "expected an array of entry ids");
      const out: string[] = [];
      for (const el of raw) {
        if (typeof el !== "string" || el.length === 0)
          return fail(key, "expected an array of non-empty entry ids");
        out.push(el);
      }
      return out;
    }
    case "group": {
      // Tier 2 v1.2:nested fieldset。value = { …subfield values }。逐子欄位驗證
      // (含各自的 required 檢查)。非物件(或陣列)即形狀錯誤。回傳不可變新物件。
      if (raw === null || typeof raw !== "object" || Array.isArray(raw))
        return fail(key, "expected an object of subfield values");
      const sub = field.fields ?? [];
      return validateFieldSet(sub, raw as Record<string, unknown>, key);
    }
    case "repeater": {
      // Tier 2 v1.2:有序 group 陣列。value = [{ … }, …]。每個元素驗為一個 group
      // (同一組子欄位 defs);enforce max。回傳不可變新陣列,保留作者順序。
      if (!Array.isArray(raw))
        return fail(key, "expected an array of row objects");
      // Phase E §3: never unbounded — absent `max` falls back to
      // DEFAULT_ARRAY_MAX, and an explicit `max` is still capped at
      // ARRAY_MAX_CEILING so a manifest can't declare e.g. max: 1e9.
      const max = effectiveArrayMax(field.max);
      if (raw.length > max) return fail(key, `too many items (max ${max})`);
      const sub = field.fields ?? [];
      const rows: Record<string, unknown>[] = [];
      raw.forEach((el, i) => {
        const rowPath = `${key}[${i}]`;
        if (el === null || typeof el !== "object" || Array.isArray(el))
          fail(rowPath, "expected a row object");
        rows.push(
          validateFieldSet(sub, el as Record<string, unknown>, rowPath),
        );
      });
      return rows;
    }
    case "blocks": {
      // Tier 2 v1.2:有序具名 block 陣列。value = [{ block: "<name>", …fields }, …]。
      // 每個元素須有合法 `block`(∈ 宣告的 block names),其餘 key 依該 block 的
      // leaf defs 驗證。enforce max。回傳不可變新陣列,保留 block 標記與作者順序。
      if (!Array.isArray(raw))
        return fail(key, "expected an array of block objects");
      // Phase E §3: same unbounded-array guard as repeater above.
      const max = effectiveArrayMax(field.max);
      if (raw.length > max) return fail(key, `too many blocks (max ${max})`);
      const defs = field.blocks ?? [];
      const byName = new Map(defs.map((b) => [b.name, b]));
      const blocks: Record<string, unknown>[] = [];
      raw.forEach((el, i) => {
        const blockPath = `${key}[${i}]`;
        if (el === null || typeof el !== "object" || Array.isArray(el))
          fail(blockPath, "expected a block object");
        const obj = el as Record<string, unknown>;
        const name = obj["block"];
        if (typeof name !== "string" || !byName.has(name))
          fail(
            `${blockPath}.block`,
            `unknown block (expected one of [${defs.map((b) => b.name).join(", ")}])`,
          );
        const blockDef = byName.get(name as string);
        const validated = validateFieldSet(
          blockDef?.fields ?? [],
          obj,
          blockPath,
        );
        // 保留 block 標記在首位,再接驗證後的欄位。
        blocks.push({ block: name, ...validated });
      });
      return blocks;
    }
    default:
      return fail(key, `unknown field type`);
  }
}

/**
 * 依 type def 驗證整份 data:必填檢查 + 逐欄位型別。未在 def 中宣告的 key 予以保留
 * (§2.4:unknown key 不動),但不做型別檢查。回傳正規化後的新物件(不可變)。
 */
function validateData(
  def: ContentTypeDef,
  data: Record<string, unknown>,
): Record<string, unknown> {
  // 已宣告欄位:必填 + 逐欄位型別(含結構欄位遞迴,見 validateFieldSet/validateField)。
  const out = validateFieldSet(def.fields, data, "");
  // 保留未知 key(§2.4:top-level unknown key 不動;nested 結構欄位則由 def 決定形狀)。
  const known = new Set(def.fields.map((f) => f.key));
  for (const [k, v] of Object.entries(data)) {
    if (!known.has(k)) out[k] = v;
  }
  return out;
}

/** 同 create / update 的驗證,給不經過 provider 的整批寫入(lib/content-import.ts)。不合格就丟 ContentValidationError。 */
export function checkedContentData(
  def: ContentTypeDef,
  data: Record<string, unknown>,
): Record<string, unknown> {
  return validateData(def, withoutRowKeys(data));
}

// ---- publishAt(排程發佈時戳;ROW 欄位,非 JSON data)----
//
// publishAt 與 `status` 一樣是「row 層」欄位,從 API body 流入(見 jobs.ts publish-due)。
// 語意:
//   - 缺 key(hasOwnProperty=false)→ undefined = 不變更(update 時保留既有 column)。
//   - null → 明確清除排程(NULL)。
//   - 有限正整數(epoch ms)→ 設定排程時戳。
// 其他值(非整數、<=0、非 number/非 null)→ ContentValidationError(呼叫端轉 400)。

function extractPublishAt(
  data: Record<string, unknown>,
): number | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(data, "publishAt")) return undefined;
  const v = data["publishAt"];
  if (v === null) return null;
  if (typeof v === "number" && Number.isInteger(v) && v > 0) return v;
  fail("publishAt", "invalid_publish_at");
}

/** 回傳去掉 publishAt 的淺複本(不可變):避免 row 欄位漏進 JSON data。 */
function withoutPublishAt(
  obj: Record<string, unknown>,
): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(obj, "publishAt")) return obj;
  const { publishAt: _publishAt, ...rest } = obj;
  void _publishAt;
  return rest;
}

// ---- locale / translationGroup(migrations/0011;同為 ROW 欄位,非 JSON data)----
//
// 兩者**建立後不可變更**:改 locale = 刪除後重建。理由是 slug 唯一性與
// translation group 的完整性都掛在這兩欄上,允許就地改動會讓既有索引在中途變成
// 不成立的狀態,而且「這筆到底是哪個語言」的歷史會消失。update() 因此完全不接受
// 這兩個 key(與 publishAt 的紀律相同,只是更嚴格 —— publishAt 可改,這兩個不行)。

/** 建立時的 locale:未帶 → undefined(由呼叫端套站台預設);帶了就必須是非空字串。 */
function extractLocale(data: Record<string, unknown>): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(data, "locale")) return undefined;
  const v = data["locale"];
  if (typeof v === "string" && v.trim().length > 0) return v.trim();
  fail("locale", "invalid_locale");
}

/** 建立時的 translationGroup:未帶 → undefined(create 以自己的 id 起一個新 group)。 */
function extractTranslationGroup(
  data: Record<string, unknown>,
): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(data, "translationGroup"))
    return undefined;
  const v = data["translationGroup"];
  if (typeof v === "string" && v.trim().length > 0) return v.trim();
  fail("translationGroup", "invalid_translation_group");
}

/** 回傳去掉 locale / translationGroup 的淺複本(不可變):同樣不得漏進 JSON data。 */
function withoutLocaleKeys(
  obj: Record<string, unknown>,
): Record<string, unknown> {
  const hasLocale = Object.prototype.hasOwnProperty.call(obj, "locale");
  const hasGroup = Object.prototype.hasOwnProperty.call(obj, "translationGroup");
  if (!hasLocale && !hasGroup) return obj;
  const {
    locale: _locale,
    translationGroup: _translationGroup,
    ...rest
  } = obj;
  void _locale;
  void _translationGroup;
  return rest;
}

/** create/update 前一次剝除所有 row 層 key,確保 JSON data 只留內容欄位。 */
function withoutRowKeys(obj: Record<string, unknown>): Record<string, unknown> {
  return withoutLocaleKeys(withoutPublishAt(obj));
}

/**
 * row 層 publishAt 讀取(admin 編輯表單載入既有排程用)。ContentEntry 刻意不帶
 * row 排程欄位(capabilities.ts 的 provider 介面不動),故這裡提供一個窄的
 * server-side helper。找不到列 → null(視同未排程)。
 */
export async function getContentPublishAt(id: string): Promise<number | null> {
  const rows = await db()
    .select({ publishAt: contents.publishAt })
    .from(contents)
    .where(eq(contents.id, id))
    .limit(1);
  return rows[0]?.publishAt ?? null;
}

/** 這幾筆裡排了發佈時間的:id → 時間(列表的「已排程」用)。已發佈的沒有排程。 */
export async function getPublishTimes(ids: readonly string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const rows = await db()
    .select({ id: contents.id, publishAt: contents.publishAt })
    .from(contents)
    .where(and(sql`${contents.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`, isNotNull(contents.publishAt)));
  return new Map(rows.flatMap((row) => (row.publishAt === null ? [] : [[row.id, row.publishAt]])));
}

/** filter.status 的一個值 → 條件(收得下哪些值見 ./entry-state.ts 的 STATUS_FILTERS)。 */
function statusCondition(value: string): SQL | undefined {
  if (value.includes(",")) return or(...value.split(",").map(statusCondition));
  if (value === "scheduled") return and(eq(contents.status, "draft"), isNotNull(contents.publishAt));
  if (value === "unscheduled") return and(eq(contents.status, "draft"), isNull(contents.publishAt));
  return eq(contents.status, value);
}

// ---- row <-> entry ----

interface ContentRow {
  id: string;
  type: string;
  locale: string;
  translationGroup: string;
  slug: string | null;
  status: string;
  data: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * 2.0 頁面快取,內容這一種東西:寫完交給 visitorFacing 的規則(src/lib/visitor-facing.ts)。
 * 內容類型帶著記號(預設 true),而且只有 status='published' 的項目訪客看得到(公開 Content API 強制
 * filter.status、ListView / DetailView 只讀 published、publish-due 把到期草稿翻成 published),所以
 * 寫入前或寫入後任一邊是 published 才算。草稿的新增、修改、刪除(含排程時間、匿名表單送出、收件清理)
 * 都不算:一筆垃圾表單不該讓整站的頁面失效。provider、還原版本與排程發佈都經過這裡。永不 throw。
 */
export function contentWritten(
  type: string,
  before: string | null | undefined,
  after: string | null | undefined,
): void {
  wrote("content", type, { before: before === "published", after: after === "published" });
}

function rowToEntry(row: ContentRow): ContentEntry {
  let parsed: Record<string, unknown> = {};
  try {
    const j = JSON.parse(row.data) as unknown;
    if (j && typeof j === "object") parsed = j as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  return {
    id: row.id,
    type: row.type,
    locale: row.locale,
    translationGroup: row.translationGroup,
    slug: row.slug,
    status: row.status === "published" ? "published" : "draft",
    data: parsed,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ---- provider 實作 ----

/** 這份 data 的網址代稱(還沒看有沒有撞名);沒有來源是 null。 */
export function derivedSlug(def: ContentTypeDef | undefined, data: Record<string, unknown>): string | null {
  // 明確 slug 欄位優先,其次 slugField 指定的來源欄位。手打的 slug 與標題走同一支
  // slugify(./slug.ts,client 的 SlugField 也用它),所以存下來的就是表單上預覽的那個;
  // 明確給了但正規化後是空的(純標點 / 純 emoji)→ "",不退回標題 —— 沿用既有契約。
  const explicit = data["slug"];
  if (typeof explicit === "string" && explicit.length > 0)
    return slugify(explicit);
  const src = def?.slugField;
  if (src) {
    const v = data[src];
    if (typeof v === "string" && v.length > 0) return slugify(v);
  }
  return null;
}

/** 沒給版本的更新最多重做幾次(同一筆同時有這麼多人在寫才會用完)。 */
const UPDATE_TRIES = 10;

export class CoreContentProvider implements ContentProvider {
  // type def 快取:僅供 validation 用(ensureType 無 DDL 副作用)。
  private readonly typeDefs = new Map<string, ContentTypeDef>();

  constructor(private readonly hooks: HookBus) {}

  private conn() {
    return db();
  }

  // FTS5 全文索引維護(best-effort secondary index)。與 publicContentChanged 同哲學:
  // 索引失敗(如 migration 尚未套用、content_fts 不存在)絕不連累主要內容寫入 ——
  // 索引只是次級結構,失去一次同步可由 reindexAll/惰性 backfill 補回。故此處吞掉
  // 例外(不 throw),但主寫入的成功與否完全由上游的 insert/update/delete 決定。
  private async index(entry: ContentEntry, isNew = false): Promise<void> {
    try {
      await indexContentEntry(
        entry.id,
        entry.type,
        entry.locale ?? DEFAULT_CONTENT_LOCALE,
        entry.data,
        { isNew },
      );
    } catch {
      // 見上方註解:FTS 為 best-effort,不阻斷寫入。
    }
  }

  private async unindex(id: string): Promise<void> {
    try {
      await removeContentIndex(id);
    } catch {
      // 見上方註解:FTS 為 best-effort,不阻斷刪除。
    }
  }

  private defOf(type: string): ContentTypeDef | undefined {
    return this.typeDefs.get(type);
  }

  async ensureType(def: ContentTypeDef): Promise<void> {
    // §2.4:無 runtime DDL。僅快取 def 供 create/update 驗證。不可變存入。
    this.typeDefs.set(def.type, {
      ...def,
      fields: def.fields.map((f) => ({ ...f })),
    });
    // 2.0:用程式宣告的內容類型也從這裡帶它的 visitorFacing 記號(宣告式的由 loader 登記)。
    if (def.visitorFacing !== undefined) {
      declareVisitorFacing(`content-type:${def.type}`, "content", [[def.type, def.visitorFacing]]);
    }
  }

  /**
   * slug 於同 (type, locale) 內唯一:base 撞了試 base-2、base-3…;上限後改 nanoid 後綴。
   *
   * migrations/0011 起唯一性含 locale —— 少了它,一篇與 en 兄弟共用 slug 的 zh-Hant
   * 譯本會被誤判為撞號而自動改成 `about-2`,「跨 locale 共用同一個 slug」這個合法的
   * 雙語慣例就永遠用不了。
   */
  private async uniqueSlug(
    type: string,
    locale: string,
    base: string,
    excludeId?: string,
  ): Promise<string> {
    const safeBase = base.length > 0 ? base : type.split(".").pop() ?? "item";
    if ((await this.slugsTaken(type, locale, [safeBase], excludeId)).size === 0) return safeBase;
    // 撞名才問其餘的,一次問完:同名的第 10 篇以前要問 10 次。
    const candidates = Array.from({ length: SLUG_UNIQUE_MAX - 1 }, (_, i) => `${safeBase}-${i + 2}`);
    const taken = await this.slugsTaken(type, locale, candidates, excludeId);
    return candidates.find((slug) => !taken.has(slug)) ?? `${safeBase}-${nanoid(6)}`;
  }

  /** 這些 slug 裡已經被別的項目用掉的。筆數上限 SLUG_UNIQUE_MAX,在 D1 一句 100 個綁定值之內。 */
  private async slugsTaken(
    type: string,
    locale: string,
    slugs: readonly string[],
    excludeId?: string,
  ): Promise<Set<string>> {
    const rows = await this.conn()
      .select({ id: contents.id, slug: contents.slug })
      .from(contents)
      .where(
        and(
          eq(contents.type, type),
          eq(contents.locale, locale),
          inArray(contents.slug, [...slugs]),
        ),
      );
    return new Set(rows.flatMap((r) => (r.id !== excludeId && r.slug ? [r.slug] : [])));
  }

  private deriveSlug(def: ContentTypeDef | undefined, data: Record<string, unknown>): string | null {
    return derivedSlug(def, data);
  }

  async create(
    type: string,
    data: Record<string, unknown>,
  ): Promise<ContentEntry> {
    const def = this.defOf(type);
    // Phase E §11: no silent unvalidated writes. The CRUD path (dx/crud.ts)
    // always calls ensureType() before create/update, so `def` is missing only
    // if a caller bypasses that contract — fail loud instead of storing
    // unvalidated data.
    if (!def) {
      throw new ContentValidationError(
        `ensureType must be called before create/update for type "${type}"`,
      );
    }
    // publishAt 為 row 欄位(見 extractPublishAt);先驗證再從待存 data 剝除,避免漏進
    // JSON。create 時 undefined(未帶)= 未排程 = NULL。
    const publishAtRaw = extractPublishAt(data);
    // locale / translationGroup 同為 row 欄位(見 extractLocale 上方說明)。
    const localeRaw = extractLocale(data);
    const groupRaw = extractTranslationGroup(data);
    const validated = validateData(def, withoutRowKeys(data));
    const now = Date.now();
    const id = nanoid();

    // 未指定 locale → 用站台預設(core.content.defaultLocale,預設 "en")。刻意**不**
    // 讀 core.locale —— 那是「管理介面語言」,拿它當內容語言會讓管理員切換自己的
    // 介面語言就改變匿名訪客看到的內容。
    const locale = localeRaw ?? (await getDefaultContentLocale());
    // 未指定 group → 自己起一個新 group(以自己的 id 當 group id)。
    // 這一行必須從第一天就正確:沒有 group id 的資料列事後無法重建歸屬。
    const translationGroup = groupRaw ?? id;

    const rawSlug = this.deriveSlug(def, data);
    const slug = rawSlug ? await this.uniqueSlug(type, locale, rawSlug) : null;
    const status = data["status"] === "published" ? "published" : "draft";

    const row = {
      id,
      type,
      locale,
      translationGroup,
      slug,
      status,
      // 已發佈就沒有排程可言(同 update)。
      publishAt: status === "published" ? null : (publishAtRaw ?? null),
      data: JSON.stringify(validated),
      createdAt: now,
      updatedAt: now,
    };
    await this.conn().insert(contents).values(row);

    const entry = rowToEntry(row);
    // FTS 全文索引(best-effort,見 index()):draft/published 皆索引。
    await this.index(entry, true);
    // 版本歷史:create 一定留一筆「初始狀態」,而且永不被後續 update 合併覆寫
    // (見 src/lib/revisions.ts 的合併規則),所以「回到最初」永遠做得到。
    // 與 index() 同為 best-effort,內部已吞掉例外,絕不連累這次寫入。
    await captureRevision({
      contentId: id,
      type,
      slug,
      status,
      publishAt: row.publishAt,
      data: entry.data,
      reason: "create",
    });
    await this.hooks.doAction("content:created", {
      type,
      id,
      data: entry.data,
    });
    // 2.0:發佈的內容才讓存起來的公開頁重算(見 contentWritten)。
    contentWritten(type, null, status);
    return entry;
  }

  async get(type: string, id: string): Promise<ContentEntry | null> {
    const rows = await this.conn()
      .select()
      .from(contents)
      .where(and(eq(contents.type, type), eq(contents.id, id)))
      .limit(1);
    return rows[0] ? rowToEntry(rows[0]) : null;
  }

  /** 一次拿多筆;順序不保證,查無的 id 不在結果裡。D1 一句最多 100 個綁定值,所以分批。 */
  async getMany(type: string, ids: readonly string[]): Promise<ContentEntry[]> {
    const unique = [...new Set(ids)];
    const chunks: string[][] = [];
    for (let i = 0; i < unique.length; i += GET_MANY_CHUNK) chunks.push(unique.slice(i, i + GET_MANY_CHUNK));
    const found = await Promise.all(
      chunks.map((chunk) =>
        this.conn()
          .select()
          .from(contents)
          // `+type`:用 id 找,type 只拿來核對。不加的話 SQLite 會挑 type 開頭的索引,把整個類型讀完。
          .where(and(sql`+${contents.type} = ${type}`, inArray(contents.id, chunk))),
      ),
    );
    return found.flat().map(rowToEntry);
  }

  /**
   * slug 查單筆。`locale` 省略 = 不限語言(維持 migrations/0011 之前的行為,讓既有
   * 兩參數呼叫端不變);帶了就精準限定該語言的那一列。
   *
   * 注意:雙語站若跨 locale 共用同一個 slug,不帶 locale 會拿到「隨便一列」——
   * 公開路徑一律要帶。fallback 鏈(L_req → 站台預設 → 404)屬於路由層語意,
   * 不在 provider 這層做,見 docs 的 locale 設計。
   */
  async getBySlug(
    type: string,
    slug: string,
    locale?: string,
  ): Promise<ContentEntry | null> {
    const where = locale
      ? and(
          eq(contents.type, type),
          eq(contents.slug, slug),
          eq(contents.locale, locale),
        )
      : and(eq(contents.type, type), eq(contents.slug, slug));
    const rows = await this.conn().select().from(contents).where(where).limit(1);
    return rows[0] ? rowToEntry(rows[0]) : null;
  }

  async update(
    type: string,
    id: string,
    data: Record<string, unknown>,
    options: ContentUpdateOptions = {},
  ): Promise<ContentEntry> {
    // 沒給版本的寫入(列表的批次發佈、API、插件)是「改這幾個欄位」:讀完到寫入之間別人存了,就用
    // 新的內容重做一次,兩邊的改動都留著。每一輪至少有一個人寫成功,所以重試有盡頭。
    for (let tries = 0; tries < UPDATE_TRIES; tries++) {
      const entry = await this.tryUpdate(type, id, data, options.expectedUpdatedAt);
      if (entry) return entry;
      if (options.expectedUpdatedAt !== undefined) break;
    }
    throw new ContentConflictError(type, id);
  }

  /** 一次更新。null = 讀完到寫入之間這一筆變了(或不在了),什麼都沒寫。 */
  private async tryUpdate(
    type: string,
    id: string,
    data: Record<string, unknown>,
    expected: number | undefined,
  ): Promise<ContentEntry | null> {
    const existing = await this.get(type, id);
    if (!existing) {
      throw new ContentValidationError(`entry "${id}" not found in "${type}"`);
    }
    if (expected !== undefined && expected !== existing.updatedAt) {
      throw new ContentConflictError(type, id);
    }
    const def = this.defOf(type);
    // Phase E §11: same fail-loud contract as create() above.
    if (!def) {
      throw new ContentValidationError(
        `ensureType must be called before create/update for type "${type}"`,
      );
    }
    // publishAt 為 row 欄位:僅在本次 body 明確帶 key 時變更(undefined = 保留既有
    // column)。先驗證,再從 merged 剝除避免漏進 JSON data。
    const publishAtRaw = extractPublishAt(data);
    // locale / translationGroup 建立後不可變更(見 extractLocale 上方說明)。
    // 明確帶了就是呼叫端搞錯了 —— fail loud,不要默默忽略。
    if (Object.prototype.hasOwnProperty.call(data, "locale")) {
      fail("locale", "locale_immutable");
    }
    if (Object.prototype.hasOwnProperty.call(data, "translationGroup")) {
      fail("translationGroup", "translation_group_immutable");
    }
    // merge:保留既有 data,套用送入的欄位(§2.4 unknown key 保留)。
    const merged = withoutRowKeys({ ...existing.data, ...data });
    const validated = validateData(def, merged);
    // updatedAt 同時是版本號(expectedUpdatedAt):同一毫秒的兩次寫入也要不一樣。
    const now = Math.max(Date.now(), existing.updatedAt + 1);

    const locale = existing.locale ?? DEFAULT_CONTENT_LOCALE;
    const rawSlug = this.deriveSlug(def, merged);
    // slug 只在「來源換了」或「還沒有 slug」時重算。以前每次 update 都重算,於是:
    //   · slug 規則一改(例如 CJK 標題從空 slug 變成可讀 slug、加上長度上限),既有文章
    //     下次隨手一存網址就變,外面的連結全部失效;
    //   · `hello-2` 在原本的 `hello` 被刪之後再存一次,會悄悄變成 `hello`;
    //   · 還原版本時因撞號而保留下來的 slug(revision-restore.ts 的 slugKept)下次一存
    //     就被標題蓋掉。
    // 兩邊都用**目前**的規則算,所以比的是「來源的意思有沒有變」,不是規則有沒有變。
    const sourceUnchanged =
      existing.slug !== null && rawSlug === this.deriveSlug(def, existing.data);
    const slug =
      rawSlug && !sourceUnchanged
        ? await this.uniqueSlug(type, locale, rawSlug, id)
        : existing.slug;
    const status =
      data["status"] === "published"
        ? "published"
        : data["status"] === "draft"
          ? "draft"
          : existing.status;

    // 手動發佈就清掉排程,不管 body 有沒有帶(列表的批次列只送 status);下架時沒說新的排程
    // 也清 —— 以前留在已發佈那一列上的舊排程,會讓剛下架的文章時間一到又自己上線。
    const publishAtNext =
      status === "published" || (existing.status === "published" && publishAtRaw === undefined)
        ? null
        : publishAtRaw;

    const setValues: {
      slug: string | null;
      status: string;
      data: string;
      updatedAt: number;
      publishAt?: number | null;
    } = {
      slug,
      status,
      data: JSON.stringify(validated),
      updatedAt: now,
    };
    // 未帶 publishAt key 的草稿 → 不動 column(保留既有排程 / NULL)。
    if (publishAtNext !== undefined) setValues.publishAt = publishAtNext;

    // 版本快照要記「這次寫入之後」的完整 row 狀態,但 publishAt 是 row 欄位、不在
    // ContentEntry 上;本次未帶該 key 時得先把既有值讀出來才知道快照該存什麼。
    // 只有在版本歷史啟用時才多這一次讀取(keep=0 → 完全不查)。
    const keep = await revisionKeep();
    let effectivePublishAt: number | null = publishAtNext ?? null;
    if (keep > 0 && publishAtNext === undefined) {
      effectivePublishAt = await getContentPublishAt(id);
    }

    // 版本比對也寫進 WHERE:上面讀完到這裡之間別人存了,這一句就一列都不動。
    const written = await this.conn()
      .update(contents)
      .set(setValues)
      .where(
        and(
          eq(contents.type, type),
          eq(contents.id, id),
          eq(contents.updatedAt, existing.updatedAt),
        ),
      )
      .returning({ id: contents.id });
    if (written.length === 0) return null;

    const entry: ContentEntry = {
      ...existing,
      slug,
      status,
      data: validated,
      updatedAt: now,
    };
    // FTS 全文索引 re-index(best-effort,見 index()):以新 data 覆寫該行。
    await this.index(entry);
    // 版本歷史(best-effort):同一人、狀態沒變、在合併視窗內的連續儲存會就地覆寫
    // 最新那筆,所以編輯者連按十次儲存只會留下一筆 —— 規則與理由見 src/lib/revisions.ts。
    await captureRevision({
      contentId: id,
      type,
      slug,
      status,
      publishAt: effectivePublishAt,
      data: entry.data,
      reason: "update",
      before: existing,
    });
    await this.hooks.doAction("content:updated", {
      type,
      id,
      data: entry.data,
    });
    // 2.0:發佈、下架、改已發佈的內容才讓存起來的公開頁重算(見 contentWritten)。
    contentWritten(type, existing.status, status);
    return entry;
  }

  /**
   * 刪除:整列連同版本紀錄搬到垃圾桶(src/lib/content-trash.ts),不留在 contents,所以每一條讀取
   * 路徑都不必知道有垃圾桶。`permanent` 直接刪。搬不成就丟錯、什麼都不動。
   */
  async delete(type: string, id: string, options: ContentDeleteOptions = {}): Promise<void> {
    // 用「刪掉的那一刻」的樣子,不是先讀的:中間剛好排程發佈了,公開頁一樣要重算。
    const existing = await (options.permanent ? deleteForGood(type, id) : moveToTrash(type, id));
    // FTS 全文索引移除(best-effort,見 unindex();搜尋本來就 JOIN contents,漏刪也查不出來)。
    await this.unindex(id);
    await totalsChanged(type);
    await this.hooks.doAction("content:deleted", {
      type,
      id,
      data: existing?.data ?? {},
    });
    // 2.0:刪的是已發佈的內容才讓存起來的公開頁重算(見 contentWritten)。
    contentWritten(type, existing?.status, null);
  }

  /**
   * 從垃圾桶還原:內容、版本紀錄、slug 都回來,一律是沒有排程的草稿。刪除之後別人用了同一個
   * slug → 換一個;同一組翻譯裡這個語言已經有新的一筆 → 自己成為一組。不需要 ensureType:內容在
   * 寫入時驗過,欄位定義後來變嚴也不該擋住還原(同 revision-restore)。
   */
  async restore(type: string, id: string): Promise<ContentRestoreResult | null> {
    const trashed = await getTrashed(type, id);
    if (!trashed) return null;
    const { locale, data } = trashed;
    const slug = trashed.slug ? await this.uniqueSlug(type, locale, trashed.slug, id) : trashed.slug;
    const now = Date.now();
    const place = { slug, translationGroup: await this.freeGroup(trashed.translationGroup, locale, id) };
    if (!(await moveOutOfTrash(trashed, place, now))) return null;

    const entry = await this.get(type, id);
    if (!entry) return null;
    await this.index(entry);
    await captureRevision({ contentId: id, type, slug, status: "draft", publishAt: null, data, reason: "restore" });
    await this.hooks.doAction("content:created", { type, id, data });
    contentWritten(type, null, "draft");
    return { entry, slugChanged: slug !== trashed.slug };
  }

  /** 這個翻譯群組的這個語言還空著就用它;不然自己一組(自己的 id 也可能正是那一組)。 */
  private async freeGroup(group: string, locale: string, id: string): Promise<string> {
    const taken = async (candidate: string) =>
      (await this.conn().$count(contents, and(eq(contents.translationGroup, candidate), eq(contents.locale, locale)))) > 0;
    if (!(await taken(group))) return group;
    return (await taken(id)) ? nanoid() : id;
  }

  async query(
    type: string,
    q: ContentQuery,
  ): Promise<{ items: ContentEntry[]; total: number }> {
    const conds: SQL[] = [eq(contents.type, type)];

    // filter:status/slug 走欄位,其餘走 json_extract。等值為主;文字欄位可用
    // { contains: "…" } 走 LIKE(collection view 的 text search)。值一律由 drizzle
    // 參數化綁定,無字串拼接(防注入);LIKE 的 % _ 特殊字元先跳脫。
    for (const [key, value] of Object.entries(q.filter ?? {})) {
      if (value === undefined || value === null) continue;
      const contains = isContainsOp(value);
      if (contains !== null) {
        if (contains.length === 0) continue; // 空搜尋字串:視為無 filter。
        const pattern = `%${escapeLike(contains)}%`;
        if (key === "slug") {
          conds.push(sql`${contents.slug} LIKE ${pattern} ESCAPE '\\'`);
        } else if (key === "locale" || key === "translationGroup") {
          continue; // row 欄位不支援模糊比對(語意上也沒有意義)。
        } else {
          conds.push(
            sql`json_extract(${contents.data}, ${"$." + key}) LIKE ${pattern} ESCAPE '\\'`,
          );
        }
        continue;
      }
      if (key === "status") {
        const condition = statusCondition(String(value));
        if (condition) conds.push(condition);
      } else if (key === "slug") {
        conds.push(eq(contents.slug, String(value)));
      } else if (key === "locale" || key === "translationGroup") {
        // migrations/0011:兩者都是 ROW 欄位。**必須**在這裡攔下 —— 否則會掉進
        // 下面的 json_extract 分支,對著 JSON data 找一個永遠不存在的 key,
        // 結果是「locale 過濾靜默失效、回傳所有語言」。
        conds.push(
          key === "locale"
            ? eq(contents.locale, String(value))
            : eq(contents.translationGroup, String(value)),
        );
      } else {
        conds.push(sql`json_extract(${contents.data}, ${"$." + key}) = ${value}`);
      }
    }
    const where = conds.length === 1 ? conds[0] : and(...conds);

    const perPage = Math.min(
      Math.max(1, Math.floor(q.perPage ?? 20)),
      PER_PAGE_CAP,
    );
    const page = Math.max(1, Math.floor(q.page ?? 1));
    const offset = (page - 1) * perPage;

    // sort:created/updated 走欄位,其餘走 json_extract。
    const dir = q.sort?.dir === "asc" ? asc : desc;
    const sortField = q.sort?.field;
    let orderExpr: SQL;
    if (!sortField || sortField === "updatedAt" || sortField === "updated") {
      orderExpr = dir(contents.updatedAt);
    } else if (sortField === "createdAt" || sortField === "created") {
      orderExpr = dir(contents.createdAt);
    } else {
      orderExpr = dir(sql`json_extract(${contents.data}, ${"$." + sortField})`);
    }

    // 一頁的列與總數放在同一個 D1 batch:一趟來回(以前是一前一後兩趟),而且兩者讀的是
    // 同一個時間點,總數不會跟這一頁對不上。排序值相同的(整批匯入的 createdAt)再照 id 排,
    // 翻頁時才不會漏列或重列。總數只在這個類型變過之後才重數(./content-totals.ts)。
    const conn = this.conn();
    const pageRows = conn.select().from(contents).where(where).orderBy(orderExpr, asc(contents.id)).limit(perPage).offset(offset);
    if (q.total === false) {
      const items = (await pageRows).map(rowToEntry);
      return { items, total: items.length };
    }
    const { rows, total } = await rowsWithTotal(conn, type, where!, pageRows);

    return { items: rows.map(rowToEntry), total };
  }
}
