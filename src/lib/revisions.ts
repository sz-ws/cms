import { nanoid } from "nanoid";
import { and, desc, eq, inArray } from "drizzle-orm";
import { getDB } from "./cf";
import { db } from "./db";
import { contentRevisions, users } from "./schema";
import { getSetting } from "./settings";
import { getSessionUser } from "./auth";
import { agentWriteScope, type CapturedRevision } from "./write-origin";

// 內容版本歷史(migrations/0010_content_revisions.sql)的資料層:擷取、修剪、讀取
// 收斂在這裡,寫入路徑(CoreContentProvider)只呼叫 captureRevision()。還原(寫入
// 動作,需自備 hook / FTS / cache 副作用)住隔壁的 ./revision-restore。
//
// ── 三個設計決策(理由寫在這,不要靠猜)────────────────────────────────────
//
// 1) 儲存形狀 = **完整快照**,不是 diff。
//    content row 是小份 JSON document,而 D1 的成本模型是「往返次數」而非位元組。
//    diff 鏈要還原任一版本得沿鏈讀 O(n) 次(每次都是一趟網路),還得自備一套永遠不能
//    有 bug 的 diff/patch,且鏈中任何一列壞掉,它之後的所有版本一起失效。快照是一次
//    讀取、還原邏輯 = 覆寫,壞掉的列只影響它自己。體積上限由保留策略(下方)管,
//    不由 diff 管。
//
// 2) 保留策略 = **每個 content row 保留最新 N 筆**(`core.revisions.keep`,預設 20;
//    0 = 完全停用擷取)。不用純年齡制:一年只改一次的頁面在年齡制下會把歷史清空,
//    而那正是客戶最可能弄壞、最需要 undo 的頁面。每列上限也讓最壞情況可算
//    (content 列數 × N),不會被單一被瘋狂編輯的頁面拖垮整張表。
//    0028 起 N 是**人的版本與 AI 的版本各算各的**:助理一次改二十遍,也擠不掉人存的那幾版。
//    另外,每個發佈過的 slug 都留最新一筆(最多 REVISION_ADDRESS_CAP 個),舊網址才找得到
//    現在的網址(./forwarding-address.ts)。
//
// 3) 何時產生一筆 = **create 一定產生;update 在合併視窗內就地覆寫最新那筆**
//    (`core.revisions.coalesceMs`,預設 5 分鐘)。合併只在「都是人寫的而且是同一個人、
//    狀態沒變、上一筆本身就是 update」同時成立時才發生,所以:
//      - 編輯者連按十次儲存 = 1 筆,不是 10 筆(這就是「打字不該產生 200 列」的解)。
//      - 換人編輯 → 一定新開一筆(誰改的必須答得出來)。
//      - draft⇄published 的狀態轉換 → 一定新開一筆(那是有意義的檢查點)。
//      - AI 的寫入(後台助理、AI 連線)不併進任何一筆,也沒有東西會併進它(0028)。助理跑在
//        管理員自己的 session 底下,只比「同一個人」會把人剛存的版本蓋掉;而且每一次 AI 寫入
//        都要能單獨復原,所以連它自己的連續寫入也不合併。
//      - 已發佈的內容換了 slug → 一定新開一筆(舊 slug 是發佈過的網址,不能被蓋掉)。
//      - create 那筆(初始狀態)永不被覆寫,所以「回到最初」永遠做得到。
//    restore 也一定新開一筆:還原不銷毀歷史,被還原掉的那個壞版本仍留在列表裡,
//    直到被保留數修掉為止(也就是 undo 可以 redo)。
//
// 刪除內容時整份版本紀錄跟著搬進垃圾桶,還原時搬回來(./content-trash.ts)。
//
// ── publish-due(排程發佈)刻意不留版本 ────────────────────────────────────
// src/lib/jobs.ts 的 publish-due 是機器驅動的狀態翻轉:它只把到期的 draft 改成
// published 並清掉 publish_at,**不動 data 一個位元組**。人類上一次編輯時的快照已經
// 完整記在歷史裡,再多記一筆只是同一份內容換個 status,對「客戶把頁面改壞了要回頭」
// 這件事沒有任何幫助,卻會在每個排程站台上白白吃掉保留額度(預設 20 筆之一)。
// 版本歷史記的是**人做的內容變更**,排程只是把那個變更在約定時間放出去。
// 例外(0028):排程發佈之後的下一次寫入若需要「寫入前的樣子」—— AI 的寫入要能復原、或是
// 已發佈的 slug 要換掉 —— 而最新的版本對不上,就先補一筆寫入前的快照(見 captureRevision 的
// before)。只在需要時補,所以排程本身仍然不吃保留額度。
// (一致性檢查:透過 provider.update() 送出的 status 改變確實會留版本 —— 那是人按的,
//  而且同一次寫入可能一起改了 data。兩者的分野是「誰改的、有沒有改內容」,不是
//  「status 有沒有變」。)
//
// ── 失敗語意 ───────────────────────────────────────────────────────────────
// 擷取是 **best-effort**,與 CoreContentProvider 的 FTS 索引同哲學:歷史寫失敗
// (migration 尚未套用、表不存在、actor FK 對不上)絕不連累內容本身的寫入 —— 對一個
// 交付給客戶自己編輯的 CMS 來說,「存不進去」比「這次沒留下歷史」嚴重得多。失敗一律
// console.error,不 throw。還原(restoreRevision)反過來:那是使用者明確要求的動作,
// 失敗必須讓呼叫端知道,故照常拋。

/** `core.revisions.keep` 預設值:每個 content row 保留幾筆。 */
export const DEFAULT_REVISION_KEEP = 20;
/** keep 的硬上限:設定值再離譜也不會超過(單列歷史的成本上界)。 */
export const REVISION_KEEP_CEILING = 200;
/** `core.revisions.coalesceMs` 預設值:5 分鐘內同一人的連續 update 合併成一筆。 */
export const DEFAULT_REVISION_COALESCE_MS = 5 * 60_000;
/** coalesce 視窗的硬上限:24 小時(再長就等於整天只留一筆,失去 undo 意義)。 */
export const REVISION_COALESCE_CEILING_MS = 24 * 60 * 60_000;

/** 每個 content row 最多替幾個發佈過的 slug 留住版本(超出 keep 的部分)。 */
export const REVISION_ADDRESS_CAP = 50;
/** 列表一次最多幾筆:人與 AI 各一份上限,加上為舊網址留的。 */
const REVISION_LIST_MAX = 2 * REVISION_KEEP_CEILING + REVISION_ADDRESS_CAP;

export type RevisionReason = "create" | "update" | "restore";

/** 誰寫的。null = 不知道(0028 之前的版本,或沒有登入者的寫入)。 */
export type RevisionOrigin = "person" | "assistant" | "mcp" | null;

/** 版本列表用的輕量投影(不含 data 快照本身,列表不需要整份文件)。 */
export interface RevisionSummary {
  id: string;
  contentId: string;
  type: string;
  slug: string | null;
  status: string;
  publishAt: number | null;
  reason: RevisionReason;
  createdAt: number;
  /** users 表 join 出的名字;查無使用者 → null(絕不外露內部 user id)。 */
  actorName: string | null;
  origin: RevisionOrigin;
  /** origin = "mcp" 時那個 App 的名字(可能是空字串:App 沒報名字)。 */
  originApp: string | null;
}

/** 單筆版本的完整內容(summary + JSON 快照)。 */
export interface RevisionDetail extends RevisionSummary {
  data: Record<string, unknown>;
}

interface CaptureInput {
  contentId: string;
  type: string;
  slug: string | null;
  status: string;
  publishAt: number | null;
  data: Record<string, unknown>;
  reason: RevisionReason;
  /** 寫入前的樣子。最新的版本對不上而且之後會用到時,先補一筆(見檔頭 publish-due 的例外)。 */
  before?: {
    slug: string | null;
    status: string;
    data: Record<string, unknown>;
    updatedAt: number;
  };
  /** 明確指定寫入者;省略 → AI 寫入的執行者,再來是當次 request session(都沒有 → null)。 */
  actorId?: string | null;
  /** 測試/確定性用;省略 → Date.now()。 */
  now?: number;
}

/** 設定值 → 合法整數(非數字 / 負數 / NaN 一律回退預設),並夾在上限內。 */
function clampInt(raw: unknown, fallback: number, ceiling: number): number {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number.parseInt(raw, 10)
        : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(Math.floor(n), ceiling);
}

/**
 * 每列保留筆數。0 = 停用版本歷史(不寫、不修剪;既有列留著不動,重新開啟即回來)。
 *
 * 走 settings.ts 的公開 API(getSetting,整包 settings 已有 per-request + module 級
 * 快取,這裡不另外做快取)。此 key **尚未**登記進 CORE_SETTINGS,所以還不會出現在
 * /admin/settings 表單上 —— 見 README of this change:登記那一行屬於 settings.ts,
 * 該檔案目前由別的工作佔用,不在此改動。
 */
export async function revisionKeep(): Promise<number> {
  return readSetting(
    "core.revisions.keep",
    DEFAULT_REVISION_KEEP,
    REVISION_KEEP_CEILING,
  );
}

/** 連續 update 的合併視窗(毫秒)。0 = 不合併,每次 update 都新開一筆。 */
export async function revisionCoalesceMs(): Promise<number> {
  return readSetting(
    "core.revisions.coalesceMs",
    DEFAULT_REVISION_COALESCE_MS,
    REVISION_COALESCE_CEILING_MS,
  );
}

/**
 * 讀一個數值 setting;讀取本身失敗一律回退預設值。
 * 這兩支會被 CoreContentProvider.update() 在寫入路徑上直接呼叫(用來決定要不要多讀
 * 一次 publishAt),所以它們**不能**是內容儲存的新失敗點 —— 與檔頭的 best-effort
 * 原則一致:歷史的設定讀不到,頂多回到預設行為,不會讓使用者存不了東西。
 */
async function readSetting(
  key: string,
  fallback: number,
  ceiling: number,
): Promise<number> {
  let raw: unknown;
  try {
    raw = await getSetting<unknown>(key, undefined);
  } catch (e) {
    console.error(`[revisions] setting read failed key=${key}`, e);
    return fallback;
  }
  if (raw === undefined) return fallback;
  return clampInt(raw, fallback, ceiling);
}

/**
 * 當次 request 的 session user id。沒有 request context(cron / scheduled / 背景任務)
 * 或未登入(public:true 的匿名建立)→ null。cookies() 在 request scope 外會 throw,
 * 故整段包 try/catch —— 取不到寫入者不該讓寫入失敗。
 */
export async function currentActorId(): Promise<string | null> {
  try {
    const user = await getSessionUser();
    return user?.id ?? null;
  } catch {
    return null;
  }
}

function parseSnapshot(raw: string): Record<string, unknown> {
  try {
    const j = JSON.parse(raw) as unknown;
    if (j && typeof j === "object" && !Array.isArray(j)) {
      return j as Record<string, unknown>;
    }
  } catch {
    // 損壞的快照:以空 document 續行(同 jobs.ts parseData 哲學,不讓一列壞資料炸掉列表)。
  }
  return {};
}

/** D1 一句最多 100 個參數。 */
const PRUNE_CHUNK = 90;

/** 修剪要看的那幾欄。 */
interface PrunableRevision {
  id: string;
  slug: string | null;
  status: string;
  origin: string | null;
}

/**
 * 該修剪掉的版本(`rows` 由新到舊):人的版本與 AI 的版本各留最新的 `keep` 筆,另外每個發佈過的
 * slug 留最新一筆(最多 REVISION_ADDRESS_CAP 個 slug,近的優先)。最新的一筆一定在自己那一組的前
 * `keep` 筆裡,所以「最新 = 目前的內容」不受影響。
 */
function revisionsToPrune(rows: readonly PrunableRevision[], keep: number): string[] {
  let byPerson = 0;
  let byAi = 0;
  const addresses = new Set<string>();
  const extra: string[] = [];
  for (const row of rows) {
    const nth = (row.origin ?? "person") === "person" ? ++byPerson : ++byAi;
    // 由新到舊:第一次看到的 slug 就是那個網址最新的一筆。
    const newAddress =
      row.status === "published" && row.slug !== null && !addresses.has(row.slug) && addresses.size < REVISION_ADDRESS_CAP;
    if (newAddress) addresses.add(row.slug!);
    if (nth > keep && !newAddress) extra.push(row.id);
  }
  return extra;
}

function deleteRevisions(ids: readonly string[]) {
  const conn = db();
  return Array.from({ length: Math.ceil(ids.length / PRUNE_CHUNK) }, (_, i) =>
    conn.delete(contentRevisions).where(inArray(contentRevisions.id, ids.slice(i * PRUNE_CHUNK, (i + 1) * PRUNE_CHUNK))),
  );
}

/** 一個項目的全部版本,由新到舊,不含快照。筆數有上限(見 revisionsToPrune)。 */
const revisionHistory = (contentId: string) =>
  db()
    .select({
      id: contentRevisions.id,
      actorId: contentRevisions.actorId,
      status: contentRevisions.status,
      slug: contentRevisions.slug,
      reason: contentRevisions.reason,
      origin: contentRevisions.origin,
      createdAt: contentRevisions.createdAt,
    })
    .from(contentRevisions)
    .where(eq(contentRevisions.contentId, contentId))
    .orderBy(desc(contentRevisions.createdAt), desc(contentRevisions.id));

/** 把一個項目的版本修剪到 `keep`(規則見 revisionsToPrune),回傳刪了幾筆。 */
export async function pruneRevisions(
  contentId: string,
  keep: number,
): Promise<number> {
  if (keep <= 0) return 0;
  const extra = revisionsToPrune(await revisionHistory(contentId), keep);
  const [first, ...rest] = deleteRevisions(extra);
  if (first) await db().batch([first, ...rest]);
  return extra.length;
}

/**
 * 擷取一筆版本(post-image:存的是這次寫入**之後**的狀態,所以最新一筆恆等於目前
 * 線上的內容,還原 = 挑舊的那筆覆寫回去)。best-effort,見檔頭失敗語意。
 *
 * 回傳這次的版本與它之前那一版;版本紀錄停用或寫入失敗是 null。AI 的寫入同時記進它的範圍
 * (./write-origin.ts),稽核列從那裡拿。
 */
export async function captureRevision(input: CaptureInput): Promise<CapturedRevision | null> {
  try {
    const keep = await revisionKeep();
    if (keep <= 0) return null; // 停用。

    const agent = agentWriteScope();
    const actorId =
      input.actorId !== undefined ? input.actorId : (agent?.actorId ?? (await currentActorId()));
    const origin: RevisionOrigin = agent ? agent.origin.kind : actorId ? "person" : null;
    const payload = JSON.stringify(input.data);
    const { before } = input;

    // 每存一次檔都會來一次,所以要看的東西一趟讀完:全部版本(不含快照)就知道前一版、用過的網址、
    // 哪些該修剪。create 是第一筆,沒有前一版可看。
    let history: Awaited<ReturnType<typeof revisionHistory>> = [];
    let latestData: string | undefined;
    if (input.reason !== "create") {
      if (agent) {
        // 快照只有 AI 的寫入要比對(下面的補寫),人的寫入不必讀整份文件。
        const newest = db()
          .select({ data: contentRevisions.data })
          .from(contentRevisions)
          .where(eq(contentRevisions.contentId, input.contentId))
          .orderBy(desc(contentRevisions.createdAt), desc(contentRevisions.id))
          .limit(1);
        const [rows, [snapshot]] = await db().batch([revisionHistory(input.contentId), newest]);
        history = rows;
        latestData = snapshot?.data;
      } else {
        history = await revisionHistory(input.contentId);
      }
    }
    const latest = history[0];

    // 時間嚴格遞增:列表、修剪與復原都靠它認「前一版」,同一毫秒的兩筆只能靠隨機的 id 分先後。
    let now = Math.max(input.now ?? Date.now(), (latest?.createdAt ?? 0) + 1);
    let previousId = latest?.id ?? null;

    // 補一筆寫入前的樣子(見檔頭 publish-due 的例外)。
    const missingBefore =
      before !== undefined &&
      ((agent !== undefined &&
        !(latest &&
          latest.slug === before.slug &&
          latest.status === before.status &&
          latestData === JSON.stringify(before.data))) ||
        (before.status === "published" &&
          before.slug !== null &&
          before.slug !== input.slug &&
          !history.some((row) => row.status === "published" && row.slug === before.slug)));
    const added: (typeof contentRevisions.$inferInsert)[] = [];
    if (before && missingBefore) {
      const at = Math.max(Math.min(before.updatedAt, now - 1), (latest?.createdAt ?? 0) + 1);
      now = Math.max(now, at + 1);
      previousId = nanoid();
      added.push({
        id: previousId,
        contentId: input.contentId,
        type: input.type,
        slug: before.slug,
        status: before.status,
        publishAt: before.status === "published" ? null : input.publishAt,
        data: JSON.stringify(before.data),
        actorId: null, // 誰改成這樣的沒有紀錄,不猜。
        reason: "update",
        createdAt: at,
      });
    }

    // 合併判定(規則見檔頭 3)):只有人的 update 會併,而且只併進同一個人剛才那筆 update。
    if (
      input.reason === "update" &&
      !agent &&
      !missingBefore &&
      latest &&
      latest.reason === "update" &&
      latest.origin === origin &&
      latest.actorId === actorId &&
      latest.status === input.status &&
      !(latest.status === "published" && latest.slug !== input.slug) &&
      now - latest.createdAt < (await revisionCoalesceMs())
    ) {
      await db()
        .update(contentRevisions)
        .set({
          slug: input.slug,
          publishAt: input.publishAt,
          data: payload,
          createdAt: now,
        })
        .where(eq(contentRevisions.id, latest.id));
      return { id: latest.id, previousId: null }; // 就地覆寫,列數不變,不必修剪。
    }

    const id = nanoid();
    added.push({
      id,
      contentId: input.contentId,
      type: input.type,
      slug: input.slug,
      status: input.status,
      publishAt: input.publishAt,
      data: payload,
      actorId,
      reason: input.reason,
      createdAt: now,
      origin,
      originId: agent?.origin.kind === "mcp" ? agent.origin.connectionId : null,
      originApp: agent?.origin.kind === "mcp" ? agent.origin.app : null,
    });
    // 新的版本與修剪同一個 batch 寫入:一趟。同時存檔的另一個人剛寫的那一筆不在 history 裡,下一次再修剪。
    const kept = [...added].reverse().map(({ id, slug = null, status, origin = null }) => ({ id, slug, status, origin }));
    const extra = revisionsToPrune([...kept, ...history], keep);
    const conn = db();
    const [first, ...rest] = added.map((row) => conn.insert(contentRevisions).values(row));
    await conn.batch([first!, ...rest, ...deleteRevisions(extra)]);
    const captured: CapturedRevision = { id, previousId };
    agent?.revisions.push(captured);
    return captured;
  } catch (e) {
    // 見檔頭:歷史寫失敗絕不連累內容寫入。
    console.error("[revisions] capture failed", input.contentId, e);
    return null;
  }
}

/**
 * 整批寫入(lib/content-import.ts)用:把這些內容**目前**的樣子各留一版,一句 SQL,放進跟寫入同一個
 * batch。`onlyIfMissing`:最新的一版已經是這個樣子就不留(覆寫之前用,免得目前的內容沒有紀錄可以回去)。
 * `savedAt`:只留 updated_at 正好是這個時間的,也就是這一批真的寫到的。
 * 不修剪:下一次存檔會修。版本紀錄停用時由呼叫端不放。
 */
export function snapshotStatement(
  ids: readonly string[],
  opts: { reason: RevisionReason; actorId: string | null; now: number; onlyIfMissing?: boolean; savedAt?: number },
): D1PreparedStatement {
  const newest = `(SELECT id FROM content_revisions WHERE content_id = c.id ORDER BY created_at DESC, id DESC LIMIT 1)`;
  return getDB()
    .prepare(
      `INSERT INTO content_revisions (id, content_id, type, slug, status, publish_at, data, actor_id, reason, created_at, origin)
       SELECT lower(hex(randomblob(12))), c.id, c.type, c.slug, c.status, c.publish_at, c.data,
         (SELECT u.id FROM users AS u WHERE u.id = ?2), ?3,
         max(?4, coalesce((SELECT max(created_at) FROM content_revisions WHERE content_id = c.id), 0) + 1),
         CASE WHEN ?2 IS NULL THEN NULL ELSE 'person' END
       FROM contents AS c
       WHERE c.id IN (SELECT value FROM json_each(?1)) AND (?5 IS NULL OR c.updated_at = ?5)${
         opts.onlyIfMissing
           ? ` AND NOT EXISTS (SELECT 1 FROM content_revisions AS r
                WHERE r.id = ${newest} AND r.data = c.data AND r.status = c.status AND r.slug IS c.slug)`
           : ""
       }`,
    )
    .bind(JSON.stringify(ids), opts.actorId, opts.reason, opts.now, opts.savedAt ?? null);
}

/** 列表(新→舊)。actor 以 leftJoin users 換成名字;查無使用者 → null。 */
export async function listRevisions(
  contentId: string,
  limit = REVISION_LIST_MAX,
): Promise<RevisionSummary[]> {
  const rows = await db()
    .select({
      id: contentRevisions.id,
      contentId: contentRevisions.contentId,
      type: contentRevisions.type,
      slug: contentRevisions.slug,
      status: contentRevisions.status,
      publishAt: contentRevisions.publishAt,
      reason: contentRevisions.reason,
      createdAt: contentRevisions.createdAt,
      origin: contentRevisions.origin,
      originApp: contentRevisions.originApp,
      actorName: users.name,
    })
    .from(contentRevisions)
    .leftJoin(users, eq(users.id, contentRevisions.actorId))
    .where(eq(contentRevisions.contentId, contentId))
    .orderBy(desc(contentRevisions.createdAt), desc(contentRevisions.id))
    .limit(Math.min(Math.max(1, limit), REVISION_LIST_MAX));
  return rows.map((r) => ({ ...r, actorName: r.actorName ?? null }));
}

/** 單筆(含快照)。revisionId 一律與 contentId 綁定查詢,不可跨 content 取用。 */
export async function getRevision(
  contentId: string,
  revisionId: string,
): Promise<RevisionDetail | null> {
  const rows = await db()
    .select({
      id: contentRevisions.id,
      contentId: contentRevisions.contentId,
      type: contentRevisions.type,
      slug: contentRevisions.slug,
      status: contentRevisions.status,
      publishAt: contentRevisions.publishAt,
      reason: contentRevisions.reason,
      createdAt: contentRevisions.createdAt,
      data: contentRevisions.data,
      origin: contentRevisions.origin,
      originApp: contentRevisions.originApp,
      actorName: users.name,
    })
    .from(contentRevisions)
    .leftJoin(users, eq(users.id, contentRevisions.actorId))
    .where(
      and(
        eq(contentRevisions.contentId, contentId),
        eq(contentRevisions.id, revisionId),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    actorName: row.actorName ?? null,
    data: parseSnapshot(row.data),
  };
}
