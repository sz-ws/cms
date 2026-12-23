import migration from "../../migrations/0029_agent_runs.sql?raw";

/**
 * agent_runs 與 agent_changes(migrations/0029)。直接用 migration 的文字建表,測試與正式環境
 * 因此是同一份形狀。ai_usage 的 ALTER 不在內:各測試檔自己建那張表。
 */
export async function createAgentRunTables(db: D1Database): Promise<void> {
  const sql = migration.replace(/^--.*$/gm, "");
  for (const statement of sql.split(";").map((part) => part.trim())) {
    if (!statement.startsWith("CREATE")) continue;
    await db
      .prepare(statement.replace(/^CREATE (TABLE|INDEX) /, "CREATE $1 IF NOT EXISTS "))
      .run();
  }
}
