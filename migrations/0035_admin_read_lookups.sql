-- 後台首頁的「內容動態」與執行紀錄的「只看失敗」不再掃整張表。
--
-- Hand-written (NOT drizzle-kit generated),沿用 0006..0033 的體例。drizzle 的
-- journal (migrations/meta/_journal.json) 凍結在 0004,0005 起全部是 out-of-journal
-- 手寫檔,且 `pnpm db:generate` 已停用。`wrangler d1 migrations apply` 依檔名順序
-- 撿每一個 *.sql,並在 D1 自己的 d1_migrations 表記錄已套用者,所以本檔即足夠。
-- migration 是 append-only 的:本檔不改任何既有檔案一個字。
--
-- 兩個索引都宣告在 src/lib/schema.ts(同名同欄),由 test/migration-parity.test.ts 比對;
-- 讀取量由 test/admin-read-costs.test.ts 守住。
--
-- D1 寫一列的價錢約是讀一列的一千倍,所以這裡只加「平常存檔不會多寫」的索引。
--
-- ── contents_created ───────────────────────────────────────────────────────
--
-- 首頁每開一次就算最近 28 天新增了幾筆;created_at 沒有索引,每次讀完整張 contents(5,000 筆的站一次讀 5,000 列)。
--
-- 代價:新增一筆內容(或收到一則訊息)多寫一列。created_at 建立後不變,所以存檔、發佈一列都不多。
--
-- 試過 (type, created_at),收件匣也用得到,但不能加:D1 沒有統計資料,只憑 type 找的查詢會改挑這個新索引。首頁的
-- 「最近更新」因此從 37 列變成 12,532 列,帶語言的公開列表也不再用 (type, locale, …)。單獨的 created_at 不會跟
-- 任何以 type 找的查詢搶。
--
-- 也沒有加 (type, status, updated_at):狀態篩選會便宜一些,但 updated_at 每次存檔都變,每存一次多寫兩列。
--
-- ── agent_audit_failed ─────────────────────────────────────────────────────
--
-- 執行紀錄的「只看失敗」由新到舊找 ok = 0 的列;失敗很少,湊滿一頁之前常常讀完整張表。
-- partial:只有失敗的列進索引,成功的執行一列都不多寫。

CREATE INDEX `contents_created` ON `contents` (`created_at`);

CREATE INDEX `agent_audit_failed` ON `agent_audit` (`at`,`id`) WHERE ok = 0;
