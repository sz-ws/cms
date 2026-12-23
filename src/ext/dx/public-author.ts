import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { users } from "@/lib/schema";

/**
 * 公開輸出用的作者名。`author` 欄存的是內部 user id(如 "Ccjf9UDqD8OXASUmvP_0H"),對訪客沒有意義而且
 * 外洩內部識別碼,所以只給查得到的使用者名稱;查不到就是 null,呼叫端整個不顯示(寧可不顯示也不洩
 * 內部 id)。詳情頁、分享圖、metadata 與 feed 都用這一支。
 */
export async function publicAuthorName(raw: unknown): Promise<string | null> {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const rows = await db().select({ name: users.name }).from(users).where(eq(users.id, raw)).limit(1);
  return rows[0]?.name ?? null;
}
