import { beforeEach, describe, expect, it, vi } from "vitest";

// 草稿預覽列問的:這一頁的編輯頁在哪、能不能請小幫手處理。只有完整的管理員拿得到入口。

const state = vi.hoisted(() => ({ user: null as null | { role: string; staffRole?: { id: string; name: string } } }));
vi.mock("@/lib/auth", async (importActual) => {
  const actual = await importActual<typeof import("../src/lib/auth")>();
  return {
    ...actual,
    requireAuth: async () => {
      if (!state.user) throw new actual.AuthError(401);
      if (state.user.role === "guest") throw new actual.AuthError(403);
      return state.user;
    },
  };
});
vi.mock("@/lib/ai", () => ({ isAgentAvailable: async () => true }));
vi.mock("@/ext/dx/agent-page", () => ({
  resolveAgentPage: async (path: string) => (path === "/posts/a" ? { kind: "entry", type: "blog.post", id: "a b", status: "draft" } : null),
}));
vi.mock("@/ext/dx/agent-types", () => ({ findAgentType: async () => ({ editPath: "/admin/ext/blog/edit" }) }));

import { GET } from "../src/app/api/preview/links/route";

const get = (path: string) => GET(new Request(`https://site.test/api/preview/links?path=${encodeURIComponent(path)}`));
beforeEach(() => {
  state.user = { role: "admin" };
});

describe("GET /api/preview/links", () => {
  it("管理員:編輯頁與小幫手;不是內容的頁面只有小幫手", async () => {
    const res = await get("/posts/a");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.json()).toEqual({ edit: "/admin/ext/blog/edit?id=a%20b", agent: true, draft: true });
    expect(await (await get("/")).json()).toEqual({ edit: null, agent: true, draft: false });
  });

  it("編輯與自訂角色沒有入口;沒登入、會員、不是公開頁的路徑被擋", async () => {
    for (const user of [{ role: "editor" }, { role: "admin", staffRole: { id: "r", name: "店員" } }]) {
      state.user = user;
      expect(await (await get("/posts/a")).json()).toEqual({ edit: null, agent: false, draft: true });
    }
    expect((await get("/admin")).status).toBe(400);
    state.user = { role: "guest" };
    expect((await get("/posts/a")).status).toBe(403);
    state.user = null;
    expect((await get("/posts/a")).status).toBe(401);
  });
});
