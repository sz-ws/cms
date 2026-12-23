-- 訪客、爬蟲、AI 連線與每個請求都會問的幾句查詢,不再讀整個類型或整張表。
--
-- Hand-written (NOT drizzle-kit generated),沿用 0006..0033 的體例。drizzle 的
-- journal (migrations/meta/_journal.json) 凍結在 0004,0005 起全部是 out-of-journal
-- 手寫檔,且 `pnpm db:generate` 已停用。`wrangler d1 migrations apply` 依檔名順序
-- 撿每一個 *.sql,並在 D1 自己的 d1_migrations 表記錄已套用者,所以本檔即足夠。
-- migration 是 append-only 的:本檔不改任何既有檔案一個字。
--
-- 四個索引都宣告在 src/lib/schema.ts(同名同欄同運算式),由 test/migration-parity.test.ts 比對。
-- 每個索引都有寫入的代價,寫在各自那一段。沒有它們,程式照樣正確,只是多讀。
--
-- ── contents_type_created ─────────────────────────────────────────────────
--
-- 公開列表頁與 Content API 照建立時間排,每翻一頁要把整個類型讀完再排序(排序的列再算一次)。收件匣的保留期限
-- 清理(schedule-jobs.ts)用 type 加 created_at 找過期的,也是整個類型。
-- 代價:新增或刪除一筆內容多寫一列。created_at 不會變,所以存檔不多寫。
--
-- ── contents_feed ─────────────────────────────────────────────────────────
--
-- RSS 要「最近發佈的 50 筆」。發佈日期在 data 裡(publishedAt、publishDate、date 的第一個數字),沒有就用
-- publish_at,再沒有就用 created_at。讀 RSS 的程式每隔幾分鐘來一次,每次都把所有類型讀完、排序。
-- 查詢要用到它,運算式必須一字不差,所以那一段只寫在 schema.ts 的 FEED_DATE_SQL。
-- json_valid 在最外面:舊資料裡有一列不是 JSON,json_type 就會丟錯,索引建不起來。
-- 代價:已發佈的內容每次存檔多寫一到兩列(data 變了就重寫)。草稿不進來。
--
-- ── sessions_user ─────────────────────────────────────────────────────────
--
-- 登入時清掉這個人過期的登入狀態,會讀完所有人的登入狀態;刪帳號、改密碼時也一樣。
-- 代價:登入與登出各多寫一列。
--
-- ── settings_updated ──────────────────────────────────────────────────────
--
-- 每個請求都問「設定有沒有變」,以前要讀完整張 settings。有了它,MAX(updated_at) 只讀一列
-- (src/lib/stamps.ts 的 REQUEST_STAMP_SQL)。
-- 代價:存一個設定多寫一到兩列。

CREATE INDEX `contents_type_created` ON `contents` (`type`,`created_at`);

CREATE INDEX `contents_feed` ON `contents` (`type`,coalesce(CASE WHEN json_valid(data) THEN coalesce(CASE WHEN json_type(data, '$.publishedAt') IN ('integer', 'real') THEN json_extract(data, '$.publishedAt') END, CASE WHEN json_type(data, '$.publishDate') IN ('integer', 'real') THEN json_extract(data, '$.publishDate') END, CASE WHEN json_type(data, '$.date') IN ('integer', 'real') THEN json_extract(data, '$.date') END) END, publish_at, created_at)) WHERE status = 'published';

CREATE INDEX `sessions_user` ON `sessions` (`user_id`);

CREATE INDEX `settings_updated` ON `settings` (`updated_at`);
