import { and, desc, eq, ne } from "drizzle-orm";
import { db } from "./db";
import { contentRevisions, contents } from "./schema";
import { captureRevision, getRevision } from "./revisions";
import { indexContentEntry } from "./search";
import { contentWritten } from "@/ext/dx/content-provider";

// 版本還原(undo)。從 ./revisions 拆出來的理由只有一個:那支模組是「擷取 / 保留 /
// 讀取」的資料層,而還原是**寫入**動作,得自己補齊 provider 寫入路徑的副作用清單
// (hook / FTS / cache 失效),兩件事混在一個檔案裡會超過本專案的單檔長度慣例。
// 契約與設計理由見 ./revisions 檔頭。

export class RevisionRestoreError extends Error {
  constructor(readonly code: "not_found" | "type_mismatch" | "changed_since") {
    super(code);
    this.name = "RevisionRestoreError";
  }
}

export interface RestoreResult {
  id: string;
  type: string;
  slug: string | null;
  status: string;
  publishAt: number | null;
  data: Record<string, unknown>;
  updatedAt: number;
  /** 快照的 slug 已被同型別的其他項目佔用,故沿用目前的 slug(見下方註解)。 */
  slugKept: boolean;
}

export interface RestoreOptions {
  actorId?: string | null;
  now?: number;
  /**
   * 復原某一次寫入用:那次寫入留下的版本 id。只有它仍是最新的版本、而且內容就停在那一版時才還原,
   * 否則丟 `changed_since`、什麼都不動 —— 復原 AI 的修改不能順便把人後來的修改也退掉。
   * 復原退的是「那一次寫入」,所以它若順便發佈或下架了,發佈狀態也一起退回去。
   */
  onlyIfLatest?: string;
}

function snapshotOf(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * 還原:把快照的內容(data 與 slug)寫回 content row,並補齊 provider 寫入路徑的三個副作用
 * (hook / FTS / cache 失效),然後為「還原後的狀態」再記一筆 reason="restore" 的版本。
 *
 * 為何不走 CoreContentProvider.update():
 *   1. update() 是 **merge** 語意({...existing.data, ...patch}),還原需要的是 **replace**
 *      —— 舊版本刪掉的欄位不能因為 merge 又活過來。
 *   2. update() 會以「當下的 manifest」重跑欄位驗證。manifest 是會演進的;因為欄位定義
 *      後來變嚴了就讓使用者按不了 undo,是本末倒置。快照寫入當下已驗過。這與 jobs.ts
 *      的 publish-due 刻意不重跑驗證是同一個判斷。
 * 代價是這裡必須自己列出副作用清單(下方),與 provider 保持同步。
 *
 * slug:快照的 slug 若已被同型別的其他項目佔用,partial unique index 會擋下整次更新。
 * 這種情況保留目前的 slug(內容照還原),並在回傳值標記 slugKept —— 寧可少還原一個
 * 路由用欄位,也不要讓 undo 整個失敗。佔用與否只看同一個語言:slug 在同型別、同語言內才唯一,
 * 翻譯共用同一個 slug 是合法的。
 *
 * 發佈狀態與排程:還原只帶回**內容**,兩者維持現在的樣子。帶回快照的狀態會讓「看看上週那版」
 * 變成把線上的文章下架;帶回快照的發佈時間更糟 —— 那個時間多半已經過了,下一輪排程就會把草稿
 * 發佈出去。唯一的例外是 onlyIfLatest(見 RestoreOptions)。
 */
export async function restoreRevision(
  contentId: string,
  revisionId: string,
  opts: RestoreOptions = {},
): Promise<RestoreResult> {
  const revision = await getRevision(contentId, revisionId);
  if (!revision) throw new RevisionRestoreError("not_found");

  const current = await db()
    .select({
      id: contents.id,
      type: contents.type,
      locale: contents.locale,
      slug: contents.slug,
      status: contents.status,
      publishAt: contents.publishAt,
      data: contents.data,
      updatedAt: contents.updatedAt,
    })
    .from(contents)
    .where(eq(contents.id, contentId))
    .limit(1);
  const row = current[0];
  if (!row) throw new RevisionRestoreError("not_found");
  // 版本的 type 必須與 content row 現況一致(擋跨型別誤用;理論上不會發生)。
  if (row.type !== revision.type) {
    throw new RevisionRestoreError("type_mismatch");
  }

  if (opts.onlyIfLatest !== undefined) {
    const newest = await db()
      .select({
        id: contentRevisions.id,
        slug: contentRevisions.slug,
        status: contentRevisions.status,
        data: contentRevisions.data,
      })
      .from(contentRevisions)
      .where(eq(contentRevisions.contentId, contentId))
      .orderBy(desc(contentRevisions.createdAt), desc(contentRevisions.id))
      .limit(1);
    const top = newest[0];
    // 後三項:沒留下版本的改動(排程發佈、版本紀錄關著時的儲存)也是改動。
    if (
      top?.id !== opts.onlyIfLatest ||
      top.slug !== row.slug ||
      top.status !== row.status ||
      top.data !== row.data
    ) {
      throw new RevisionRestoreError("changed_since");
    }
  }

  // updatedAt 也是版本號,一定要往前(同 content-provider 的 update)。
  const now = Math.max(opts.now ?? Date.now(), row.updatedAt + 1);

  // slug 佔用檢查(見 doc comment)。
  let slug = revision.slug;
  let slugKept = false;
  if (slug !== null && slug !== row.slug) {
    const clash = await db()
      .select({ id: contents.id })
      .from(contents)
      .where(
        and(
          eq(contents.type, row.type),
          eq(contents.locale, row.locale),
          eq(contents.slug, slug),
          ne(contents.id, contentId),
        ),
      )
      .limit(1);
    if (clash.length > 0) {
      slug = row.slug;
      slugKept = true;
    }
  }

  const status = opts.onlyIfLatest === undefined ? row.status : revision.status;
  // 復原把它退回草稿時,已經過了的發佈時間不能留著:下一輪排程會立刻又把它發佈。
  const overdue = row.publishAt !== null && row.publishAt <= now;
  const publishAt = status !== row.status && overdue ? null : row.publishAt;

  const data = revision.data;
  const written = await db()
    .update(contents)
    .set({
      slug,
      // 一般還原連欄位都不寫:讀到這裡之間若剛好排程發佈了,不會被寫回草稿。
      ...(opts.onlyIfLatest === undefined ? {} : { status, publishAt }),
      data: JSON.stringify(data),
      updatedAt: now,
    })
    .where(
      opts.onlyIfLatest === undefined
        ? eq(contents.id, contentId)
        : // 上面檢查到這裡之間有人存檔:不蓋掉。
          and(eq(contents.id, contentId), eq(contents.updatedAt, row.updatedAt), eq(contents.data, row.data)),
    )
    .returning({ id: contents.id });
  if (written.length === 0) {
    throw new RevisionRestoreError(opts.onlyIfLatest === undefined ? "not_found" : "changed_since");
  }

  // ---- provider 寫入路徑的副作用(全部 best-effort,同 CoreContentProvider 哲學)----
  try {
    const { getExtRuntime } = await import("@/ext/loader");
    const rt = await getExtRuntime();
    await rt.hooks.doAction("content:updated", {
      type: row.type,
      id: contentId,
      data,
    });
  } catch (e) {
    console.error("[revisions] restore hook dispatch failed", contentId, e);
  }
  try {
    await indexContentEntry(contentId, row.type, row.locale, data);
  } catch (e) {
    console.error("[revisions] restore reindex failed", contentId, e);
  }
  // 2.0:已發佈的才讓存起來的公開頁重算(同 provider,永不 throw)。
  contentWritten(row.type, row.status, status);

  // 還原後的狀態自己也是一個版本:被還原掉的壞版本仍留在列表裡(undo 可 redo)。
  await captureRevision({
    contentId,
    type: row.type,
    slug,
    status,
    publishAt,
    data,
    reason: "restore",
    before: { slug: row.slug, status: row.status, data: snapshotOf(row.data), updatedAt: row.updatedAt },
    actorId: opts.actorId,
    now,
  });

  return {
    id: contentId,
    type: row.type,
    slug,
    status,
    publishAt,
    data,
    updatedAt: now,
    slugKept,
  };
}
