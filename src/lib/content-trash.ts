import { and, desc, eq, getTableColumns, getTableName, like, lte, sql, type SQL } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { getDB } from "./cf";
import { db } from "./db";
import {
  contentRevisions,
  contents,
  contentSubmissions,
  contentTranslations,
  contentTrash,
  contentTrashRevisions,
  users,
} from "./schema";
import { currentActorId } from "./revisions";
import { TRASH_KEEP_MS } from "./trash-window";
import { agentWriteScope } from "./write-origin";

// 垃圾桶的資料層(migrations/0031)。刪除 = 整列連同版本紀錄從 contents 搬到 content_trash,一個
// D1 batch 做完:不會兩邊都有,也不會兩邊都沒有。這是唯一讀寫那兩張表的檔案
// (test/content-trash.test.ts 會擋),其餘的程式不必知道有垃圾桶。
//
// 這裡只搬資料。hook、全文索引、頁面快取由 CoreContentProvider.delete / restore 負責。

export interface TrashedEntry {
  id: string;
  type: string;
  locale: string;
  translationGroup: string;
  slug: string | null;
  /** 刪除前的狀態。 */
  status: "draft" | "published";
  data: Record<string, unknown>;
  createdAt: number;
  deletedAt: number;
  /** 查無使用者(或匿名、背景工作)是 null。 */
  deletedByName: string | null;
  deletedOrigin: "person" | "assistant" | "mcp" | null;
}

function parse(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// ---- 搬列 ----

/** 搬的時候由這裡給值、不照抄的欄位。 */
const NOT_COPIED = { contents: ["publish_at"], trash: ["translation", "submission", "deleted_at", "deleted_by", "deleted_origin"] };

const columnNames = (table: SQLiteTable): string[] => Object.values(getTableColumns(table)).map((c) => c.name);

/** 兩張同名欄位的表共有的欄位(SQL 清單)。之後兩邊都加了新欄位就自動跟著搬。 */
const CONTENT_COLUMNS = columnNames(contentTrash).filter((c) => !NOT_COPIED.trash.includes(c));
const REVISION_COLUMNS = columnNames(contentTrashRevisions);

const quoted = (names: readonly string[]): string => names.map((n) => `"${n}"`).join(", ");

/** 測試用:contents / content_revisions 有、垃圾桶那邊卻沒有的欄位。有的話,刪除會弄丟它。 */
export function columnsTrashWouldLose(): string[] {
  const missing = (from: SQLiteTable, to: SQLiteTable, except: string[]) => {
    const has = new Set([...columnNames(to), ...except]);
    return columnNames(from).filter((c) => !has.has(c));
  };
  return [
    ...missing(contents, contentTrash, NOT_COPIED.contents),
    ...missing(contentRevisions, contentTrashRevisions, []),
  ];
}

// 以下是純 SQL:drizzle 的 D1 batch 收不下帶參數的 INSERT … SELECT。?1 一律是 type,?2 是 id。

/** 掛在這一筆上的側表那一列 → JSON(沒有就是 NULL)。欄位照名字全收。 */
function sideRow(table: SQLiteTable): string {
  const pairs = columnNames(table).map((c) => `'${c}', s."${c}"`).join(", ");
  return `(SELECT json_object(${pairs}) FROM "${getTableName(table)}" AS s WHERE s."content_id" = c."id")`;
}

/** sideRow 的反向:JSON → 側表一列。沒有存過的(NULL)插入 0 列。 */
function restoreSideRow(table: SQLiteTable, column: "translation" | "submission"): string {
  const names = columnNames(table);
  const values = names.map((c) => `json_extract("${column}", '$.${c}')`).join(", ");
  return `INSERT INTO "${getTableName(table)}" (${quoted(names)}) SELECT ${values} FROM "content_trash" WHERE "type" = ?1 AND "id" = ?2 AND "${column}" IS NOT NULL`;
}

const MINE = `IN (SELECT "id" FROM "contents" WHERE "type" = ?1 AND "id" = ?2)`;
const MINE_IN_TRASH = `IN (SELECT "id" FROM "content_trash" WHERE "type" = ?1 AND "id" = ?2)`;

/** contents 那一列與掛在它上面的東西。外鍵有 CASCADE,仍然明確刪:不靠 D1 有沒有開外鍵檢查。 */
const REMOVE_ENTRY = [
  `DELETE FROM "content_revisions" WHERE "content_id" ${MINE}`,
  `DELETE FROM "content_translations" WHERE "content_id" ${MINE}`,
  `DELETE FROM "content_submissions" WHERE "content_id" ${MINE}`,
  `DELETE FROM "contents" WHERE "type" = ?1 AND "id" = ?2 RETURNING "status", "data"`,
];
const REMOVE_TRASHED = [
  `DELETE FROM "content_trash_revisions" WHERE "content_id" ${MINE_IN_TRASH}`,
  `DELETE FROM "content_trash" WHERE "type" = ?1 AND "id" = ?2`,
];

/** 一次做完(D1 的 batch 是一個交易)。回傳每一句動到幾列,與它 RETURNING 的列。 */
async function atomically(statements: readonly { sql: string; binds: unknown[] }[]): Promise<{ changes: number; rows: unknown[] }[]> {
  const d1 = getDB();
  const results = await d1.batch(statements.map((s) => d1.prepare(s.sql).bind(...s.binds)));
  return results.map((r) => ({ changes: r.meta.changes, rows: r.results }));
}

/** 離開 contents 的那一列,在離開的那一刻。 */
export interface RemovedEntry {
  status: "draft" | "published";
  data: Record<string, unknown>;
}

/** REMOVE_ENTRY 最後一句刪掉的那一列;那一筆不在就是 null。 */
function removed(results: { rows: unknown[] }[]): RemovedEntry | null {
  const row = results[results.length - 1].rows[0] as { status: string; data: string } | undefined;
  return row ? { status: row.status === "published" ? "published" : "draft", data: parse(row.data) } : null;
}

/** 搬進垃圾桶。回傳搬走的那一筆(不在就是 null)。失敗會丟錯,而且什麼都沒動。 */
export async function moveToTrash(type: string, id: string, now: number = Date.now()): Promise<RemovedEntry | null> {
  const agent = agentWriteScope();
  const actorId = agent?.actorId ?? (await currentActorId());
  const origin = agent ? agent.origin.kind : actorId ? "person" : null;
  const results = await atomically([
    {
      // 外鍵要對得上:帳號剛被刪掉的那種 id 寫成 NULL。
      sql: `INSERT OR REPLACE INTO "content_trash" (${quoted(CONTENT_COLUMNS)}, "translation", "submission", "deleted_at", "deleted_by", "deleted_origin")
        SELECT ${CONTENT_COLUMNS.map((n) => `c."${n}"`).join(", ")}, ${sideRow(contentTranslations)}, ${sideRow(contentSubmissions)},
          ?3, (SELECT u."id" FROM "users" AS u WHERE u."id" = ?4), ?5
        FROM "contents" AS c WHERE c."type" = ?1 AND c."id" = ?2`,
      binds: [type, id, now, actorId, origin],
    },
    {
      sql: `INSERT OR REPLACE INTO "content_trash_revisions" (${quoted(REVISION_COLUMNS)})
        SELECT ${quoted(REVISION_COLUMNS)} FROM "content_revisions" WHERE "content_id" ${MINE}`,
      binds: [type, id],
    },
    ...REMOVE_ENTRY.map((sql) => ({ sql, binds: [type, id] })),
  ]);
  return removed(results);
}

/** 不經垃圾桶直接刪(保留期限到了的訪客資料)。 */
export async function deleteForGood(type: string, id: string): Promise<RemovedEntry | null> {
  return removed(await atomically(REMOVE_ENTRY.map((sql) => ({ sql, binds: [type, id] }))));
}

/** 垃圾桶裡的一筆;不在就是 null。 */
export async function getTrashed(type: string, id: string): Promise<TrashedEntry | null> {
  return (await selectTrash(and(eq(contentTrash.type, type), eq(contentTrash.id, id)), 1, 0))[0] ?? null;
}

/** 還原時由這裡給值的欄位,其餘照抄。 */
const RESTORED: Record<string, string> = {
  slug: "?3",
  translation_group: "?4",
  status: "'draft'",
  updated_at: "?5",
};

/**
 * 搬回 contents:草稿、沒有排程、用給的 slug 與翻譯群組(佔用由 provider 先查好)。版本紀錄與側表
 * 一起回去。回傳有沒有搬(剛好被別人還原或清掉就是 false)。
 */
export async function moveOutOfTrash(
  { type, id }: Pick<TrashedEntry, "id" | "type">,
  place: { slug: string | null; translationGroup: string },
  now: number,
): Promise<boolean> {
  const values = CONTENT_COLUMNS.map((name) => RESTORED[name] ?? `"${name}"`).join(", ");
  const mine = [type, id];
  const [moved] = await atomically([
    {
      sql: `INSERT INTO "contents" (${quoted(CONTENT_COLUMNS)}) SELECT ${values} FROM "content_trash" WHERE "type" = ?1 AND "id" = ?2`,
      binds: [type, id, place.slug, place.translationGroup, now],
    },
    {
      sql: `INSERT INTO "content_revisions" (${quoted(REVISION_COLUMNS)})
        SELECT ${quoted(REVISION_COLUMNS)} FROM "content_trash_revisions" WHERE "content_id" ${MINE_IN_TRASH}`,
      binds: mine,
    },
    { sql: restoreSideRow(contentTranslations, "translation"), binds: mine },
    { sql: restoreSideRow(contentSubmissions, "submission"), binds: mine },
    ...REMOVE_TRASHED.map((sql) => ({ sql, binds: mine })),
  ]);
  return moved.changes > 0;
}

// ---- 垃圾桶頁 ----

async function selectTrash(where: SQL | undefined, limit: number, offset: number): Promise<TrashedEntry[]> {
  const rows = await db()
    .select({
      id: contentTrash.id,
      type: contentTrash.type,
      locale: contentTrash.locale,
      translationGroup: contentTrash.translationGroup,
      slug: contentTrash.slug,
      status: contentTrash.status,
      data: contentTrash.data,
      createdAt: contentTrash.createdAt,
      deletedAt: contentTrash.deletedAt,
      deletedByName: users.name,
      deletedOrigin: contentTrash.deletedOrigin,
    })
    .from(contentTrash)
    .leftJoin(users, eq(users.id, contentTrash.deletedBy))
    .where(where)
    .orderBy(desc(contentTrash.deletedAt), desc(contentTrash.id))
    .limit(limit)
    .offset(offset);
  return rows.map((row) => ({
    ...row,
    status: row.status === "published" ? "published" : "draft",
    data: parse(row.data),
  }));
}

/** 一種內容的垃圾桶,最近刪的在前。過了期限、還沒輪到清除的不列。 */
export async function listTrash(
  type: string,
  opts: { page?: number; perPage?: number; now?: number } = {},
): Promise<{ items: TrashedEntry[]; total: number }> {
  const perPage = Math.min(Math.max(1, Math.floor(opts.perPage ?? 20)), 100);
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const where = inTrash(type, opts.now ?? Date.now());
  const [items, total] = await Promise.all([
    selectTrash(where, perPage, (page - 1) * perPage),
    db().$count(contentTrash, where),
  ]);
  return { items, total };
}

const inTrash = (type: string, now: number) =>
  and(eq(contentTrash.type, type), sql`${contentTrash.deletedAt} > ${now - TRASH_KEEP_MS}`);

/** 一種內容的垃圾桶裡有幾筆(列表上的連結用)。讀不到就當 0:列表不該因此打不開。 */
export async function countTrash(type: string, now: number = Date.now()): Promise<number> {
  try {
    return await db().$count(contentTrash, inTrash(type, now));
  } catch (e) {
    console.error("[trash] count failed", type, e);
    return 0;
  }
}

/** 這些 id 裡還在垃圾桶(看得到、還原得回來)的。 */
export async function trashedAmong(ids: readonly string[], now: number = Date.now()): Promise<Set<string>> {
  const rows = await db()
    .select({ id: contentTrash.id })
    .from(contentTrash)
    .where(
      and(
        sql`${contentTrash.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
        sql`${contentTrash.deletedAt} > ${now - TRASH_KEEP_MS}`,
      ),
    );
  return new Set(rows.map((row) => row.id));
}

/** 從垃圾桶永久刪除一筆。回傳那一筆在不在。 */
export async function deleteTrashed(type: string, id: string): Promise<boolean> {
  const [, gone] = await atomically(REMOVE_TRASHED.map((sql) => ({ sql, binds: [type, id] })));
  return gone.changes > 0;
}

// ---- 清除 ----

/** 移除插件並選擇連內容一起刪時,垃圾桶裡它的內容也刪(放進同一個 batch)。 */
export function purgeExtensionTrash(extId: string) {
  return db().delete(contentTrash).where(like(contentTrash.type, `${extId}.%`));
}

/** 過了期限的真的刪掉(src/lib/jobs.ts 的 trash-purge)。回傳刪了幾筆。 */
export async function purgeTrash(now: number): Promise<number> {
  const conn = db();
  const expired = lte(contentTrash.deletedAt, now - TRASH_KEEP_MS);
  const [, gone] = await conn.batch([
    conn
      .delete(contentTrashRevisions)
      .where(sql`${contentTrashRevisions.contentId} IN (SELECT ${contentTrash.id} FROM ${contentTrash} WHERE ${expired})`),
    conn.delete(contentTrash).where(expired).returning({ id: contentTrash.id }),
  ]);
  return gone.length;
}
