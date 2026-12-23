import { z } from "zod";
import { requireAuth, authErrorResponse } from "@/lib/auth";
import { assertSameOrigin, originErrorResponse } from "@/lib/security";
import { hitRateLimit } from "@/lib/rate-limit";
import { readBoundedJsonObject } from "@/lib/body-limit";
import { requestStop } from "@/ext/agent-runs";

// 停止鈕:POST /api/admin/agent/stop { runId }。
//
// 只關掉連線不夠:server 那邊的工具可能正做到一半,而且畫面拿不到「做到哪裡」。這裡在
// 那次執行上留一個記號,loop 在步與步之間、每次自動存草稿之前、以及等模型寫字時看它,
// 停下來之後照常把已經完成的部分交回去。

const bodySchema = z.object({ runId: z.string().min(1).max(200) }).strict();

export async function POST(req: Request): Promise<Response> {
  try {
    assertSameOrigin(req);
  } catch (e) {
    const r = originErrorResponse(e);
    if (r) return r;
    throw e;
  }

  let user;
  try {
    user = await requireAuth("admin");
  } catch (e) {
    const r = authErrorResponse(e);
    if (r) return r;
    throw e;
  }

  if (await hitRateLimit(user.id, { namespace: "agent-stop", limit: 30, windowMs: 60_000 })) {
    return Response.json({ error: "rate_limited" }, { status: 429 });
  }

  const body = await readBoundedJsonObject(req, 1_000, "agent-stop");
  const parsed = body.ok ? bodySchema.safeParse(body.value) : null;
  if (!parsed?.success) return Response.json({ error: "invalid_input" }, { status: 400 });

  // 別人的執行與不存在的執行回同一個答案。
  const stopped = await requestStop(user.id, parsed.data.runId);
  return stopped ? Response.json({ ok: true }) : Response.json({ error: "run_not_found" }, { status: 404 });
}
