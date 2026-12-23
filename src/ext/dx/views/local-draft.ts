import type { FormSnapshot } from "../edit-conflict";

// 還沒存檔的內容,在這台電腦留一份副本(localStorage)。分頁當掉、按到別的連結、登入過期
// 之後,打開同一筆內容會問要不要復原 —— 只問,不自動套用(use-entry-editing.tsx)。
//
// key 綁使用者 id 與那一筆內容:同一台電腦換人登入撿不到上一個人的稿子;登出時全部清掉
// (AdminSidebar)。同一筆內容最多留 MAX_COPIES 份:兩個分頁各有各的 id,不會互相蓋掉,
// 還沒回答「要不要復原」的那份也不會被新打的字蓋掉。
//
// 這個檔只有型別 import:AdminSidebar 每一頁後台都在,不能把編輯器的東西帶進去。

export interface LocalDraft {
  /** 哪一次打開編輯器寫的。 */
  id: string;
  savedAt: number;
  /** 從哪個版本(updatedAt)改起的;新內容是 null。 */
  baseVersion: number | null;
  snapshot: FormSnapshot;
}

/** 清除掃的是不帶版本的這一段,格式改版之後舊的也掃得到。 */
const KEY_ROOT = "sz.entry.draft.";
const MAX_COPIES = 3;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** 登出之後,還開著的編輯器不能把剛清掉的稿子再寫回去(卸載時會補寫一次)。 */
let signedOut = false;

/** localStorage 光是讀取就可能丟錯(Safari 無痕、停用 cookie),寫入可能滿;都當成沒有副本。 */
function withStorage<T>(fallback: T, run: (storage: Storage) => T): T {
  if (typeof window === "undefined") return fallback;
  try {
    return run(window.localStorage);
  } catch {
    return fallback;
  }
}

export function localDraftKey(userId: string, type: string, entryId: string | undefined): string {
  return `${KEY_ROOT}v1.${[userId, type, entryId ?? "new"].map(encodeURIComponent).join(".")}`;
}

function isDraft(value: unknown): value is LocalDraft {
  const d = value as Partial<LocalDraft> | null;
  const s = d?.snapshot as Partial<FormSnapshot> | undefined;
  return (
    typeof d?.id === "string" &&
    typeof d.savedAt === "number" &&
    typeof s?.values === "object" && s.values !== null &&
    typeof s.extra === "object" && s.extra !== null &&
    (s.status === "draft" || s.status === "published")
  );
}

/** 壞掉或過期的副本不算;新的在前。 */
export function parseDrafts(raw: string | null, now: number): LocalDraft[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.filter(isDraft).filter((d) => now - d.savedAt < MAX_AGE_MS) : [];
  } catch {
    return [];
  }
}

export function readDrafts(key: string): LocalDraft[] {
  return withStorage([], (storage) => parseDrafts(storage.getItem(key), Date.now()));
}

function store(key: string, drafts: LocalDraft[]): void {
  withStorage(undefined, (storage) => {
    if (drafts.length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(drafts.slice(0, MAX_COPIES)));
  });
}

export function writeDraft(key: string, draft: LocalDraft): void {
  if (signedOut) return;
  store(key, [draft, ...readDrafts(key).filter((d) => d.id !== draft.id)]);
}

export function removeDrafts(key: string, ids: readonly string[]): void {
  const drafts = readDrafts(key);
  const kept = drafts.filter((d) => !ids.includes(d.id));
  if (kept.length !== drafts.length) store(key, kept);
}

/** 打開編輯器 = 有人登入著。登入走的是前端路由,上一次登出的記號還在。 */
export function resumeDrafts(): void {
  signedOut = false;
}

/** 登出:清掉這台電腦上所有人的副本。 */
export function clearAllLocalDrafts(): void {
  signedOut = true;
  withStorage(undefined, (storage) => {
    const doomed: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(KEY_ROOT)) doomed.push(key);
    }
    for (const key of doomed) storage.removeItem(key);
  });
}
