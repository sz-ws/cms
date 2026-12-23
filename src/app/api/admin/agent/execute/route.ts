import { z } from "zod";
import { requireAuth, authErrorResponse } from "@/lib/auth";
import { assertSameOrigin, originErrorResponse } from "@/lib/security";
import { hitRateLimit } from "@/lib/rate-limit";
import { readBoundedJsonObject } from "@/lib/body-limit";

// docs/spec-admin-agent.md §4:核可卡按下之後的唯一執行入口。
//
//   POST /api/admin/agent/execute   admin session + same-origin
//   body: { changeSetId, approve: ["c1", …], reject: [{ id: "c2", reason? }] }
//
// ── 請求裡沒有參數 ─────────────────────────────────────────────────────────
// 原本這裡收 `{ toolName, args }`,前端把提案原樣送回來就執行。那表示「管理員看到的」與
// 「真的執行的」是兩份,中間隔著一個瀏覽器;而一次核可好幾項之後,重送一次就是整批再做
// 一遍。現在請求只說**哪一組、哪幾項**:參數、工具、當時顯示的風險都從 server 自己存的
// 那一份讀(src/ext/agent-runs.ts),只認這位管理員自己的組,每一項只執行一次。
//
// 每一項執行時仍然重新驗 schema、重新判定風險、記 audit —— 核可是「可以做這件事」,
// 不是「不用再檢查」。
//
// ── 可以重複呼叫 ───────────────────────────────────────────────────────────
// 一個請求只做一部分(項數與時間各有上限),沒做完回 `done:false`,面板用同一份請求再叫一次。
// 決定只有第一次算數,所以斷線重送、連按兩下、重新整理之後再按,都只會拿到目前的狀態。
//
// workers pool 地雷同 chat route:registry/services 的相依鏈經 loader → interpret →
// next/navigation,一律 handler 內 dynamic import。

const MAX_BODY_BYTES = 64_000;
const MAX_ITEMS = 25;
const MAX_REASON_CHARS = 1_000;

const itemId = z.string().regex(/^c\d{1,6}$/);

const bodySchema = z
  .object({
    changeSetId: z.uuid(),
    approve: z.array(itemId).max(MAX_ITEMS),
    reject: z
      .array(z.object({ id: itemId, reason: z.string().max(MAX_REASON_CHARS).optional() }).strict())
      .max(MAX_ITEMS),
  })
  .strict();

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

  // 一組最多分三次做完,再加上等別的請求時的重問。沒有上限的執行端點等於把「按錯一個
  // 迴圈」的代價交給 D1。
  if (
    await hitRateLimit(user.id, {
      namespace: "agent-execute",
      limit: 60,
      windowMs: 60_000,
    })
  ) {
    return Response.json({ error: "rate_limited" }, { status: 429 });
  }

  const body = await readBoundedJsonObject(req, MAX_BODY_BYTES, "agent-execute");
  if (!body.ok) {
    return body.reason === "too_large"
      ? Response.json({ error: "payload_too_large" }, { status: 413 })
      : Response.json({ error: "invalid_input" }, { status: 400 });
  }

  const parsed = bodySchema.safeParse(body.value);
  if (!parsed.success) {
    return Response.json({ error: "invalid_input" }, { status: 400 });
  }

  // 見檔頭:全部 handler 內 dynamic import。
  const [{ buildAgentToolRegistry }, { createServices }, { executeChangeSet }, { resolveLocale }] = await Promise.all([
    import("@/ext/agent-tools-runtime"),
    import("@/ext/services"),
    import("@/ext/agent-runs"),
    import("@/ext/agent-prompt"),
  ]);
  // 與 /chat 走同一個接線點,兩邊認得的 tool 因此完全相同。
  const [registry, services] = await Promise.all([buildAgentToolRegistry(), createServices("core")]);

  const outcome = await executeChangeSet({
    setId: parsed.data.changeSetId,
    decision: { approve: parsed.data.approve, reject: parsed.data.reject },
    locale: await resolveLocale(),
    registry,
    ctx: { user, services },
  });
  // 別人的組與不存在、過期的組回同一個答案。
  if (outcome.status === "not_found") {
    return Response.json({ error: "change_set_not_found" }, { status: 404 });
  }
  if (outcome.status === "invalid") {
    return Response.json({ error: "invalid_input" }, { status: 400 });
  }
  const { done, items, content, changed } = outcome;
  return Response.json({ done, items, changed, ...(content === undefined ? {} : { content }) });
}
