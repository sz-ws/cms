import { and, desc, eq, isNotNull } from "drizzle-orm";
import { db } from "./db";
import { contentRevisions, contents } from "./schema";

// 舊網址:改了標題或 slug,原本的網址就沒有人接了。每一筆版本都記著當時的 slug,所以版本歷史
// 本來就是一本通訊錄 —— 這裡只是去查它。
//
// 規則:
//   - 只認「發佈過」的版本。只在草稿時用過的 slug 從來不是公開網址,問它一律沒有答案。
//   - 只指向**現在**已發佈的項目,回的是它現在的 slug。下架或刪除的項目:沒有答案,跟從來
//     不存在一樣(刪除時版本也一起搬進垃圾桶)。
//   - 現在就用著這個 slug 的已發佈項目一定贏。草稿佔著同一個 slug 時照樣轉到舊項目:草稿的
//     寫入本來就不改變公開頁,突然不轉反而等於告訴外面「這裡有一篇還沒發佈的東西」。
//   - 兩個項目先後用過同一個 slug:取最近的那一筆版本。
//
// 修剪會替每個發佈過的 slug 留下最新一筆(./revisions.ts 的 pruneRevisions)。版本紀錄關掉
// (core.revisions.keep = 0)之後改的名字查不到。

/** 發佈過的舊 slug → 那個項目現在的 slug;沒有就是 null。 */
export async function currentAddress(type: string, slug: string): Promise<string | null> {
  if (slug.length === 0) return null;
  const conn = db();
  const [taken, moved] = await conn.batch([
    conn
      .select({ id: contents.id })
      .from(contents)
      .where(and(eq(contents.type, type), eq(contents.slug, slug), eq(contents.status, "published")))
      .limit(1),
    conn
      .select({ slug: contents.slug })
      .from(contentRevisions)
      .innerJoin(contents, eq(contents.id, contentRevisions.contentId))
      .where(
        and(
          eq(contentRevisions.type, type),
          eq(contentRevisions.slug, slug),
          eq(contentRevisions.status, "published"),
          eq(contents.type, type),
          eq(contents.status, "published"),
          isNotNull(contents.slug),
        ),
      )
      .orderBy(desc(contentRevisions.createdAt), desc(contentRevisions.id))
      .limit(1),
  ]);
  if (taken.length > 0) return null;
  return moved[0]?.slug || null;
}
