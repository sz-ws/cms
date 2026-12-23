import { authErrorResponse } from "@/lib/auth";
import { requireMediaAccess } from "@/lib/access-api";
import { assertSameOrigin, originErrorResponse } from "@/lib/security";
import { cleanStoredFiles, countStoredFiles } from "@/lib/storage";

// 媒體庫的「拿掉舊照片的拍攝地點」。POST { cursor: string | null } 做一批,回
// { checked, cleaned, unknown, cursor, total? };瀏覽器拿著 cursor 一直叫到 null。
//
// 一批的量在 lib/storage.ts 裡定死(幾個檔案、幾 MB),所以這裡不另外限速:限速要寫 D1,一個
// 有幾千張圖的網站會多寫幾百次。只有能管理媒體庫的人叫得到。

export async function POST(req: Request): Promise<Response> {
  try {
    assertSameOrigin(req);
    await requireMediaAccess("manage");
  } catch (e) {
    const res = originErrorResponse(e) ?? authErrorResponse(e);
    if (res) return res;
    throw e;
  }
  const body: unknown = await req.json().catch(() => null);
  const raw = typeof body === "object" && body !== null ? (body as { cursor?: unknown }).cursor : null;
  const cursor = typeof raw === "string" && raw.length <= 2000 ? raw : null;
  // 檔案總數只在開始時數一次。
  const total = cursor === null ? await countStoredFiles() : undefined;
  return Response.json({ ...(await cleanStoredFiles(cursor)), ...(total === undefined ? {} : { total }) });
}
