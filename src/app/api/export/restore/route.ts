import { z } from "zod";
import { guardMutation } from "@/lib/api-guard";
import { requireAuth } from "@/lib/auth";
import { readBoundedJsonObject } from "@/lib/body-limit";
import { EXPORT_FORMAT, RESTORE_BATCH_BYTES, RESTORE_BATCH_ENTRIES, RESTORE_ENTRY_BYTES } from "@/lib/content-format";
import { restoreEntries } from "@/lib/content-import";

// POST /api/export/restore —— 還原匯出檔裡的一批內容(規則在 src/lib/content-import.ts)。
// 只有完整管理員,同 /api/export。瀏覽器把檔案切成小批送來;預設是只看不寫,write: true 才寫,
// overwrite: true 才會換掉網站上不一樣的。

const MAX_BODY_BYTES = RESTORE_BATCH_BYTES + RESTORE_ENTRY_BYTES;

const bodySchema = z.strictObject({
  format: z.string(),
  write: z.boolean().default(false),
  overwrite: z.boolean().default(false),
  entries: z.array(z.unknown()).min(1).max(RESTORE_BATCH_ENTRIES),
});

export async function POST(req: Request): Promise<Response> {
  const user = await guardMutation(req, () => requireAuth("admin"));
  if (user instanceof Response) return user;

  const body = await readBoundedJsonObject(req, MAX_BODY_BYTES, "export/restore");
  if (!body.ok) {
    return body.reason === "too_large"
      ? Response.json({ error: "payload_too_large" }, { status: 413 })
      : Response.json({ error: "invalid_input" }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(body.value);
  if (!parsed.success) return Response.json({ error: "invalid_input" }, { status: 400 });
  if (parsed.data.format !== EXPORT_FORMAT) {
    return Response.json({ error: "unsupported_format", supported: EXPORT_FORMAT }, { status: 400 });
  }
  const { entries, write, overwrite } = parsed.data;
  try {
    return Response.json({ results: await restoreEntries(entries, { write, overwrite, actorId: user.id }) });
  } catch (error) {
    // 一批是一個交易:失敗就是這一批什麼都沒寫,再跑一次會從這裡接著做。
    console.error("[restore] batch failed", error);
    return Response.json({ error: "internal_error" }, { status: 500 });
  }
}
