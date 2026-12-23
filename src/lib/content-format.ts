// 匯出檔(content-export.ts)與還原(content-import.ts、content-import-file.ts)共用的約定。零相依:
// 伺服器與瀏覽器都 import 它。

/** 匯出檔第一行的 format。破壞相容才換數字;還原只收這一個。 */
export const EXPORT_FORMAT = "szws-cms-export/1";

/** 一次請求最多還原幾筆。覆寫的每一筆是一句 SQL,加上前後的查詢仍在 Free plan 一個請求 50 個查詢之內。 */
export const RESTORE_BATCH_ENTRIES = 25;
/** 一批湊到這麼多位元組就送;單獨一筆可以更大,到 RESTORE_ENTRY_BYTES 為止。 */
export const RESTORE_BATCH_BYTES = 1_000_000;
/** 一行最大多少位元組。D1 一列最多 2 MB,再大的本來就存不進去。 */
export const RESTORE_ENTRY_BYTES = 2_000_000;

/** new:網站上沒有。same:有,一樣。differs:有,不一樣。skipped:不能還原,看 reason。 */
export type RestoreOutcome = "new" | "same" | "differs" | "skipped";

export type RestoreSkip =
  /** 這一筆的形狀或欄位不合規定(detail 說哪裡)。 */
  | "invalid"
  /** 沒有這種內容:它的插件沒裝或沒啟用。 */
  | "unknown_type"
  /** 檔案來自比較新的網站,這一筆帶著這裡存不下的東西。 */
  | "newer_site"
  /** 在垃圾桶裡,從那裡還原才留得住版本紀錄。 */
  | "in_trash"
  /** 網址已經被另一筆內容用掉。 */
  | "address_taken"
  /** 同一組翻譯裡,這個語言已經有另一筆。 */
  | "translation_taken"
  /** 這個 id 是另一種內容的。 */
  | "id_taken";

export interface RestoreResult {
  id: string | null;
  type: string | null;
  slug: string | null;
  outcome: RestoreOutcome;
  /** 這一次真的寫進去了(new = 新增、differs = 覆寫)。 */
  written: boolean;
  reason?: RestoreSkip;
  detail?: string;
  /** 排程的時間已經過了:寫進去之後很快會自動發佈。 */
  due?: true;
}
