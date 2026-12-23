import { authErrorResponse, isFullAdmin, requireAuth } from "@/lib/auth";
import { previewPath } from "@/lib/preview";

// 草稿預覽列(ext/dx/views/PreviewBar.tsx)問的:網站上這一頁在後台的編輯頁,與能不能請小幫手處理。
//
//   GET /api/preview/links?path=/blog/hello   → { edit: "/admin/ext/…/edit?id=…" | null, agent: boolean, draft: boolean }
//
// draft:結束預覽之後這一頁就看不到了(還沒發佈),要回首頁而不是停在 404。
// 編輯以上才問得到。兩個入口都是完整管理員的頁面,其他人拿到的是 null / false。

export const dynamic = "force-dynamic";

const reply = (body: { edit: string | null; agent: boolean; draft: boolean }): Response =>
  Response.json(body, { headers: { "cache-control": "private, no-store" } });

export async function GET(req: Request): Promise<Response> {
  let user;
  try {
    user = await requireAuth("editor");
  } catch (e) {
    const res = authErrorResponse(e);
    if (res) return res;
    throw e;
  }
  const path = previewPath(new URL(req.url).searchParams.get("path"));
  if (path === null) return Response.json({ error: "invalid_path" }, { status: 400 });

  // 這條鏈會經 loader:handler 內才載入(同 /api/admin/agent/chat)。
  const [{ resolveAgentPage }, { findAgentType }, { isAgentAvailable }] = await Promise.all([
    import("@/ext/dx/agent-page"),
    import("@/ext/dx/agent-types"),
    import("@/lib/ai"),
  ]);
  const [page, agent] = await Promise.all([resolveAgentPage(path, "en", async () => []), isAgentAvailable()]);
  const draft = page?.status === "draft";
  if (!isFullAdmin(user)) return reply({ edit: null, agent: false, draft });
  const editPath = page?.kind === "entry" && page.type ? (await findAgentType(page.type))?.editPath : null;
  return reply({ edit: editPath && page?.id ? `${editPath}?id=${encodeURIComponent(page.id)}` : null, agent, draft });
}
