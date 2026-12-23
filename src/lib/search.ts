import { sql } from "drizzle-orm";
import { db } from "./db";
import { getDB } from "./cf";
import { isMediaKey } from "@/ext/dx/media-key";
import { isTiptapDoc, richtextToPlainText } from "@/ext/dx/fields/richtext-schema";

// roadmap:D1 FTS5 admin full-text search。所有 FTS SQL 都收斂在此單一模組
// (drizzle-orm 無 FTS5 schema 支援,故一律走 sql`` raw template)。indexing 於
// application layer 進行 —— 內容寫入路徑(CoreContentProvider)在 create/update 後
// upsert、delete 後移除;draft 與 published 皆索引(admin 搜尋涵蓋全部),status 過濾
// 於查詢時 JOIN 回 contents 完成。
//
// The virtual table lives in migrations/0005 (content_id/type_key UNINDEXED,
// title/body indexed). It is NOT in drizzle's schema — FTS5 can't be modelled
// there — so every statement here is hand-written raw SQL.

/** 短於此長度的 query 直接視為空結果(見 route)。 */
export const MIN_QUERY_LENGTH = 2;
/** limit 上限(route clamp 到此值)。 */
export const MAX_SEARCH_LIMIT = 50;
/** 預設 limit(route 未帶或非法時)。 */
export const DEFAULT_SEARCH_LIMIT = 20;

// body 儲存上限:避免超大文件把 FTS 行撐爆(整體 body 於 join 後 concat)。
const BODY_MAX_CHARS = 20_000;
// 逐 richtext 欄位抽取的字元上限(遠大於 richtextToPlainText 預設 160;body 另有總上限)。
const RICHTEXT_FIELD_MAX = 100_000;

// ---- 文字抽取(TypeScript,寫入時 / backfill 時共用)----

/** 極簡 HTML 標籤剝除(無新依賴):把 `<...>` 換成空白後由呼叫端 collapse 空白。 */
function stripHtml(input: string): string {
  return input.replace(/<[^>]*>/g, " ");
}

/** 單一值 → 純文字:string 剝 HTML;Tiptap doc → plain text;其餘 → 空字串。 */
function valueToText(value: unknown): string {
  if (typeof value === "string") return stripHtml(value);
  if (isTiptapDoc(value)) return richtextToPlainText(value, RICHTEXT_FIELD_MAX);
  return "";
}

/**
 * 遞迴蒐集一份 entry data 內所有可搜尋文字。
 * - string:media key(storage key 形狀)略過;其餘剝 HTML 後納入。
 * - Tiptap richtext doc:抽 plain text(只取文字節點,不含結構型別名)。
 * - array / object(group/repeater/blocks 等結構欄位):遞迴走值。物件的 `block`
 *   discriminator key 略過(是 block 名稱,非內容)。
 * - number / boolean / null:非文字,略過。
 * 註:relation/relations 為 entry id 字串,形狀無法與一般文字可靠區分,會被納入 —— 屬
 * 低訊噪雜訊(nanoid 幾乎不會命中使用者查詢),暫可接受;media key 已明確排除。
 */
function collectText(value: unknown, out: string[]): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    if (!isMediaKey(value)) out.push(stripHtml(value));
    return;
  }
  if (typeof value !== "object") return; // number / boolean
  if (isTiptapDoc(value)) {
    out.push(richtextToPlainText(value, RICHTEXT_FIELD_MAX));
    return;
  }
  if (Array.isArray(value)) {
    for (const el of value) collectText(el, out);
    return;
  }
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (key === "block") continue; // blocks discriminator,非內容
    collectText(v, out);
  }
}

// title 候選欄位(依序取第一個非空文字);皆無 → 空 title(body 仍可搜)。
const TITLE_KEYS = ["title", "name", "heading", "headline", "label"] as const;

/** 從 entry data 推導一個「標題感」字串供 title 欄與 snippet fallback。 */
function deriveTitle(data: Record<string, unknown>): string {
  for (const key of TITLE_KEYS) {
    const t = valueToText(data[key]).replace(/\s+/g, " ").trim();
    if (t.length > 0) return t;
  }
  return "";
}

/** 抽出 { title, body }:title 為標題感欄位,body 為全部可搜尋文字(含 title)。 */
export function extractSearchText(data: Record<string, unknown>): {
  title: string;
  body: string;
} {
  const title = deriveTitle(data);
  const parts: string[] = [];
  collectText(data, parts);
  let body = parts.join(" ").replace(/\s+/g, " ").trim();
  if (body.length > BODY_MAX_CHARS) body = body.slice(0, BODY_MAX_CHARS);
  return { title, body };
}

// ---- CJK 分詞(寫入與查詢兩端共用)----
//
// 問題:content_fts 用 unicode61 tokenizer,它不對中日韓做斷詞 —— 一整串
// 「關於我們」會變成**一個** token。而 buildMatchQuery 只在最後一個 term 加 `*`,
// 所以「關於」(前綴)找得到,「我們」(中間)永遠找不到。對中文站等於搜尋半殘。
//
// 為什麼不換 tokenizer:FTS5 的 trigram 能做子字串比對,但它要求查詢**至少三個字元**,
// 而中文最常見的正是兩字詞(我們、時間、公司)。換過去會讓最常見的查詢全部失效,
// 比現況更糟。
//
// 解法:在應用層把 CJK 字元逐字以空白隔開,讓每個字成為獨立 token。查詢端做同樣的
// 轉換,再把整個 term 包成 phrase("我 們"),FTS5 的 phrase 語意要求 token 連續出現
// —— 於是「我們」精準命中「關於我們」,而不是鬆散地比對到任何同時含「我」和「們」的
// 文件。Latin 完全不受影響,remove_diacritics 2 的重音摺疊照舊。
//
// 代價:索引變大(每個漢字一個 token),以及儲存的文字帶有插入的空白 —— 故讀取端用
// unsegmentCjk 還原。還原是「移除兩個 CJK 字元之間的單一空白」,對原文本來就有空白的
// 情形(如「關於 我們」)會一併吃掉那個空白。中文詞間本來就不用空白,此損失可接受。
const CJK_CLASS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}";
const CJK_TEST = new RegExp(`[${CJK_CLASS}]`, "u");
const CJK_EACH = new RegExp(`[${CJK_CLASS}]`, "gu");
const CJK_JOINED = new RegExp(`(?<=[${CJK_CLASS}]) (?=[${CJK_CLASS}])`, "gu");

/** CJK 字元逐字以空白隔開;無 CJK 則原樣返回(Latin 零成本)。 */
export function segmentCjk(input: string): string {
  if (!CJK_TEST.test(input)) return input;
  return input
    .replace(CJK_EACH, (ch) => ` ${ch} `)
    .replace(/\s+/g, " ")
    .trim();
}

/** segmentCjk 的反向:移除兩個 CJK 字元之間的單一空白(供顯示用)。 */
export function unsegmentCjk(input: string): string {
  if (!CJK_TEST.test(input)) return input;
  return input.replace(CJK_JOINED, "");
}

// ---- FTS 行維護(app-layer indexing)----
//
// content_fts 的 content_id 是 UNINDEXED:用它找一列要讀完整個索引。所以 search_index_rows(migrations/0032)
// 記每一筆內容在哪一個 rowid,刪舊的那一列時直接用 rowid 找。那張表是線索不是依據:刪之前核對 rowid 上真的是
// 這一筆(部署空檔或退版時,舊版程式會寫進沒登記的列),對不上就退回掃描,順便補登記。

// 這幾句用 D1 的原生介面:drizzle 的 batch() 不收 sql`` 語句。

/** 新的一列與它的登記;兩句要在同一個 batch 裡(rowid 沒指定時,FTS5 給目前最大的 +1)。 */
function insertStatements(id: string, typeKey: string, locale: string, data: Record<string, unknown>): D1PreparedStatement[] {
  return [
    insertStatement(id, typeKey, locale, data),
    getDB()
      .prepare(
        "INSERT INTO search_index_rows (content_id, fts_rowid) VALUES (?1, (SELECT rowid FROM content_fts ORDER BY rowid DESC LIMIT 1)) ON CONFLICT(content_id) DO UPDATE SET fts_rowid = excluded.fts_rowid",
      )
      .bind(id),
  ];
}

function insertStatement(id: string, typeKey: string, locale: string, data: Record<string, unknown>): D1PreparedStatement {
  const { title, body } = extractSearchText(data);
  return getDB()
    .prepare("INSERT INTO content_fts (content_id, type_key, locale, title, body) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(id, typeKey, locale, segmentCjk(title), segmentCjk(body));
}

/** 逐列掃描整個索引(content_id 沒有索引)。只在不知道 rowid 時用。 */
const deleteByScan = (id: string) => getDB().prepare("DELETE FROM content_fts WHERE content_id = ?1").bind(id);

/**
 * 刪掉一筆 entry 的 FTS 行。rowid 在執行的當下才查:兩個同時的存檔排隊執行時,後到的刪得到先到的剛寫的那一列。
 */
const deleteByRowid = (id: string) =>
  getDB()
    .prepare(
      "DELETE FROM content_fts WHERE rowid = (SELECT fts_rowid FROM search_index_rows WHERE content_id = ?1) AND content_id = ?1",
    )
    .bind(id);

/** 登記的 rowid 上真的是這一筆內容。 */
async function rowKnown(id: string): Promise<boolean> {
  const rows = await db().all<{ known: number }>(
    sql`SELECT 1 AS known FROM content_fts WHERE rowid = (SELECT fts_rowid FROM search_index_rows WHERE content_id = ${id}) AND content_id = ${id}`,
  );
  return rows.length > 0;
}

/**
 * upsert 一筆 entry 的 FTS 行(先刪後插)。draft/published 皆索引。
 * 直接對 content_fts 操作(FTS5 手動維護行,無 trigger)。
 * `isNew`:剛建立的內容,索引裡不可能有它,不必找舊的那一列。
 */
export async function indexContentEntry(
  id: string,
  typeKey: string,
  locale: string,
  data: Record<string, unknown>,
  { isNew = false }: { isNew?: boolean } = {},
): Promise<void> {
  try {
    if (isNew) {
      await getDB().batch(insertStatements(id, typeKey, locale, data));
      return;
    }
    const remove = (await rowKnown(id)) ? deleteByRowid(id) : deleteByScan(id);
    await getDB().batch([remove, ...insertStatements(id, typeKey, locale, data)]);
  } catch (error) {
    // 0032 還沒套用(程式先部署了):照舊的方式寫,之後第一次存檔會補登記。
    if (!isMissingRowTable(error)) throw error;
    await getDB().batch([deleteByScan(id), insertStatement(id, typeKey, locale, data)]);
  }
}

/** 移除一筆 entry 的 FTS 行(delete 時呼叫)。 */
export async function removeContentIndex(id: string): Promise<void> {
  try {
    const remove = (await rowKnown(id)) ? deleteByRowid(id) : deleteByScan(id);
    await getDB().batch([remove, getDB().prepare("DELETE FROM search_index_rows WHERE content_id = ?1").bind(id)]);
  } catch (error) {
    if (!isMissingRowTable(error)) throw error;
    await deleteByScan(id).run();
  }
}

/**
 * 整批寫入之後(lib/content-import.ts):這些內容的舊文字先拿掉,「比對過了」的記號也拿掉,下一次搜尋
 * 就會把缺的補齊(maybeBackfill)。新內容不必給 id。
 */
export async function refillIndexLater(replacedIds: readonly string[]): Promise<void> {
  const d1 = getDB();
  const statements = [d1.prepare("DELETE FROM content_fts WHERE rowid = ?1 AND content_id = ''").bind(MARKER_ROWID)];
  if (replacedIds.length > 0) {
    const ids = JSON.stringify(replacedIds);
    const listed = "(SELECT value FROM json_each(?1))";
    const known = await d1
      .prepare(
        `SELECT count(*) AS n FROM search_index_rows AS r JOIN content_fts AS f ON f.rowid = r.fts_rowid WHERE r.content_id IN ${listed} AND f.content_id = r.content_id`,
      )
      .bind(ids)
      .first<{ n: number }>();
    // 有一筆沒登記在哪一列,就整個掃一次(同 indexContentEntry 的退路)。
    const where =
      known?.n === replacedIds.length
        ? `rowid IN (SELECT fts_rowid FROM search_index_rows WHERE content_id IN ${listed}) AND content_id IN ${listed}`
        : `content_id IN ${listed}`;
    statements.push(
      d1.prepare(`DELETE FROM content_fts WHERE ${where}`).bind(ids),
      d1.prepare(`DELETE FROM search_index_rows WHERE content_id IN ${listed}`).bind(ids),
    );
  }
  await d1.batch(statements);
}

/** 連內容一起移除插件之後:它的文字也不留在索引裡(搜尋查不到,但字還在資料庫)。 */
export async function removeExtensionIndex(extId: string): Promise<void> {
  await getDB().prepare("DELETE FROM content_fts WHERE type_key LIKE ?1").bind(`${extId}.%`).run();
}

/** drizzle 把 D1 的錯誤包在 cause 裡,所以沿著 cause 找。 */
function isMissingRowTable(error: unknown): boolean {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    if (/no such table:\s*(main\.)?search_index_rows/.test(e.message)) return true;
  }
  return false;
}

/** contents.data 欄 → 物件;壞掉的 JSON 當成空內容(照樣有一筆索引)。 */
function parseEntryData(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** contents 全表 → 重建 content_fts(先清空)。匯出供未來 admin 手動 reindex 呼叫。 */
export async function reindexAll(): Promise<number> {
  await db().run(sql`DELETE FROM content_fts`);
  const rows = await db().all<{
    id: string;
    type: string;
    locale: string;
    data: string;
  }>(sql`SELECT id, type, locale, data FROM contents`);
  let indexed = 0;
  for (const row of rows) {
    await insertStatement(row.id, row.type, row.locale, parseEntryData(row.data)).run();
    indexed++;
  }
  await markComplete(Date.now());
  return indexed;
}

// ---- 補齊索引 ----
//
// 剛套用 migration、剛還原備份(`cms restore` 只重建空的索引表)、或某次寫入時索引失敗,都會讓 contents 有、
// 索引沒有。找出它們要把兩張表整個比一遍,所以不是每次搜尋都比。每次搜尋只看兩件事(索引裡一列,加最新
// RECENT 筆內容):
//   - 索引裡有沒有「比對過了」的記號(rowid 0,時間記在 locale 欄)。記號放在索引裡面而不是別的表:還原備份時
//     普通的表照樣複製回來,只有索引是空的,記號跟著消失,下一次搜尋就會整個比一遍。
//   - 最新的幾筆內容有沒有登記在 search_index_rows:剛建立、索引卻沒寫成的那一筆馬上補得到。
// 其餘的(例如有人直接改資料庫)最晚 FULL_CHECK_MS 之後補上。
const MARKER_ROWID = 0;
const RECENT = 20;
const FULL_CHECK_MS = 24 * 60 * 60_000;

/** 登記每一筆內容的 rowid,並在索引裡留下「比對過了」的記號。 */
async function markComplete(now: number): Promise<void> {
  try {
    await getDB().batch([
      getDB()
        .prepare(
          "INSERT INTO search_index_rows (content_id, fts_rowid) SELECT content_id, MAX(rowid) FROM content_fts WHERE rowid > ?1 GROUP BY content_id ON CONFLICT(content_id) DO UPDATE SET fts_rowid = excluded.fts_rowid",
        )
        .bind(MARKER_ROWID),
      getDB()
        .prepare("INSERT OR REPLACE INTO content_fts (rowid, content_id, type_key, locale, title, body) VALUES (?1, '', '', ?2, '', '')")
        .bind(MARKER_ROWID, String(now)),
    ]);
  } catch (error) {
    // 0032 還沒套用:沒有登記表,每次搜尋都整個比一遍(同以前)。
    if (!isMissingRowTable(error)) throw error;
  }
}

/** 這次搜尋可以不必整個比一遍。 */
async function indexLooksComplete(now: number): Promise<boolean> {
  try {
    const rows = await db().all<{ checkedAt: string | null; gap: number }>(sql`
      SELECT
        (SELECT locale FROM content_fts WHERE rowid = ${MARKER_ROWID} AND content_id = '') AS checkedAt,
        EXISTS (
          SELECT 1 FROM (SELECT id FROM contents ORDER BY rowid DESC LIMIT ${RECENT}) AS recent
          WHERE NOT EXISTS (SELECT 1 FROM search_index_rows AS r WHERE r.content_id = recent.id)
        ) AS gap
    `);
    const checkedAt = Number(rows[0]?.checkedAt ?? NaN);
    return rows[0]?.gap === 0 && now - checkedAt < FULL_CHECK_MS;
  } catch (error) {
    if (!isMissingRowTable(error)) throw error;
    return false;
  }
}

// 一次搜尋最多補幾筆、每個 INSERT 帶幾筆。D1 一個語句最多 100 個參數(一筆 5 個),
// Free plan 一個請求最多 50 個查詢;更大的站分幾次搜尋補完。
const BACKFILL_MAX = 800;
const BACKFILL_CHUNK = 20;

/**
 * 惰性 backfill:contents 有、content_fts 沒有的那幾筆,搜尋前補進索引。使得無需手動 reindex 步驟。
 *
 * 不能只看「索引是不是空的」:還原之後有人先存了一篇再搜尋,索引就有一筆,其他全部永遠搜不到。
 */
async function maybeBackfill(): Promise<void> {
  const now = Date.now();
  if (await indexLooksComplete(now)) return;
  const missing = await db().all<{ id: string; type: string; locale: string; data: string }>(
    sql`SELECT id, type, locale, data FROM contents WHERE id NOT IN (SELECT content_id FROM content_fts) LIMIT ${BACKFILL_MAX}`,
  );
  for (let i = 0; i < missing.length; i += BACKFILL_CHUNK) {
    const chunk = missing.slice(i, i + BACKFILL_CHUNK);
    const values = chunk.map((row) => {
      const { title, body } = extractSearchText(parseEntryData(row.data));
      return sql`(${row.id}, ${row.type}, ${row.locale}, ${segmentCjk(title)}, ${segmentCjk(body)})`;
    });
    // 寫入當下再確認一次還是缺的:同一時間正在存檔的那一篇可能剛補上自己的索引。
    await db().run(sql`
      INSERT INTO content_fts (content_id, type_key, locale, title, body)
      SELECT column1, column2, column3, column4, column5 FROM (VALUES ${sql.join(values, sql`, `)})
      WHERE column1 NOT IN (SELECT content_id FROM content_fts)
    `);
  }
  // 補滿上限代表可能還有:不留記號,下一次搜尋接著補。
  if (missing.length < BACKFILL_MAX) await markComplete(now);
}

// ---- 查詢 ----

/**
 * 把使用者 query 淨化為安全的 FTS5 MATCH 字串:每個 term 以雙引號包起(中和 - " * ( )
 * OR NOT 等 FTS5 運算子),term 內的雙引號以 "" 跳脫。無字母/數字的 term(純標點)剔除。
 * 最後一個 term 加 `*` 做 prefix match(as-you-type 手感)。無有效 term → null。
 */
export function buildMatchQuery(raw: string): string | null {
  const terms = raw.trim().split(/\s+/).filter(Boolean);
  const quoted: string[] = [];
  for (const term of terms) {
    if (!/[\p{L}\p{N}]/u.test(term)) continue; // 純標點/運算子:剔除
    // CJK term 先逐字切開再整包引號包起 → FTS5 phrase,要求 token 連續出現。
    // 「我們」→ "我 們",精準命中「關於我們」而非任何含「我」與「們」的文件。
    const seg = segmentCjk(term);
    quoted.push(`"${seg.replace(/"/g, '""')}"`);
  }
  if (quoted.length === 0) return null;
  quoted[quoted.length - 1] = `${quoted[quoted.length - 1]}*`; // prefix on last term
  return quoted.join(" ");
}

export interface SearchResult {
  id: string;
  typeKey: string;
  /** 該筆內容的 locale(migrations/0011)。雙語站據此區分兩筆同名譯本。 */
  locale: string;
  title: string;
  snippet: string;
  status: "draft" | "published";
  updatedAt: number;
}

interface SearchRow {
  id: string;
  typeKey: string;
  locale: string;
  status: string;
  updatedAt: number;
  title: string | null;
  snippet: string | null;
}

/**
 * 執行搜尋:淨化 query → 惰性 backfill → FTS MATCH JOIN 回 contents 取 status/updatedAt。
 * 依 bm25 rank 排序(相關度優先),limit 由呼叫端 clamp(此處再夾一次上限防呆)。
 * query 過短或無有效 term → 空陣列。
 */
export async function searchContent(
  rawQuery: string,
  limit: number,
): Promise<SearchResult[]> {
  const q = rawQuery.trim();
  if (q.length < MIN_QUERY_LENGTH) return [];
  const match = buildMatchQuery(q);
  if (!match) return [];

  const safeLimit = Math.min(
    Math.max(1, Math.floor(Number.isFinite(limit) ? limit : DEFAULT_SEARCH_LIMIT)),
    MAX_SEARCH_LIMIT,
  );

  await maybeBackfill();

  // ⚠️ snippet() 的第二個參數是**欄位序號**。migrations/0011 在 type_key 之後插入
  // locale,故欄位序變成 0=content_id 1=type_key 2=locale 3=title 4=body ——
  // body 從 3 移到 4。這種東西改錯不會報錯,只會安靜地對錯欄位取片段。
  const rows = await db().all<SearchRow>(sql`
    SELECT
      c.id AS id,
      c.type AS typeKey,
      c.locale AS locale,
      c.status AS status,
      c.updated_at AS updatedAt,
      content_fts.title AS title,
      snippet(content_fts, 4, '', '', '…', 12) AS snippet
    FROM content_fts
    JOIN contents AS c ON c.id = content_fts.content_id
    WHERE content_fts MATCH ${match}
    ORDER BY rank
    LIMIT ${safeLimit}
  `);

  return rows.map((row) => {
    // 存進 FTS 的 title/body 是 CJK 逐字切開過的,顯示前要還原(見 segmentCjk 說明)。
    const title = unsegmentCjk(row.title ?? "");
    const rawSnippet = unsegmentCjk(row.snippet ?? "");
    const snippet = rawSnippet.length > 0 ? rawSnippet : title;
    return {
      id: row.id,
      typeKey: row.typeKey,
      locale: row.locale,
      title,
      snippet,
      status: row.status === "published" ? "published" : "draft",
      updatedAt: row.updatedAt,
    };
  });
}
