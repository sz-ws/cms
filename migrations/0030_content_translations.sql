-- 譯本跟著哪一份原文、翻的時候原文長什麼樣:新表 `content_translations`(一個譯本一列)。
--
-- Hand-written (NOT drizzle-kit generated),沿用 0006..0027 的體例(見 0025 檔頭)。
-- migration 是 append-only 的:本檔不改任何既有檔案一個字。
--
-- 為什麼要有這張表:contents 的 translation_group 說得出「這兩筆是同一篇的兩種語言」,說不出
-- 「原文改了之後,譯本哪幾段過期了」。這裡記下翻譯當時原文每個欄位、每一段的雜湊,之後拿現在的
-- 原文比對,就只要重翻改過的那幾段。存雜湊不存版本 id:版本歷史只留最近幾筆,會被清掉。
--
-- source_hashes:JSON `{ "fields": { "<欄位>": "<雜湊>" }, "blocks": { "<欄位>": ["<每段的雜湊>"] } }`。
-- 空字串的雜湊 = 這一格還沒翻;有任何一格沒翻時 pending = 1(列出「還沒翻完的」不必拆 JSON)。
-- source_updated_at 是當時原文的 updated_at:沒變就不必比雜湊。
--
-- 手動建立的譯本沒有列,照舊可用,只是不知道有沒有過期。
--
-- 執行期契約:src/ext/dx/translation.ts。
CREATE TABLE `content_translations` (
	`content_id` text PRIMARY KEY NOT NULL REFERENCES `contents`(`id`) ON DELETE CASCADE,
	`source_id` text NOT NULL,
	`source_updated_at` integer NOT NULL,
	`source_hashes` text NOT NULL,
	`pending` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
