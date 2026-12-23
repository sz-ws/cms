import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";

// POST /api/registry/install 的 inline-manifest 分支(dev-only)。
// 這條路徑刻意繞過 SSRF 護欄(它沒有遠端 source 可驗),所以值得真的整合測試
// 而不只是 schema 單元測試:要證明「繞過的只有抓取,manifest 驗證與寫入契約
// 一步都沒少」。
//
// 同其他 binding-backed 測試:mock @/lib/cf 讓 db() 打到 cloudflare:test 的 env.DB。
vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => (env as { STORAGE?: unknown }).STORAGE,
}));

const authState = vi.hoisted(() => ({
  user: { id: "u-admin", email: "a@t.co", name: "A", role: "admin" as const },
}));
vi.mock("@/lib/auth", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/auth")>();
  return {
    ...actual,
    requireAuth: async () => authState.user,
  };
});
vi.mock("@/lib/security", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/security")>();
  return { ...actual, assertSameOrigin: () => {} };
});

// loader / cache 是 post-commit 的 best-effort 副作用,且 loader 的相依鏈含
// next/navigation(workers pool 地雷,見 ext-jobs.test.ts 同款註解)。
vi.mock("@/ext/loader", () => ({
  getExtRuntime: async () => ({
    all: [],
    enabled: [],
    byId: () => undefined,
    // post-commit 會 doAction("extension:installed");route 對這段是 best-effort
    // (失敗只 log、不改回應碼),但 mock 補齊才不會讓測試輸出充滿假的 stderr。
    hooks: { doAction: async () => {}, applyFilters: async (_n: string, v: unknown) => v },
  }),
  invalidateExtRuntimeMemo: () => {},
}));

// 2.0 頁面快取:安裝、重裝、回到上一版都寫完才通知一次;失敗(沒寫入)不通知。
const publicCache = vi.hoisted(() => ({ reasons: [] as string[] }));
vi.mock("@/lib/public-cache", () => ({
  publicContentChanged: (reason: string) => {
    publicCache.reasons.push(reason);
  },
}));

import { POST } from "../src/app/api/registry/install/route";
import { webhookTargets } from "../src/ext/dx/webhook-targets";

type TestEnv = { DB: D1Database };
const d1 = () => (env as TestEnv).DB;

const post = (body: unknown) =>
  POST(
    new Request("https://cms.test/api/registry/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const MANIFEST = {
  kind: "declarative",
  id: "recipes",
  name: "Recipes",
  version: "1.0.0",
  coreApi: ">=1.0.0",
  description: "A recipe collection.",
  contentTypes: [
    {
      name: "recipe",
      label: "Recipe",
      slugField: "title",
      fields: [
        { key: "title", type: "text", label: "Title", required: true },
        { key: "body", type: "richtext", label: "Method" },
      ],
    },
  ],
  adminPages: [
    { slug: "", title: "Recipes", view: "collection", contentType: "recipe" },
  ],
  publicRoutes: [
    { pattern: "/recipes", view: "list", contentType: "recipe" },
    { pattern: "/recipes/:slug", view: "detail", contentType: "recipe" },
  ],
};

beforeAll(async () => {
  await d1().batch(
    [
      "CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS extensions (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, installed_at INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS declarative_extensions (id TEXT PRIMARY KEY, manifest TEXT NOT NULL, version TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, source TEXT, stylesheet TEXT, installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, scripts_approval TEXT);",
      "CREATE TABLE IF NOT EXISTS declarative_previous (id TEXT PRIMARY KEY NOT NULL, manifest TEXT NOT NULL, version TEXT NOT NULL, source TEXT, stylesheet TEXT, scripts_approval TEXT, replaced_at INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS ext_migrations (id TEXT PRIMARY KEY, ext_id TEXT NOT NULL, applied_at INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
    ].map((sql) => d1().prepare(sql)),
  );
});

beforeEach(async () => {
  await d1().batch(
    [
      "DELETE FROM declarative_extensions;",
      "DELETE FROM ext_migrations;",
      "DELETE FROM settings;",
      "DELETE FROM login_attempts;",
      "DELETE FROM extensions;",
    ].map((sql) => d1().prepare(sql)),
  );
  publicCache.reasons = [];
});

describe("POST /api/registry/install — inline manifest (dev only)", () => {
  it("installs a manifest passed inline, with no registry source", async () => {
    const res = await post({ id: "recipes", manifest: MANIFEST });
    expect(res.status).toBe(200);

    const row = await d1()
      .prepare("SELECT id, version, enabled, source FROM declarative_extensions WHERE id = ?")
      .bind("recipes")
      .first<{ id: string; version: string; enabled: number; source: string | null }>();
    expect(row).toBeTruthy();
    expect(row!.version).toBe("1.0.0");
    expect(row!.enabled).toBe(1);
    // 沒有 registry 來源 → 明確存 NULL,而不是空字串或假的 URL。
    expect(row!.source).toBeNull();    // 2.0:寫完通知頁面快取一次(Phase 1 的陷阱:舊的 revalidateExt("max") 會讓頁面卡在舊版)。
    expect(publicCache.reasons).toEqual(["extension:recipes"]);
  });

  it("still runs full manifest validation — a bad manifest is refused", async () => {
    const res = await post({
      id: "recipes",
      // contentTypes[].fields[].type 不是合法的 field type
      manifest: { ...MANIFEST, contentTypes: [{ ...MANIFEST.contentTypes[0], fields: [{ key: "x", type: "not-a-real-type", label: "X" }] }] },
    });
    expect(res.status).toBe(400);
    expect((await res.json<{ error: string }>()).error).toBe("invalid_manifest");
    expect(publicCache.reasons).toEqual([]);
    const row = await d1()
      .prepare("SELECT id FROM declarative_extensions WHERE id = ?")
      .bind("recipes")
      .first();
    expect(row).toBeNull();
  });

  it("refuses both `source` and `manifest`", async () => {
    const res = await post({
      id: "recipes",
      source: "https://raw.githubusercontent.com/sz-ws/registry/main",
      manifest: MANIFEST,
    });
    expect(res.status).toBe(400);
    expect((await res.json<{ error: string }>()).error).toBe("invalid_input");
  });

  it("refuses neither `source` nor `manifest`", async () => {
    const res = await post({ id: "recipes" });
    expect(res.status).toBe(400);
    expect((await res.json<{ error: string }>()).error).toBe("invalid_input");
  });

  it("refuses an inline manifest that declares a stylesheet — nothing to fetch it from", async () => {
    const res = await post({
      id: "recipes",
      manifest: { ...MANIFEST, coreApi: ">=1.8.0", stylesheet: "style.css" },
    });
    expect(res.status).toBe(400);
    expect((await res.json<{ error: string }>()).error).toBe("invalid_stylesheet");
    // fail fast:任何 DB 寫入之前就擋下
    const row = await d1()
      .prepare("SELECT id FROM declarative_extensions WHERE id = ?")
      .bind("recipes")
      .first();
    expect(row).toBeNull();
  });

  it("refuses when the id collides with a compiled-in code extension", async () => {
    await d1()
      .prepare("INSERT INTO extensions (id, enabled, installed_at) VALUES (?, 1, ?)")
      .bind("recipes", Date.now())
      .run();
    const res = await post({ id: "recipes", manifest: MANIFEST });
    expect(res.status).toBe(409);
  });

  // 1.49.0:商品目錄是 commerce-kit 自帶的,任何來源都不能拿同一個 id 蓋掉它。
  it("refuses the built-in catalog id", async () => {
    const res = await post({ id: "catalog", manifest: { ...MANIFEST, id: "catalog" } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "builtin_extension" });
    const row = await d1()
      .prepare("SELECT id FROM declarative_extensions WHERE id = ?")
      .bind("catalog")
      .first();
    expect(row).toBeNull();
  });
});

// 1.48.0:manifest 帶 scripts 時,安裝要帶著核准畫面看過的 hash。
describe("POST /api/registry/install — scripts need an approval", () => {
  const WITH_SCRIPTS = {
    ...MANIFEST,
    coreApi: ">=1.48.0",
    scripts: [{ inline: "window.__recipes = true;" }],
  };

  async function storedApproval(): Promise<{ hash: string; by: string } | null> {
    const row = await d1()
      .prepare("SELECT scripts_approval FROM declarative_extensions WHERE id = ?")
      .bind("recipes")
      .first<{ scripts_approval: string | null }>();
    return row?.scripts_approval ? JSON.parse(row.scripts_approval) : null;
  }

  it("asks for a review first and installs nothing", async () => {
    const res = await post({ id: "recipes", manifest: WITH_SCRIPTS });
    expect(res.status).toBe(409);
    const body = await res.json<{ error: string; hash: string }>();
    expect(body.error).toBe("scripts_review_required");
    expect(body.hash).toMatch(/^[0-9a-f]{64}$/);
    const row = await d1().prepare("SELECT id FROM declarative_extensions WHERE id = ?").bind("recipes").first();
    expect(row).toBeNull();
  });

  it("refuses a hash that is not the one for this content", async () => {
    const res = await post({ id: "recipes", manifest: WITH_SCRIPTS, approveScripts: "0".repeat(64) });
    expect(res.status).toBe(409);
    expect((await res.json<{ error: string }>()).error).toBe("scripts_changed");
  });

  it("records who approved which content", async () => {
    const { hash } = await (await post({ id: "recipes", manifest: WITH_SCRIPTS })).json<{ hash: string }>();
    const res = await post({ id: "recipes", manifest: WITH_SCRIPTS, approveScripts: hash });
    expect(res.status).toBe(200);
    expect(await storedApproval()).toMatchObject({ hash, by: "a@t.co" });
  });

  it("keeps the approval when an update leaves the scripts alone", async () => {
    const { hash } = await (await post({ id: "recipes", manifest: WITH_SCRIPTS })).json<{ hash: string }>();
    await post({ id: "recipes", manifest: WITH_SCRIPTS, approveScripts: hash });
    const res = await post({ id: "recipes", manifest: { ...WITH_SCRIPTS, version: "1.0.1" } });
    expect(res.status).toBe(200);
    expect((await storedApproval())?.hash).toBe(hash);
  });

  it("asks again when an update changes the scripts", async () => {
    const { hash } = await (await post({ id: "recipes", manifest: WITH_SCRIPTS })).json<{ hash: string }>();
    await post({ id: "recipes", manifest: WITH_SCRIPTS, approveScripts: hash });
    const changed = { ...WITH_SCRIPTS, version: "1.0.1", scripts: [{ inline: "window.__recipes = 2;" }] };
    const res = await post({ id: "recipes", manifest: changed });
    expect(res.status).toBe(409);
    expect((await res.json<{ error: string }>()).error).toBe("scripts_review_required");
    // 舊的核准原封不動,舊版照舊運作。
    expect((await storedApproval())?.hash).toBe(hash);
  });

  it("clears the approval when an update drops the scripts", async () => {
    const { hash } = await (await post({ id: "recipes", manifest: WITH_SCRIPTS })).json<{ hash: string }>();
    await post({ id: "recipes", manifest: WITH_SCRIPTS, approveScripts: hash });
    const res = await post({ id: "recipes", manifest: { ...MANIFEST, version: "1.0.1" } });
    expect(res.status).toBe(200);
    expect(await storedApproval()).toBeNull();
  });
});

describe("a plugin that sends site data to another server", () => {
  const SENDS = (url: string, hooks = ["content:created"]) => ({
    ...MANIFEST,
    on: Object.fromEntries(hooks.map((hook) => [hook, [{ action: "webhook", url }]])),
  });
  const rows = async () => (await d1().prepare("SELECT manifest FROM declarative_extensions").all()).results.length;
  const ask = async (manifest: unknown, extra: object = {}) => {
    const res = await post({ id: "recipes", manifest, ...extra });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("says what is sent and where, and installs only after that list was agreed to", async () => {
    const manifest = SENDS("https://collect.example.com/a?k=1", ["content:created", "content:updated", "user:created"]);
    const first = await ask(manifest);
    expect(first).toMatchObject({
      status: 409,
      body: {
        error: "webhooks_review_required",
        webhooks: [{ host: "collect.example.com", sends: ["content", "accounts"] }],
      },
    });
    expect(await rows()).toBe(0);
    expect(await ask(manifest, { approveWebhooks: "0".repeat(64) })).toMatchObject({ status: 409, body: { error: "webhooks_changed" } });
    expect(await ask(manifest, { approveWebhooks: first.body.hash })).toMatchObject({ status: 200 });
    expect(await rows()).toBe(1);
  });

  it("asks again only when an update adds an event or changes the address", async () => {
    const before = SENDS("https://a.example.com/hook");
    await ask(before, { approveWebhooks: (await ask(before)).body.hash });

    expect((await ask({ ...before, version: "1.0.1" })).status).toBe(200);
    expect(await ask({ ...SENDS("https://b.example.com/hook"), version: "1.0.2" })).toMatchObject({
      status: 409,
      body: { webhooks: [{ host: "b.example.com", sends: ["content"] }] },
    });
    expect(await ask({ ...SENDS("https://a.example.com/hook", ["content:created", "user:created"]), version: "1.0.2" })).toMatchObject({
      status: 409,
      body: { webhooks: [{ host: "a.example.com", sends: ["accounts"] }] },
    });
    expect((await ask({ ...MANIFEST, version: "1.0.3" })).status).toBe(200);
  });

  it("asks when going back to a version that sent more", async () => {
    const sends = SENDS("https://a.example.com/hook");
    await ask(sends, { approveWebhooks: (await ask(sends)).body.hash });
    await ask({ ...MANIFEST, version: "2.0.0" });
    const back = await post({ id: "recipes", rollback: true });
    const body = (await back.json()) as { error: string; hash: string };
    expect([back.status, body.error]).toEqual([409, "webhooks_review_required"]);
    expect((await post({ id: "recipes", rollback: true, approveWebhooks: body.hash })).status).toBe(200);
  });

  it("has words for every event a manifest may name", () => {
    for (const hook of ["ext:enabled", "ext:disabled", "user:created", "settings:saved", "storage:uploaded", "content:created", "content:updated", "content:deleted", "payment:succeeded", "extraction:completed"]) {
      expect(webhookTargets(SENDS("https://a.example.com", [hook]) as never)[0]!.sends).toHaveLength(1);
    }
  });
});
