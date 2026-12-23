-- 垃圾桶:刪除的內容搬到兩張新表,30 天內可以還原。
--
-- Hand-written (NOT drizzle-kit generated),沿用 0006..0030 的體例(見 0025 檔頭)。
-- migration 是 append-only 的:本檔不改任何既有檔案一個字。
--
-- 為什麼是搬走,不是在 contents 加一個 deleted_at:讀 contents 的地方有幾十處(公開頁、列表、搜尋、
-- sitemap、feed、Content API、關聯、分享圖、助理與 AI 連線的工具、插件經 ContentProvider 的查詢、
-- 排程發佈、儀表板、匯出),還有客戶站自己寫的。加旗標等於每一處都要記得多一個條件,漏一處就是
-- 刪掉的內容又出現在網站上。列不在 contents 裡,忘了也漏不出來。slug 也因此馬上空出來。
--
-- content_trash:欄位與 contents 同名(id、type、locale…),搬的時候照名字對。沒有 publish_at:還原
-- 一律是沒有排程的草稿。status 是刪除前的狀態,只拿來顯示。
--   translation / submission:原本掛在這一筆上的 content_translations、content_submissions 那一列
--   (JSON),它們的外鍵指著 contents,跟著收在這裡,還原時放回去。
--   deleted_by / deleted_origin:誰刪的(origin 同 content_revisions.origin)。
-- content_trash_revisions:欄位與 content_revisions 完全相同,版本紀錄整份跟著搬。
--
-- 之後誰替 contents 或 content_revisions 加欄位,這兩張也要加(test/content-trash.test.ts 會擋)。
--
-- 執行期契約:src/lib/content-trash.ts。
CREATE TABLE `content_trash` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`locale` text NOT NULL,
	`translation_group` text NOT NULL,
	`slug` text,
	`status` text NOT NULL,
	`data` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`translation` text,
	`submission` text,
	`deleted_at` integer NOT NULL,
	`deleted_by` text REFERENCES `users`(`id`) ON DELETE SET NULL,
	`deleted_origin` text
);
CREATE INDEX `content_trash_type_deleted` ON `content_trash` (`type`,`deleted_at`);
CREATE INDEX `content_trash_deleted` ON `content_trash` (`deleted_at`);

CREATE TABLE `content_trash_revisions` (
	`id` text PRIMARY KEY NOT NULL,
	`content_id` text NOT NULL REFERENCES `content_trash`(`id`) ON DELETE CASCADE,
	`type` text NOT NULL,
	`slug` text,
	`status` text NOT NULL,
	`publish_at` integer,
	`data` text NOT NULL,
	`actor_id` text REFERENCES `users`(`id`) ON DELETE SET NULL,
	`reason` text NOT NULL,
	`created_at` integer NOT NULL,
	`origin` text,
	`origin_id` text,
	`origin_app` text
);
CREATE INDEX `content_trash_revisions_content` ON `content_trash_revisions` (`content_id`);
