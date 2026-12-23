-- 後台助理的「一次執行」與它準備的變更:新表 `agent_runs`、`agent_changes`,
-- 以及 `ai_usage` 的兩個快取 token 欄位。
--
-- Hand-written (NOT drizzle-kit generated),沿用 0006..0027 的體例(見 0025 檔頭)。
-- migration 是 append-only 的:本檔不改任何既有檔案一個字。
-- 執行期契約:src/ext/agent-runs.ts、src/ext/ai-usage.ts。
--
-- ── 為什麼 server 現在要記東西 ──────────────────────────────────────────────
--
-- 對話本身仍然住在瀏覽器裡。但瀏覽器送來的東西不能當成「管理員核可過」的證據,所以:
--   * agent_changes —— 助理準備好、等人核可的每一個變更,參數以 server 這一份為準。
--     核可的請求只帶「哪一組、哪幾項」,不帶參數;每一列只能從 approved 被領走一次
--     (UPDATE … WHERE state = 'approved'),所以重複送出不會執行兩次。
--   * agent_runs —— 一次執行跨好幾個請求,步數與 token 上限要跨請求算。
--
-- agent_changes.state:
--   staged   助理還在準備,還沒給人看過(這時不能核可)
--   pending  已經放上確認卡
--   approved / rejected  人決定了
--   running  領走了,正在執行
--   done / failed / stale  結果(stale = 卡片發出之後那一筆變了,沒有執行)
-- agent_changes.basis:卡片發出時那幾筆的版本與預覽的雜湊,執行前拿來比對。
--
-- 兩張表都是暫存:超過 7 天的列在下一次有人開始新的執行時刪掉。長期紀錄在 agent_audit。
-- user_id 無 FK,理由同 0016。
--
-- ── ai_usage 的快取欄位 ─────────────────────────────────────────────────────
--
-- 開了 prompt caching 之後,Anthropic 回報的 input_tokens 只剩「沒進快取的那一段」。
-- input_tokens 這一欄維持原本的意思(整份 prompt 有多大),快取的部分另外記在這兩欄。
-- NULL = 上游沒回報,不是 0(同 0017)。
CREATE TABLE `agent_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`steps` integer DEFAULT 0 NOT NULL,
	`tokens` integer DEFAULT 0 NOT NULL,
	`stop_requested` integer DEFAULT 0 NOT NULL,
	`state` text NOT NULL
);
CREATE INDEX `agent_runs_created` ON `agent_runs` (`created_at`);
CREATE TABLE `agent_changes` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`set_id` text,
	`user_id` text NOT NULL,
	`seq` integer NOT NULL,
	`created_at` integer NOT NULL,
	`tool` text NOT NULL,
	`args` text NOT NULL,
	`risk` text NOT NULL,
	`basis` text,
	`state` text NOT NULL,
	`decided_at` integer,
	`reason` text,
	`result` text,
	`error` text
);
CREATE INDEX `agent_changes_set` ON `agent_changes` (`set_id`, `seq`);
CREATE INDEX `agent_changes_run` ON `agent_changes` (`run_id`, `state`);
CREATE INDEX `agent_changes_created` ON `agent_changes` (`created_at`);
ALTER TABLE `ai_usage` ADD COLUMN `cache_read_tokens` integer;
ALTER TABLE `ai_usage` ADD COLUMN `cache_write_tokens` integer;
