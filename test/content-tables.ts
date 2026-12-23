import { env } from "cloudflare:test";
import trashSql from "../migrations/0031_content_trash.sql?raw";

// 刪除一筆內容會碰到的表。各測試檔自己建最小的 contents;刪除要搬到垃圾桶,連同版本紀錄與兩張
// 側表,所以從這裡補齊。垃圾桶的兩張直接跑正式的 migration,欄位不會跟它兜不起來。

const SIDE_TABLES = [
  "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL DEFAULT '', name TEXT, password_hash TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'editor', created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS content_revisions (id TEXT PRIMARY KEY, content_id TEXT NOT NULL, type TEXT NOT NULL, slug TEXT, status TEXT NOT NULL, publish_at INTEGER, data TEXT NOT NULL, actor_id TEXT, reason TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS content_translations (content_id TEXT PRIMARY KEY NOT NULL REFERENCES contents(id) ON DELETE CASCADE, source_id TEXT NOT NULL, source_updated_at INTEGER NOT NULL, source_hashes TEXT NOT NULL, pending INTEGER DEFAULT 0 NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS content_submissions (content_id TEXT PRIMARY KEY NOT NULL REFERENCES contents(id) ON DELETE CASCADE, type TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'unread', replied_at INTEGER, updated_at INTEGER NOT NULL)",
];

export async function createDeleteTables(): Promise<void> {
  const d1 = (env as { DB: D1Database }).DB;
  for (const sql of SIDE_TABLES) await d1.prepare(sql).run();
  const { results } = await d1.prepare("SELECT name FROM pragma_table_info('content_revisions')").all<{ name: string }>();
  for (const column of ["origin", "origin_id", "origin_app"]) {
    if (!results.some((c) => c.name === column)) await d1.prepare(`ALTER TABLE content_revisions ADD COLUMN ${column} TEXT`).run();
  }
  const statements = trashSql.replace(/^--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean);
  for (const sql of statements) {
    await d1.prepare(sql.replace(/^CREATE (TABLE|INDEX)/, "CREATE $1 IF NOT EXISTS")).run();
  }
}
