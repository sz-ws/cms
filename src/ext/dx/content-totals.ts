import { sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { db } from "@/lib/db";
import { contents, heartbeats } from "@/lib/schema";

// 列表的總數。count(*) 要讀完整個類型(2,000 篇文章 = 每翻一頁、每一次 Content API 都讀 2,000 列),而總數只在
// 這個類型的內容變過之後才會不同。所以每個 isolate 記得上次數到幾筆,以及那時這個類型的「版本」:
//
//   u = 這個類型的 MAX(updated_at)(索引 contents_type_updated,一列)。新增、修改、發佈、還原都會推動它;
//   d = 刪了幾次(heartbeats 的一列,totalsChanged 寫的)。刪掉的不是最新那一筆時,u 看不出來。
//
// 版本與這一頁的列在同一個 D1 batch 裡讀,對不上就在同一句 SQL 裡重數 —— 所以寫入之後的下一次讀就是新的總數,
// 不是 TTL,也不多一趟來回。只有不經過 core、直接用 SQL 刪掉的內容看不出來,最晚 MAX_AGE_MS 之後重數。

type Conn = ReturnType<typeof db>;

const MAX_AGE_MS = 5 * 60_000;
/** 版本這麼新就先不記:同一毫秒、或時鐘差一點的另一筆寫入可能還在路上。時間在未來的(匯入的內容)也不記。 */
const SETTLED_MS = 2_000;
/** 篩選條件是呼叫端給的(Content API),所以要有上限。 */
const REMEMBERED_MAX = 500;

interface Remembered { n: number; u: number; d: number; at: number }
const remembered = new Map<string, Remembered>();
/** 這個資料庫沒有 heartbeats 表(migrations/0018 之前):每次都數。 */
let unversioned = false;

const markerKey = (type: string) => `core.content.removed.${type}`;

const dialect = new SQLiteSyncDialect();

/** 一頁的列與符合 `where` 的總數,一趟來回、同一個時間點。`where` 只能選這個類型的內容。 */
export async function rowsWithTotal<Row>(
  conn: Conn,
  type: string,
  where: SQL,
  rows: BatchItem<"sqlite"> & PromiseLike<Row[]>,
): Promise<{ rows: Row[]; total: number }> {
  const counted = sql`(SELECT count(*) FROM ${contents} WHERE ${where})`;
  if (unversioned) {
    const [page, count] = await conn.batch([rows, conn.select({ n: sql<number>`n` }).from(sql`(SELECT ${counted} AS n)`)]);
    return { rows: page as Row[], total: count[0]?.n ?? 0 };
  }

  const { sql: text, params } = dialect.sqlToQuery(where);
  const key = JSON.stringify([type, text, params]);
  const now = Date.now();
  const last = remembered.get(key);
  const known = last && now - last.at < MAX_AGE_MS ? last : null;
  const version = sql`(SELECT
    coalesce((SELECT max(updated_at) FROM ${contents} WHERE type = ${type}), 0) AS u,
    coalesce((SELECT at FROM ${heartbeats} WHERE key = ${markerKey(type)}), 0) AS d) AS v`;
  const statement = conn
    .select({
      u: sql<number>`v.u`,
      d: sql<number>`v.d`,
      n: sql<number | null>`CASE WHEN v.u = ${known?.u ?? null} AND v.d = ${known?.d ?? null} THEN NULL ELSE ${counted} END`,
    })
    .from(version);
  try {
    const [page, [found]] = await conn.batch([rows, statement]);
    const total = found?.n ?? known?.n ?? 0;
    if (found && found.n !== null) {
      if (remembered.size >= REMEMBERED_MAX) remembered.clear();
      if (found.u < now - SETTLED_MS) remembered.set(key, { n: found.n, u: found.u, d: found.d, at: now });
      else remembered.delete(key);
    }
    return { rows: page as Row[], total };
  } catch (error) {
    if (!/no such table: heartbeats/.test(`${String(error)} ${String((error as { cause?: unknown }).cause)}`)) throw error;
    unversioned = true;
    return rowsWithTotal(conn, type, where, rows);
  }
}

/** 這個類型少了內容,或有一筆的 updated_at 不是現在(排程發佈):別的 isolate 記得的總數作廢。best-effort,永不 throw。 */
export async function totalsChanged(type: string): Promise<void> {
  try {
    await db()
      .insert(heartbeats)
      .values({ key: markerKey(type), at: 1 })
      .onConflictDoUpdate({ target: heartbeats.key, set: { at: sql`${heartbeats.at} + 1` } });
  } catch (error) {
    console.error("[content] could not mark a removal; totals may lag a few minutes", type, error);
  }
}
