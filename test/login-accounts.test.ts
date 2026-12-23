import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";

// 第三方登入第一次進來要寫兩列(users + user_identities,src/lib/login-accounts.ts)。代用地址
// 是從對方的 id 算出來的,所以只寫成第一列的話,這個人之後每次登入都撞 email 的 UNIQUE。

vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => undefined,
}));

import { signInWithIdentity } from "../src/lib/login-accounts";

const d1 = () => (env as unknown as { DB: D1Database }).DB;
const count = async (table: string) =>
  (await d1().prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n;

beforeAll(async () => {
  for (const ddl of [
    "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'editor', created_at INTEGER NOT NULL, avatar_key TEXT, staff_role_id TEXT, email_verified_at INTEGER);",
    "CREATE TABLE IF NOT EXISTS user_identities (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, provider TEXT NOT NULL, provider_user_id TEXT NOT NULL, display TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER);",
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
  ]) await d1().exec(ddl);
});

beforeEach(async () => {
  for (const table of ["users", "user_identities", "settings"]) await d1().exec(`DELETE FROM ${table};`);
});

describe("first sign-in through a provider", () => {
  const signIn = () => signInWithIdentity("line-login", { sub: "U123", name: "Mei" }, "Mei", "Member");

  it("writes nothing when the identity cannot be written, so the next sign-in works", async () => {
    await d1().exec(
      "CREATE TRIGGER fail_identity BEFORE INSERT ON user_identities BEGIN SELECT RAISE(ABORT, 'transient'); END;",
    );
    await expect(signIn()).rejects.toThrow();
    await d1().exec("DROP TRIGGER fail_identity;");
    expect(await count("users")).toBe(0);

    const first = await signIn();
    expect(first).toMatchObject({ ok: true, emailVerified: false });
    expect(await signIn()).toEqual(first);
    expect([await count("users"), await count("user_identities")]).toEqual([1, 1]);
  });
});
