import { guard } from "@/lib/api-guard";
import { requireAuth } from "@/lib/auth";
import { listLoginProviders, listUserIdentities } from "@/lib/oidc";

// spec-login-providers.md §6:GET /api/account/identities — requireAuth("guest")。
// 回自己的 identities(id, provider, display, createdAt, lastUsedAt)+ 可綁的
// provider 清單(clientId/secret 已設定者)。帳號自身端點,故放行 guest。
export async function GET(): Promise<Response> {
  const user = await guard(() => requireAuth("guest"));
  if (user instanceof Response) return user;

  const [identities, providers] = await Promise.all([
    listUserIdentities(user.id),
    listLoginProviders(),
  ]);
  return Response.json({ identities, providers });
}
