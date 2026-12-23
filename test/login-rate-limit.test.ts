import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";

// 密碼登入的次數上限(src/lib/rate-limit.ts takeLoginAttempt):先佔額度再驗密碼,一批同時送出
// 的請求驗得到密碼的也只有上限那麼多個。

vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => undefined,
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
}));
vi.mock("@/lib/signed-in", () => ({ fireSignedIn: async () => {} }));

const checks = vi.hoisted(() => ({ n: 0 }));
vi.mock("@/lib/auth", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/auth")>();
  return {
    ...actual,
    getActivePasswordHashingProfile: async () => ({ dummyHash: "dummy", iterations: 1 }),
    verifyPassword: async (password: string) => {
      checks.n += 1;
      return password === "right-password";
    },
  };
});

import { POST } from "../src/app/api/auth/login/route";

const d1 = () => (env as unknown as { DB: D1Database }).DB;
const LIMIT = 10;

const login = (password: string, email = "ed@test.com", ip = "203.0.113.1") =>
  POST(
    new Request("https://cms.test/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://cms.test", "cf-connecting-ip": ip },
      body: JSON.stringify({ email, password }),
    }),
  ).then((res) => res.status);
const tally = (statuses: number[], status: number) => statuses.filter((s) => s === status).length;

beforeAll(async () => {
  for (const ddl of [
    "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'editor', created_at INTEGER NOT NULL, avatar_key TEXT, staff_role_id TEXT, email_verified_at INTEGER);",
    "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL);",
    "CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL);",
  ]) await d1().exec(ddl);
});

beforeEach(async () => {
  for (const table of ["users", "sessions", "login_attempts"]) await d1().exec(`DELETE FROM ${table};`);
  await d1().exec(
    "INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('ed', 'ed@test.com', 'x', 'Ed', 'editor', 1);",
  );
  checks.n = 0;
});

describe("password sign-in limit", () => {
  it("lets no more than the limit through when the guesses arrive together", async () => {
    const statuses = await Promise.all(Array.from({ length: 30 }, (_, i) => login(`guess-${i}`)));
    expect(checks.n).toBe(LIMIT);
    expect([tally(statuses, 401), tally(statuses, 429)]).toEqual([LIMIT, 20]);
  });

  it("holds per email when the guesses come from many addresses", async () => {
    await Promise.all(Array.from({ length: 30 }, (_, i) => login(`guess-${i}`, "ed@test.com", `198.51.100.${i}`)));
    expect(checks.n).toBe(LIMIT);
    // 被 email 擋下的不算那個 ip 猜過一次。
    const { results } = await d1()
      .prepare("SELECT key FROM login_attempts WHERE key LIKE 'ip:%' AND count > 0")
      .all();
    expect(results).toHaveLength(LIMIT);
  });

  it("a blocked address does not use up other people's attempts", async () => {
    for (let i = 0; i < LIMIT; i++) await login("wrong", `n${i}@test.com`);
    expect(await login("wrong")).toBe(429);
    expect(await login("right-password", "ed@test.com", "198.51.100.9")).toBe(200);
    expect(await d1().prepare("SELECT 1 FROM login_attempts WHERE key = 'email:ed@test.com'").first()).toBeNull();
  });

  it("successful sign-ins never count", async () => {
    for (let i = 0; i < LIMIT + 5; i++) expect(await login("right-password")).toBe(200);
    for (let i = 0; i < LIMIT - 1; i++) expect(await login("wrong")).toBe(401);
    expect(await login("right-password")).toBe(200);
  });
});
