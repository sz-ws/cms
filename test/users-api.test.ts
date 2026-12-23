import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";

// users 管理 API 的 binding-backed 整合測試(miniflare D1)。
// 重點在 PATCH /api/users/[id](/admin/users 編輯 sidebar 的後端):
// 欄位白名單(.strict())、自我降權防呆、404、password 走 hashPassword 管線。

vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => (env as { STORAGE?: unknown }).STORAGE,
}));

// requireAuth 由測試控制(pool-workers 無 request-scoped cookies);
// role gating 語意與真實版一致:未登入 401、role 不符 403。
const authState = vi.hoisted(() => ({
  user: null as
    | null
    | { id: string; email: string; name: string; role: "admin" | "editor" },
}));
vi.mock("@/lib/auth", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/auth")>();
  return {
    ...actual,
    requireAuth: async (role?: "admin") => {
      if (!authState.user) throw new actual.AuthError(401);
      if (role && authState.user.role !== role)
        throw new actual.AuthError(403);
      return authState.user;
    },
  };
});

// 2.0 頁面快取:公開的內容頁會顯示作者名字(DetailView),改名要讓存起來的頁面重算;
// 只改角色或密碼不影響公開頁,不通知。
const publicCache = vi.hoisted(() => ({ reasons: [] as string[] }));
vi.mock("@/lib/public-cache", () => ({
  publicContentChanged: (reason: string) => {
    publicCache.reasons.push(reason);
  },
}));

const cookieState = vi.hoisted(() => ({ token: null as string | null }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "session" && cookieState.token ? { value: cookieState.token } : undefined,
    set: () => {},
    delete: () => {},
  }),
}));

import { createSession } from "../src/lib/auth";
import { PATCH, DELETE } from "../src/app/api/users/[id]/route";

type TestEnv = { DB: D1Database };
const d1 = () => (env as TestEnv).DB;

const ORIGIN = "https://cms.test";

function patchReq(id: string, body: unknown, origin = ORIGIN): Request {
  return new Request(`${ORIGIN}/api/users/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify(body),
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

const ADMIN = {
  id: "u-admin",
  email: "admin@test.com",
  name: "Admin",
  role: "admin" as const,
};
const EDITOR = {
  id: "u-editor",
  email: "editor@test.com",
  name: "Editor",
  role: "editor" as const,
};

beforeAll(async () => {
  // 1.50.0:getSessionUser LEFT JOIN staff_roles(自訂角色)。
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS staff_roles (id TEXT PRIMARY KEY, name TEXT NOT NULL, access TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'editor', created_at INTEGER NOT NULL, avatar_key TEXT, staff_role_id TEXT);",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL);",
  );
});

beforeEach(async () => {
  await d1().exec("DELETE FROM sessions;");
  cookieState.token = null;
  await d1().exec("DELETE FROM users;");
  await d1().exec("DELETE FROM settings;");
  for (const u of [ADMIN, EDITOR]) {
    await d1()
      .prepare(
        "INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, 'x', ?, ?, 1000)",
      )
      .bind(u.id, u.email, u.name, u.role)
      .run();
  }
  authState.user = ADMIN;
  publicCache.reasons = [];
});

describe("PATCH /api/users/[id] — guards", () => {
  it("403 on cross-origin", async () => {
    const res = await PATCH(
      patchReq(EDITOR.id, { name: "X" }, "https://evil.test"),
      params(EDITOR.id),
    );
    expect(res.status).toBe(403);
  });

  it("401 unauthenticated / 403 non-admin", async () => {
    authState.user = null;
    expect(
      (await PATCH(patchReq(EDITOR.id, { name: "X" }), params(EDITOR.id)))
        .status,
    ).toBe(401);
    authState.user = EDITOR;
    expect(
      (await PATCH(patchReq(ADMIN.id, { name: "X" }), params(ADMIN.id)))
        .status,
    ).toBe(403);
  });

  it("400 on empty patch, unknown keys (strict), email smuggling, short password", async () => {
    for (const body of [
      {},
      { nope: 1 },
      { email: "new@test.com" },
      { password: "short" },
    ]) {
      const res = await PATCH(patchReq(EDITOR.id, body), params(EDITOR.id));
      expect(res.status).toBe(400);
    }
  });

  it("400 cannot_change_own_role; 404 unknown user", async () => {
    const own = await PATCH(
      patchReq(ADMIN.id, { role: "editor" }),
      params(ADMIN.id),
    );
    expect(own.status).toBe(400);
    expect(((await own.json()) as { error: string }).error).toBe(
      "cannot_change_own_role",
    );

    const missing = await PATCH(
      patchReq("u-ghost", { name: "X" }),
      params("u-ghost"),
    );
    expect(missing.status).toBe(404);
  });
});

describe("PATCH /api/users/[id] — updates", () => {
  it("updates name + role on another user and returns the row sans hash", async () => {
    const res = await PATCH(
      patchReq(EDITOR.id, { name: "Promoted", role: "admin" }),
      params(EDITOR.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: Record<string, unknown> };
    expect(body.user).toEqual({
      id: EDITOR.id,
      email: EDITOR.email,
      name: "Promoted",
      role: "admin",
      avatarKey: null,
      // 1.50.0:自訂角色(沒有就是 null)。
      staffRoleId: null,
    });
    expect("passwordHash" in body.user).toBe(false);
  });

  it("same-value own role is a no-op success; own name change allowed", async () => {
    const res = await PATCH(
      patchReq(ADMIN.id, { role: "admin", name: "Renamed" }),
      params(ADMIN.id),
    );
    expect(res.status).toBe(200);
    const row = await d1()
      .prepare("SELECT name FROM users WHERE id = ?")
      .bind(ADMIN.id)
      .first<{ name: string }>();
    expect(row?.name).toBe("Renamed");
    expect(publicCache.reasons).toEqual(["user:name"]);
  });

  it("a role-only change does not touch the page cache (2.0)", async () => {
    const res = await PATCH(patchReq(EDITOR.id, { role: "admin" }), params(EDITOR.id));
    expect(res.status).toBe(200);
    expect(publicCache.reasons).toEqual([]);
  });

  it("password change rewrites password_hash via hashPassword", async () => {
    const before = await d1()
      .prepare("SELECT password_hash FROM users WHERE id = ?")
      .bind(EDITOR.id)
      .first<{ password_hash: string }>();
    const res = await PATCH(
      patchReq(EDITOR.id, { password: "newpass-123" }),
      params(EDITOR.id),
    );
    expect(res.status).toBe(200);
    const after = await d1()
      .prepare("SELECT password_hash FROM users WHERE id = ?")
      .bind(EDITOR.id)
      .first<{ password_hash: string }>();
    expect(after?.password_hash).not.toBe(before?.password_hash);
    expect(after?.password_hash.length).toBeGreaterThan(20);
  });
});

describe("PATCH /api/users/[id] — a new password signs the person out", () => {
  const sessionsOf = async (userId: string) => {
    const { results } = await d1()
      .prepare("SELECT id FROM sessions WHERE user_id = ?")
      .bind(userId)
      .all<{ id: string }>();
    return results.length;
  };

  it("ends every session of that person and nobody else's", async () => {
    await createSession(EDITOR.id);
    await createSession(EDITOR.id);
    cookieState.token = await createSession(ADMIN.id);
    const res = await PATCH(patchReq(EDITOR.id, { password: "newpass-123" }), params(EDITOR.id));
    expect(res.status).toBe(200);
    expect(await sessionsOf(EDITOR.id)).toBe(0);
    expect(await sessionsOf(ADMIN.id)).toBe(1);
  });

  it("an admin changing their own password stays signed in here only", async () => {
    await createSession(ADMIN.id);
    const { getSessionUser } = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
    cookieState.token = await createSession(ADMIN.id);
    expect((await PATCH(patchReq(ADMIN.id, { password: "newpass-123" }), params(ADMIN.id))).status).toBe(200);
    expect(await sessionsOf(ADMIN.id)).toBe(1);
    expect((await getSessionUser())?.id).toBe(ADMIN.id);
  });

  it("a change without a password leaves the sessions alone", async () => {
    await createSession(EDITOR.id);
    await PATCH(patchReq(EDITOR.id, { name: "Ed", role: "guest" }), params(EDITOR.id));
    expect(await sessionsOf(EDITOR.id)).toBe(1);
  });
});

describe("DELETE /api/users/[id] — regression", () => {
  it("400 on self, 200 removes another user", async () => {
    const delReq = (id: string) =>
      new Request(`${ORIGIN}/api/users/${id}`, {
        method: "DELETE",
        headers: { Origin: ORIGIN },
      });
    expect((await DELETE(delReq(ADMIN.id), params(ADMIN.id))).status).toBe(
      400,
    );
    expect((await DELETE(delReq(EDITOR.id), params(EDITOR.id))).status).toBe(
      200,
    );
    const n = await d1()
      .prepare("SELECT COUNT(*) AS n FROM users")
      .first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  // 2.0:公開頁顯示作者名字,刪掉作者要讓存起來的頁面重算;沒有刪到任何一列就不必。
  it("refreshes the stored public pages only when a user was deleted", async () => {
    const delReq = (id: string) =>
      new Request(`${ORIGIN}/api/users/${id}`, { method: "DELETE", headers: { Origin: ORIGIN } });
    expect((await DELETE(delReq("nobody"), params("nobody"))).status).toBe(200);
    expect(publicCache.reasons).toEqual([]);
    expect((await DELETE(delReq(EDITOR.id), params(EDITOR.id))).status).toBe(200);
    expect(publicCache.reasons).toEqual(["user:delete"]);
  });
});
