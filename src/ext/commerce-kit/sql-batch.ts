import type { SQL } from "drizzle-orm";
import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";
import type { CommerceDb } from "./orders";

const dialect = new SQLiteAsyncDialect();

/**
 * 幾句 `sql` 一個 D1 batch(交易:全部成立,或全部沒發生),回傳每一句 RETURNING 的列。
 * drizzle 的 db.batch() 收不下帶參數的 raw `sql`(SQLiteRaw 沒有 prepared statement),所以直接用底下的 D1。
 */
export async function batchSql(deps: CommerceDb, statements: readonly SQL[]): Promise<unknown[][]> {
  const client = deps.db.$client;
  const results = await client.batch(
    statements.map((statement) => {
      const { sql: text, params } = dialect.sqlToQuery(statement);
      return client.prepare(text).bind(...params);
    }),
  );
  return results.map((result) => result.results);
}
