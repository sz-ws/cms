import type { ContentProvider } from "../capabilities";
import { listRevisions } from "@/lib/revisions";
import { getContentPublishAt } from "./content-provider";
import { ENTRY_VERSION_HEADER, type StoredEntry } from "./edit-conflict";

// edit-conflict.ts 的 server 端:讀版本 header、組 409。

/** 沒帶 → undefined(不檢查);帶了但不是版本號 → 400,不能默默當成沒帶。 */
export function readExpectedVersion(req: Request): number | undefined | Response {
  const raw = req.headers.get(ENTRY_VERSION_HEADER);
  if (raw === null) return undefined;
  const version = /^\d{1,16}$/.test(raw) ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(version)
    ? version
    : Response.json({ error: "invalid_version" }, { status: 400 });
}

/** 最後存檔的人。版本比這一次寫入舊(歷史關掉、排程發佈不留版本)就不是他。 */
async function lastEditor(id: string, updatedAt: number): Promise<string | null> {
  try {
    const [latest] = await listRevisions(id, 1);
    return latest && latest.createdAt >= updatedAt ? latest.actorName : null;
  } catch (e) {
    console.error("[dx:conflict] revision history unavailable", id, e);
    return null;
  }
}

/** 409,帶著目前存的那一份,讓編輯器列出差異。那一筆剛被刪掉 → 404。 */
export async function conflictResponse(
  provider: ContentProvider,
  type: string,
  id: string,
): Promise<Response> {
  const current = await provider.get(type, id);
  if (!current) return Response.json({ error: "not_found" }, { status: 404 });
  const entry: StoredEntry = {
    data: current.data,
    status: current.status,
    publishAt: await getContentPublishAt(id),
    updatedAt: current.updatedAt,
    changedBy: await lastEditor(id, current.updatedAt),
  };
  return Response.json({ error: "edit_conflict", entry }, { status: 409 });
}
