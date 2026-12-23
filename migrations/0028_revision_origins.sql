-- 版本記得是誰寫的、稽核列記得它寫了哪一版:content_revisions 多三欄與一個索引,agent_audit 多兩欄。
--
-- Hand-written (NOT drizzle-kit generated),沿用 0006..0027 的體例。drizzle 的
-- journal (migrations/meta/_journal.json) 凍結在 0004,0005 起全部是 out-of-journal
-- 手寫檔,且 `pnpm db:generate` 已停用。`wrangler d1 migrations apply` 依檔名順序
-- 撿每一個 *.sql,並在 D1 自己的 d1_migrations 表記錄已套用者,所以本檔即足夠。
-- migration 是 append-only 的:本檔不改任何既有檔案一個字。
--
-- 紀律(test/migration-parity.test.ts 機器驗證,紅燈擋在 merge 前):
--   * 寫完 SQL 後跑 `pnpm db:checksums` 把本檔登錄進 append-only 帳本
--     (migrations/meta/_checksums.json);登錄後這個檔就不該再被改一個字。
--   * 表/欄位/索引**同時**宣告於 src/lib/schema.ts(同名同欄),遵守 0014 立下的
--     規則 —— schema.ts 是資料庫的完整描述,不是產生器的輸入。
--   * drizzle 建模不了的構造(FTS5 虛擬表等)是唯一例外:加進該測試的
--     RAW_SQL_ONLY_TABLES 清單,並在 schema.ts 相鄰處留註解,別讓它失聯。
--   * 無 trigger、字串常值內無 `;` 或 `--`(該測試的 SQL 切分器假設如此;
--     真需要時先擴充切分器)。
--   * 設計取捨寫在這個檔頭 —— 讓下一個讀 SQL 的人拿得到「為什麼」。
--
-- 完成後:pnpm db:checksums && pnpm test:run test/migration-parity.test.ts && pnpm db:migrate:local
--
-- ── content_revisions.origin / origin_id / origin_app ──────────────────────
--
-- 後台助理用管理員自己的 session 寫入,所以只看 actor_id 分不出「人改的」與「助理替他改的」,
-- 五分鐘內的合併會把人剛存的版本蓋掉;AI 連線的請求沒有 session,actor_id 是 NULL,兩個不同
-- 的 App 看起來是同一個人。origin 把這件事記下來:
--   'person'    有登入的人從後台(或 API)存的
--   'assistant' 後台助理執行的 tool(由那位管理員按下確認)
--   'mcp'       外部 AI App 經 /api/mcp 執行的 tool
--   NULL        不知道:0028 之前的版本,或沒有登入者的寫入(匿名表單、排程、插件的背景工作)
-- origin_id 是那條連線(mcp_grants.id),origin_app 是當時 App 的名字(反正規化,連線撤銷後仍
-- 讀得懂,同 agent_audit.app)。origin_id 刻意無 FK:撤銷連線不該抹掉「這兩版出自同一條連線」。
--
-- ── content_revisions_type_slug ────────────────────────────────────────────
--
-- 舊網址查詢(src/lib/forwarding-address.ts):公開頁找不到 slug 時,問「哪一筆發佈過的版本用過
-- 這個 slug」。沒有這個索引,每一個打錯的網址都要掃整張版本表。
--
-- ── agent_audit.revision_id / previous_revision_id ─────────────────────────
--
-- 這次執行寫出的版本,與它之前的那一版(復原就是還原成那一版)。兩個都存,不在復原時再去找
-- 「前一版」:中間的版本可能已被修剪,找到的會是更早的一版,一次復原就退了好幾步。刻意無 FK:
-- 稽核列比版本活得久,版本被修剪或內容被刪之後,這一列只是不再提供復原。
--
-- 執行期契約:src/lib/revisions.ts、src/lib/write-origin.ts、src/ext/agent-audit.ts。

ALTER TABLE `content_revisions` ADD `origin` text;
ALTER TABLE `content_revisions` ADD `origin_id` text;
ALTER TABLE `content_revisions` ADD `origin_app` text;
CREATE INDEX `content_revisions_type_slug` ON `content_revisions` (`type`,`slug`,`created_at`);

ALTER TABLE `agent_audit` ADD `revision_id` text;
ALTER TABLE `agent_audit` ADD `previous_revision_id` text;
