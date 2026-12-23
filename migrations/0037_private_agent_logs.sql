-- 執行紀錄不再留著訪客寫的內容:清掉 agent_audit 已經存下的,並刪掉過了期限的列。沒有新的表或欄位。
--
-- Hand-written (NOT drizzle-kit generated),沿用 0006..0036 的體例。drizzle 的 journal
-- (migrations/meta/_journal.json) 凍結在 0004,`pnpm db:generate` 已停用;`wrangler d1 migrations apply`
-- 依檔名順序撿每一個 *.sql。migration 是 append-only 的:本檔不改任何既有檔案一個字。
-- 紀律見 0033 檔頭(checksums、schema.ts 同步、無 trigger、字串常值內沒有分號與連續兩個減號)。
--
-- 為什麼:以前每一次 tool 執行都把結果的前 1000 字原樣記進 agent_audit。助理讀過的表單訊息因此有
-- 一份抄本留在這裡,刪掉訊息也不會跟著消失,而且這張表從不刪除。從這一版起只記讀了哪一筆
-- (src/ext/agent-audit.ts 的 resultTrace),留 90 天。舊的列分不出哪些結果有訪客的字,所以全部清掉:
-- 誰、什麼時候、用哪個工具、參數、成功與否、那句說明與復原都還在。
--
-- 收件匣的工具另外兩件:清單的參數(人拿來找訊息的字)與刪除那一列的說明(帶著訊息的標題)。
-- 收件匣是哪些型別,看 content_submissions 記過誰。工具名的規則見 src/ext/dx/agent-tools.ts 的
-- contentToolSlug(點換成一個底線,減號換成兩個)。
--
-- 這幾句各讀一次整張 agent_audit,只在升級時跑一次。之後每天的清理走 agent_audit_at_desc。

DELETE FROM `agent_audit` WHERE `at` < (unixepoch() - 7776000) * 1000;
DELETE FROM `agent_runs` WHERE `created_at` < (unixepoch() - 604800) * 1000;
DELETE FROM `agent_changes` WHERE `created_at` < (unixepoch() - 604800) * 1000;

UPDATE `agent_audit` SET `result` = NULL WHERE `result` IS NOT NULL;
UPDATE `agent_audit` SET `error` = 'Failed query' WHERE `error` LIKE 'Failed query:%';

UPDATE `agent_audit` SET `args` = '{}'
WHERE `tool` IN (
  SELECT DISTINCT 'content.' || replace(replace(`type`, '-', '__'), '.', '_') || '.list' FROM `content_submissions`
);
UPDATE `agent_audit` SET `summary` = NULL
WHERE `tool` IN (
  SELECT DISTINCT 'content.' || replace(replace(`type`, '-', '__'), '.', '_') || '.delete' FROM `content_submissions`
);
