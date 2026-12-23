-- 每分鐘的發佈檢查與每次存檔的搜尋索引更新,不再掃整張表。
--
-- Hand-written (NOT drizzle-kit generated),沿用 0006..0028 的體例。drizzle 的
-- journal (migrations/meta/_journal.json) 凍結在 0004,0005 起全部是 out-of-journal
-- 手寫檔,且 `pnpm db:generate` 已停用。`wrangler d1 migrations apply` 依檔名順序
-- 撿每一個 *.sql,並在 D1 自己的 d1_migrations 表記錄已套用者,所以本檔即足夠。
-- migration 是 append-only 的:本檔不改任何既有檔案一個字。
--
-- 索引與表都宣告在 src/lib/schema.ts(同名同欄),由 test/migration-parity.test.ts 比對。
--
-- ── contents_scheduled ─────────────────────────────────────────────────────
--
-- cron 每分鐘問一次「最早的排程發佈是什麼時候」(src/lib/wake.ts 的 TICK_DUE_SQL),醒來的那一輪再撈到期的
-- 草稿(src/lib/jobs.ts 的 publish-due)。沒有索引時兩句都掃整張 contents:5,000 筆內容、一天 1,440 分鐘,閒置
-- 的站一天也讀 720 萬列。聯絡表單的每一筆也是 contents 的一列,所以訪客越多越貴。
--
-- partial:只有「還在等排程的草稿」進得來,平常幾乎是空的,一般存檔不多寫任何索引列。述詞含 status:手動提早
-- 發佈的內容可能留著 publish_at,不能讓它們擋在 MIN() 的前面。
--
-- ── contents_type_slug ─────────────────────────────────────────────────────
--
-- 公開頁用 (type, slug) 找一筆內容,不帶語言。0011 把唯一索引從 (type, slug) 換成 (type, locale, slug),同一個
-- slug 才能跨語言共用;但 slug 前面隔著 locale,不帶語言的查詢就用不到它,變成讀完該類型的每一列。這裡把索引
-- 加回來,**不是 unique**(跨語言同 slug 仍合法)。partial:沒有 slug 的列(收件匣)不進索引。
--
-- ── search_index_rows ───────────────────────────────────────────────────────
--
-- 全文索引 content_fts 是 FTS5 虛擬表,content_id 是 UNINDEXED:`DELETE … WHERE content_id = ?` 只能逐列讀完
-- 整張索引(含每一列的全文),每存一次檔就一次。FTS5 只有用 rowid 找一列才快,所以這張表記「哪一筆內容在哪一個
-- rowid」。不用 contents 自己的隱含 rowid:它在匯出再匯入之後會變。
--
-- 這張表是線索,不是依據:src/lib/search.ts 刪除前會核對那個 rowid 上真的是這一筆內容,對不上或沒有記錄就退回
-- 原本的整張掃描,然後補記。所以舊版程式在部署的空檔(或退版之後)寫進索引的列也不會變成刪不掉的重複結果。
--
-- 還原備份(cms restore)之後這張表是滿的、索引是空的;search.ts 靠索引裡面的記號發現這件事並重建,不信這張表。
--
-- 既有網站:把現有的索引列登記進來,第一次存檔就不必掃描。同一筆內容有兩列的(舊版兩個同時的存檔會留下),
-- 留 rowid 最大、也就是最後寫的那一列,其餘刪掉。

CREATE INDEX `contents_scheduled` ON `contents` (`publish_at`) WHERE status = 'draft' AND publish_at IS NOT NULL;

CREATE INDEX `contents_type_slug` ON `contents` (`type`,`slug`) WHERE slug is not null;

CREATE TABLE `search_index_rows` (
  `content_id` text PRIMARY KEY NOT NULL,
  `fts_rowid` integer NOT NULL
);

INSERT INTO `search_index_rows` (`content_id`, `fts_rowid`)
  SELECT content_id, MAX(rowid) FROM content_fts WHERE content_id IS NOT NULL GROUP BY content_id;

DELETE FROM content_fts WHERE rowid NOT IN (SELECT fts_rowid FROM search_index_rows);
