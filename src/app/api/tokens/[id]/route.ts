import { guardMutation } from "@/lib/api-guard";
import { requireAuth } from "@/lib/auth";
import { revokeApiToken } from "@/lib/api-token";

// DELETE /api/tokens/[id]:撤銷 token。admin + Origin 檢查(cookie session mutation)。
// 撤銷後該 raw token 立即 401(見 authenticateApiToken)。
export async function DELETE(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const admitted = await guardMutation(req, () => requireAuth("admin"));
  if (admitted instanceof Response) return admitted;

  const { id } = await ctx.params;
  await revokeApiToken(id);
  return Response.json({ ok: true });
}
