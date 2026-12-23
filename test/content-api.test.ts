import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";

// roadmap #1 §6:Public Content API + API tokens 的 binding-backed 整合測試(miniflare D1)。
// 同既有測試:mock @/lib/cf 讓 getDB 直接回傳 cloudflare:test 的 env.DB。
vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => (env as { STORAGE?: unknown }).STORAGE,
}));

// getContentProvider 經 getExtRuntime(loader/registry/React cache),在 pool-workers 測試
// 環境載不起來。此處換成直接 new 的真實 provider —— 路由的語意(auth / gating /
// published-only / 白名單 / 分頁)完全不變,且對真實 contents 表讀取。
vi.mock("@/ext/dx/runtime", async (importActual) => {
  const actual = await importActual<typeof import("../src/ext/dx/runtime")>();
  const { CoreContentProvider } = await import(
    "../src/ext/dx/content-provider"
  );
  const { HookBus } = await import("../src/ext/hooks");
  const provider = new CoreContentProvider(new HookBus());
  return { ...actual, getContentProvider: async () => provider };
});

import {
  authenticateApiToken,
  createApiToken,
  listApiTokens,
  revokeApiToken,
} from "../src/lib/api-token";
import { GET } from "../src/app/api/content/[extId]/[type]/[[...rest]]/route";
import { parseManifest } from "../src/ext/dx/manifest";
import { satisfies } from "../src/ext/semver";
import { CORE_API_VERSION } from "../src/ext/version";
import { invalidateSettingsCache } from "../src/lib/settings";

type TestEnv = { DB: D1Database };
const d1 = () => (env as TestEnv).DB;

const ORIGIN = "https://cms.test";

function makeReq(
  path: string,
  init?: { token?: string },
): Request {
  const headers: Record<string, string> = {};
  if (init?.token) headers["Authorization"] = `Bearer ${init.token}`;
  return new Request(`${ORIGIN}${path}`, { method: "GET", headers });
}

function params(extId: string, type: string, rest?: string[]) {
  return { params: Promise.resolve({ extId, type, rest }) };
}

beforeAll(async () => {
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS api_tokens (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, prefix TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'read', last_used_at INTEGER, created_at INTEGER NOT NULL);",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS contents (id TEXT PRIMARY KEY, type TEXT NOT NULL, locale TEXT NOT NULL DEFAULT 'en', translation_group TEXT NOT NULL DEFAULT '', slug TEXT, status TEXT NOT NULL DEFAULT 'draft', publish_at INTEGER, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);",
  );
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS declarative_extensions (id TEXT PRIMARY KEY, manifest TEXT NOT NULL, version TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, source TEXT, stylesheet TEXT, installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, scripts_approval TEXT);",
  );
  // 額外欄位的定義(core.content.extraFields)住在 settings。
  await d1().exec(
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
  );
});

beforeEach(async () => {
  await d1().exec("DELETE FROM api_tokens;");
  await d1().exec("DELETE FROM contents;");
  await d1().exec("DELETE FROM declarative_extensions;");
  await d1().exec("DELETE FROM settings;");
  invalidateSettingsCache(); // 直接清表繞開寫入路徑,一併清 isolate settings 快取。
});

// ---- 測試 fixtures ----

async function insertDx(
  id: string,
  manifest: Record<string, unknown>,
): Promise<void> {
  const now = Date.now();
  await d1()
    .prepare(
      "INSERT INTO declarative_extensions (id, manifest, version, enabled, source, stylesheet, installed_at, updated_at) VALUES (?, ?, '1.0.0', 1, NULL, NULL, ?, ?)",
    )
    .bind(id, JSON.stringify(manifest), now, now)
    .run();
}

async function insertContent(
  type: string,
  slug: string | null,
  status: "draft" | "published",
  data: Record<string, unknown>,
): Promise<void> {
  const now = Date.now();
  await d1()
    .prepare(
      "INSERT INTO contents (id, type, slug, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      `c-${Math.random().toString(36).slice(2)}`,
      type,
      slug,
      status,
      JSON.stringify(data),
      now,
      now,
    )
    .run();
}

const blogManifest = {
  kind: "declarative",
  id: "blog",
  name: "Blog",
  version: "1.0.0",
  coreApi: ">=1.9.0",
  contentTypes: [
    {
      name: "post",
      fields: [
        { key: "title", type: "text" },
        { key: "category", type: "text" },
      ],
    },
  ],
};

async function seedBlog(): Promise<void> {
  await insertDx("blog", blogManifest);
  await insertContent("blog.post", "hello", "published", {
    title: "Hello",
    category: "news",
  });
  await insertContent("blog.post", "hidden", "draft", {
    title: "Hidden",
    category: "news",
  });
}

// ---- §6.1:建 token → raw sk_;DB 只存 hash(≠raw)+ prefix ----

describe("createApiToken (§6.1)", () => {
  it("returns a sk_ raw token; DB stores only hash (≠ raw) + prefix", async () => {
    const { raw, id, prefix } = await createApiToken("test");
    expect(raw.startsWith("sk_")).toBe(true);
    expect(prefix).toBe(raw.slice(0, 11));

    const row = await d1()
      .prepare("SELECT token_hash, prefix, scope FROM api_tokens WHERE id = ?")
      .bind(id)
      .first<{ token_hash: string; prefix: string; scope: string }>();
    expect(row).toBeTruthy();
    expect(row?.token_hash).not.toBe(raw); // 永不落庫 raw
    expect(row?.token_hash.length).toBe(64); // SHA-256 hex
    expect(row?.prefix).toBe(prefix);
    expect(row?.scope).toBe("read");

    // listApiTokens 絕不含 hash / raw。
    const list = await listApiTokens();
    expect(list).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(raw);
    expect(JSON.stringify(list)).not.toContain(row?.token_hash);
  });
});

// ---- §6.2:無 token / 錯 token → 401;正確 → 200 ----

describe("auth (§6.2)", () => {
  it("401 without token, 401 with wrong token, 200 with correct token", async () => {
    await seedBlog();
    const { raw } = await createApiToken("ok");

    const noAuth = await GET(makeReq("/api/content/blog/post"), params("blog", "post"));
    expect(noAuth.status).toBe(401);

    const bad = await GET(
      makeReq("/api/content/blog/post", { token: "sk_wrongwrongwrong" }),
      params("blog", "post"),
    );
    expect(bad.status).toBe(401);

    const ok = await GET(
      makeReq("/api/content/blog/post", { token: raw }),
      params("blog", "post"),
    );
    expect(ok.status).toBe(200);
  });
});

// ---- §6.3:list 只回 published;detail 對 draft slug → 404 ----

describe("published-only (§6.3)", () => {
  it("list returns only published; detail on a draft slug → 404", async () => {
    await seedBlog();
    const { raw } = await createApiToken("ok");

    const res = await GET(
      makeReq("/api/content/blog/post", { token: raw }),
      params("blog", "post"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: Array<{ slug: string; status?: string }>;
      total: number;
    };
    expect(body.total).toBe(1);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].slug).toBe("hello");
    // 恆為 published,回應不含 status。
    expect(body.items[0].status).toBeUndefined();

    const detailPub = await GET(
      makeReq("/api/content/blog/post/hello", { token: raw }),
      params("blog", "post", ["hello"]),
    );
    expect(detailPub.status).toBe(200);

    const detailDraft = await GET(
      makeReq("/api/content/blog/post/hidden", { token: raw }),
      params("blog", "post", ["hidden"]),
    );
    expect(detailDraft.status).toBe(404);
  });

  it("中文 slug:編碼過的與已解碼的段都查得到;壞掉的 % 序列 → 404 而非 500", async () => {
    await seedBlog();
    await insertContent("blog.post", "營業時間異動", "published", {
      title: "營業時間異動",
    });
    const { raw } = await createApiToken("ok");
    const encoded = encodeURIComponent("營業時間異動");

    for (const segment of [encoded, "營業時間異動"]) {
      const res = await GET(
        makeReq(`/api/content/blog/post/${encoded}`, { token: raw }),
        params("blog", "post", [segment]),
      );
      expect(res.status).toBe(200);
      expect(((await res.json()) as { slug: string }).slug).toBe("營業時間異動");
    }

    const malformed = await GET(
      makeReq("/api/content/blog/post/%E7%87", { token: raw }),
      params("blog", "post", ["%E7%87"]),
    );
    expect(malformed.status).toBe(404);
  });
});

// ---- §6.4:perPage clamp 到 100;filter 只吃白名單欄位(未宣告 → 忽略)----

describe("pagination + filter whitelist (§6.4)", () => {
  it("clamps perPage to 100 and ignores non-whitelisted filter fields", async () => {
    await insertDx("blog", blogManifest);
    for (let i = 0; i < 3; i++) {
      await insertContent("blog.post", `p-${i}`, "published", {
        title: `Post ${i}`,
        category: i === 0 ? "news" : "misc",
      });
    }
    const { raw } = await createApiToken("ok");

    // perPage=500 → clamp 100。
    const clamp = await GET(
      makeReq("/api/content/blog/post?perPage=500", { token: raw }),
      params("blog", "post"),
    );
    const clampBody = (await clamp.json()) as { perPage: number; total: number };
    expect(clampBody.perPage).toBe(100);
    expect(clampBody.total).toBe(3);

    // 白名單欄位 category=news → 1 筆。
    const filtered = await GET(
      makeReq("/api/content/blog/post?filter.category=news", { token: raw }),
      params("blog", "post"),
    );
    const filteredBody = (await filtered.json()) as { total: number };
    expect(filteredBody.total).toBe(1);

    // 未宣告欄位 bogus → 忽略(仍回全部 3 筆)。
    const bogus = await GET(
      makeReq("/api/content/blog/post?filter.bogus=zzz", { token: raw }),
      params("blog", "post"),
    );
    const bogusBody = (await bogus.json()) as { total: number };
    expect(bogusBody.total).toBe(3);
  });
});

// ---- 額外欄位(data.extra):只給公開的,不能照它排序 ----

describe("additional fields (data.extra)", () => {
  async function setExtraFields(value: unknown): Promise<void> {
    await d1()
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
      .bind("core.content.extraFields", JSON.stringify(value), Date.now())
      .run();
    invalidateSettingsCache();
  }

  async function insertAt(slug: string, data: Record<string, unknown>, at: number): Promise<void> {
    await d1()
      .prepare(
        "INSERT INTO contents (id, type, slug, status, data, created_at, updated_at) VALUES (?, 'blog.post', ?, 'published', ?, ?, ?)",
      )
      .bind(`c-${slug}`, slug, JSON.stringify(data), at, at)
      .run();
  }

  it("detail and list include public extras only; private and undefined keys never leave", async () => {
    await insertDx("blog", blogManifest);
    await setExtraFields({
      "blog.post": [
        { key: "subtitle", label: "Subtitle", type: "text", public: true },
        { key: "costNote", label: "Cost note", type: "text", public: false },
      ],
    });
    await insertContent("blog.post", "hello", "published", {
      title: "Hello",
      extra: { subtitle: "Hi there", costNote: "PRIVATE-COST", leftover: "PRIVATE-OLD" },
    });
    await insertContent("blog.post", "quiet", "published", {
      title: "Quiet",
      extra: { costNote: "PRIVATE-ONLY" },
    });
    const { raw } = await createApiToken("ok");

    const detail = await GET(
      makeReq("/api/content/blog/post/hello", { token: raw }),
      params("blog", "post", ["hello"]),
    );
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as { data: Record<string, unknown> };
    expect(detailBody.data).toEqual({ title: "Hello", extra: { subtitle: "Hi there" } });

    const list = await GET(
      makeReq("/api/content/blog/post", { token: raw }),
      params("blog", "post"),
    );
    const text = await list.text();
    expect(text).not.toContain("PRIVATE");
    const listBody = JSON.parse(text) as { items: Array<{ slug: string; data: Record<string, unknown> }> };
    const quiet = listBody.items.find((item) => item.slug === "quiet");
    // 一個公開值都沒有 → extra 整個不出現。
    expect(quiet?.data).toEqual({ title: "Quiet" });
  });

  it("drops every extra when the type has no definitions", async () => {
    await insertDx("blog", blogManifest);
    await insertContent("blog.post", "hello", "published", {
      title: "Hello",
      extra: { subtitle: "PRIVATE-NO-DEF" },
    });
    const { raw } = await createApiToken("ok");
    const res = await GET(
      makeReq("/api/content/blog/post/hello", { token: raw }),
      params("blog", "post", ["hello"]),
    );
    expect(await res.text()).not.toContain("PRIVATE");
  });

  it("ignores sort on extra paths (the order would reveal private values)", async () => {
    await insertDx("blog", blogManifest);
    await setExtraFields({
      "blog.post": [{ key: "rank", label: "Rank", type: "number", public: false }],
    });
    // 預設排序是 updatedAt desc → [newer, older];照 rank asc 排會是 [older, newer]。
    await insertAt("older", { title: "Older", category: { weight: 1 }, extra: { rank: 1 } }, 1_000);
    await insertAt("newer", { title: "Newer", category: { weight: 2 }, extra: { rank: 2 } }, 2_000);
    const { raw } = await createApiToken("ok");

    for (const sort of ["extra.rank:asc", "extra:asc"]) {
      const res = await GET(
        makeReq(`/api/content/blog/post?sort=${encodeURIComponent(sort)}`, { token: raw }),
        params("blog", "post"),
      );
      const body = (await res.json()) as { items: Array<{ slug: string }> };
      expect(body.items.map((item) => item.slug)).toEqual(["newer", "older"]);
    }

    // JSON path 裡加引號、跳脫的寫法繞得過「開頭是不是 extra」的比對;一律當寫法不對。
    for (const sort of ['"extra".rank:asc', '"\\u0065xtra".rank:asc', '"\\u0065xtra".rank:desc', '"', "title[", "title.", " title", ":asc"]) {
      const res = await GET(
        makeReq(`/api/content/blog/post?sort=${encodeURIComponent(sort)}`, { token: raw }),
        params("blog", "post"),
      );
      expect([sort, res.status, await res.json()]).toEqual([sort, 400, { error: "invalid_sort" }]);
    }

    // 沒宣告的欄位忽略(同 filter.*);row 欄位與宣告欄位的子路徑可以排。
    const order = async (sort: string) => {
      const res = await GET(
        makeReq(`/api/content/blog/post?sort=${encodeURIComponent(sort)}`, { token: raw }),
        params("blog", "post"),
      );
      return ((await res.json()) as { items: Array<{ slug: string }> }).items.map((item) => item.slug);
    };
    expect(await order("undeclared:asc")).toEqual(["newer", "older"]);
    expect(await order("createdAt:asc")).toEqual(["older", "newer"]);
    expect(await order("updated:asc")).toEqual(["older", "newer"]);
    expect(await order("category.weight:asc")).toEqual(["older", "newer"]);

    // 宣告欄位照舊可以排(title desc:Older 在前,跟預設順序相反)。
    const byTitle = await GET(
      makeReq("/api/content/blog/post?sort=title:desc", { token: raw }),
      params("blog", "post"),
    );
    const byTitleBody = (await byTitle.json()) as { items: Array<{ slug: string }> };
    expect(byTitleBody.items.map((item) => item.slug)).toEqual(["older", "newer"]);
  });
});

// ---- §6.5:customApiRoutes 宣告後,未列入 → 403;未宣告 → 全 published type 可讀 ----

describe("customApiRoutes gating (§6.5)", () => {
  it("403 not_exposed for unlisted type; all types readable when undeclared", async () => {
    const { raw } = await createApiToken("ok");

    // shop 宣告 customApiRoutes,只開放 product。
    await insertDx("shop", {
      kind: "declarative",
      id: "shop",
      name: "Shop",
      version: "1.0.0",
      coreApi: ">=1.9.0",
      contentTypes: [
        { name: "product", fields: [{ key: "title", type: "text" }] },
        { name: "secret", fields: [{ key: "title", type: "text" }] },
      ],
      customApiRoutes: [{ method: "GET", path: "/p", contentType: "product" }],
    });
    await insertContent("shop.product", "widget", "published", { title: "Widget" });
    await insertContent("shop.secret", "hush", "published", { title: "Hush" });

    const exposed = await GET(
      makeReq("/api/content/shop/product", { token: raw }),
      params("shop", "product"),
    );
    expect(exposed.status).toBe(200);

    const notExposed = await GET(
      makeReq("/api/content/shop/secret", { token: raw }),
      params("shop", "secret"),
    );
    expect(notExposed.status).toBe(403);
    expect((await notExposed.json()) as { error: string }).toEqual({
      error: "not_exposed",
    });

    // blog 未宣告 customApiRoutes → 該 published type 可讀。
    await seedBlog();
    const undeclared = await GET(
      makeReq("/api/content/blog/post", { token: raw }),
      params("blog", "post"),
    );
    expect(undeclared.status).toBe(200);
  });

  it("404 for a disabled ext or an undeclared content type", async () => {
    await seedBlog();
    const { raw } = await createApiToken("ok");

    const unknownExt = await GET(
      makeReq("/api/content/nope/post", { token: raw }),
      params("nope", "post"),
    );
    expect(unknownExt.status).toBe(404);

    const unknownType = await GET(
      makeReq("/api/content/blog/nope", { token: raw }),
      params("blog", "nope"),
    );
    expect(unknownType.status).toBe(404);
  });
});

// ---- §6.6:revoke 後該 token → 401 ----

describe("revoke (§6.6)", () => {
  it("revoked token → 401", async () => {
    await seedBlog();
    const { raw, id } = await createApiToken("ok");

    const before = await GET(
      makeReq("/api/content/blog/post", { token: raw }),
      params("blog", "post"),
    );
    expect(before.status).toBe(200);

    await revokeApiToken(id);

    // authenticateApiToken 直接回 null。
    expect(await authenticateApiToken(makeReq("/api/content/blog/post", { token: raw }))).toBeNull();

    const after = await GET(
      makeReq("/api/content/blog/post", { token: raw }),
      params("blog", "post"),
    );
    expect(after.status).toBe(401);
  });
});

// ---- §6.7:CORE_API 1.9.0;customApiRoutes ^1.9.0 可裝;read-only gate ----

describe("core api 1.9.0 + manifest gate (§6.7)", () => {
  it("manifest with GET customApiRoutes + ^1.9.0 parses", () => {
    const r = parseManifest({
      kind: "declarative",
      id: "shop",
      name: "Shop",
      version: "1.0.0",
      coreApi: ">=1.9.0",
      contentTypes: [{ name: "product", fields: [{ key: "title", type: "text" }] }],
      customApiRoutes: [{ method: "GET", path: "/p", contentType: "product" }],
    });
    expect(r.ok).toBe(true);
  });

  it("rejects non-GET customApiRoutes (read-only v1)", () => {
    const r = parseManifest({
      kind: "declarative",
      id: "shop",
      name: "Shop",
      version: "1.0.0",
      coreApi: ">=1.9.0",
      customApiRoutes: [{ method: "POST", path: "/p" }],
    });
    expect(r.ok).toBe(false);
  });

  it("coreApi gate: this core installs ^1.9.0; a 1.8.0 core would not", () => {
    expect(satisfies(CORE_API_VERSION, ">=1.9.0")).toBe(true);
    expect(satisfies("1.8.0", ">=1.9.0")).toBe(false);
  });
});

// ---- 關聯欄位只列已發佈的項目(公開頁 / 公開 API);後台照樣列出草稿 ----
// 判斷與公開 list/detail view 相同:status === "published"。草稿的標題不給訪客看;
// 草稿寫入不讓頁面重算(contentWritten),留著它的標題遲早也會過時。

describe("relations show only published items", () => {
  const relManifest = {
    kind: "declarative",
    id: "rel",
    name: "Rel",
    version: "1.0.0",
    coreApi: ">=1.9.0",
    contentTypes: [
      {
        name: "post",
        slugField: "title",
        fields: [
          { key: "title", type: "text" },
          { key: "main", type: "relation", to: "rel.tag" },
          { key: "tags", type: "relations", to: "rel.tag" },
        ],
      },
      { name: "tag", slugField: "title", fields: [{ key: "title", type: "text" }] },
    ],
    publicRoutes: [{ pattern: "/tags/:slug", view: "detail", contentType: "tag" }],
  };

  async function insertWithId(
    id: string,
    type: string,
    slug: string,
    status: "draft" | "published",
    data: Record<string, unknown>,
  ): Promise<void> {
    const now = Date.now();
    await d1()
      .prepare(
        "INSERT INTO contents (id, type, slug, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(id, type, slug, status, JSON.stringify(data), now, now)
      .run();
  }

  async function seedRel(): Promise<void> {
    await insertDx("rel", relManifest);
    await insertWithId("t-pub", "rel.tag", "open", "published", { title: "Open Tag" });
    await insertWithId("t-draft", "rel.tag", "secret", "draft", { title: "Secret Draft Tag" });
    await insertWithId("p1", "rel.post", "p1", "published", {
      title: "P1",
      main: "t-draft",
      tags: ["t-draft", "t-pub"],
    });
  }

  async function apiDetail(raw: string): Promise<{ data: Record<string, unknown> }> {
    const res = await GET(
      makeReq("/api/content/rel/post/p1", { token: raw }),
      params("rel", "post", ["p1"]),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as { data: Record<string, unknown> };
  }

  it("public resolver drops a draft related item and keeps a published one", async () => {
    await seedRel();
    const { resolveRelations } = await import("../src/ext/dx/relation-resolve");
    const shown = await resolveRelations("rel.tag", ["t-draft", "t-pub", "missing"]);
    expect(shown).toEqual([{ id: "t-pub", title: "Open Tag", href: "/tags/open" }]);
    // 只關聯到草稿 → 空的,與沒有關聯的欄位一樣。
    expect(await resolveRelations("rel.tag", ["t-draft"])).toEqual([]);
  });

  it("draft preview still lists the draft related item, without a link", async () => {
    await seedRel();
    const { resolveRelations } = await import("../src/ext/dx/relation-resolve");
    const shown = await resolveRelations("rel.tag", ["t-draft", "t-pub"], {
      includeDrafts: true,
    });
    expect(shown).toEqual([
      { id: "t-draft", title: "Secret Draft Tag", href: null },
      { id: "t-pub", title: "Open Tag", href: "/tags/open" },
    ]);
  });

  it("public Content API leaves out draft related ids (detail and list)", async () => {
    await seedRel();
    const { raw } = await createApiToken("ok");
    const detail = await apiDetail(raw);
    expect(detail.data.tags).toEqual(["t-pub"]);
    expect("main" in detail.data).toBe(false);

    const res = await GET(
      makeReq("/api/content/rel/post", { token: raw }),
      params("rel", "post"),
    );
    const list = (await res.json()) as { items: Array<{ data: Record<string, unknown> }> };
    expect(list.items).toHaveLength(1);
    expect(list.items[0].data.tags).toEqual(["t-pub"]);
    expect("main" in list.items[0].data).toBe(false);
    expect(JSON.stringify(list)).not.toContain("t-draft");
  });

  it("publishing the related item makes it appear; unpublishing removes it", async () => {
    await seedRel();
    const { raw } = await createApiToken("ok");
    const { resolveRelations } = await import("../src/ext/dx/relation-resolve");
    const { getContentProvider, toTypeDef } = await import("../src/ext/dx/runtime");
    const provider = await getContentProvider();
    await provider.ensureType(toTypeDef("rel", relManifest.contentTypes[1] as never));

    await provider.update("rel.tag", "t-draft", { title: "Secret Draft Tag", status: "published" });
    expect((await apiDetail(raw)).data).toMatchObject({ main: "t-draft", tags: ["t-draft", "t-pub"] });
    expect(await resolveRelations("rel.tag", ["t-draft"])).toEqual([
      { id: "t-draft", title: "Secret Draft Tag", href: "/tags/secret" },
    ]);

    await provider.update("rel.tag", "t-draft", { title: "Secret Draft Tag", status: "draft" });
    expect((await apiDetail(raw)).data.tags).toEqual(["t-pub"]);
    expect(await resolveRelations("rel.tag", ["t-draft"])).toEqual([]);
  });

  it("admin relation options still include the draft", async () => {
    await seedRel();
    const { buildCrudRoutes } = await import("../src/ext/dx/crud");
    const { CoreContentProvider } = await import("../src/ext/dx/content-provider");
    const { HookBus } = await import("../src/ext/hooks");
    const p = new CoreContentProvider(new HookBus());
    const ctx = {
      user: { id: "admin" },
      services: { providers: { get: () => p } },
    } as unknown as import("../src/ext/types").ApiCtx;
    const route = buildCrudRoutes("rel", relManifest.contentTypes[1] as never).find(
      (r) => r.method === "GET" && r.path === "tag/options",
    );
    if (!route) throw new Error("options route missing");

    const byIds = await route.handler(
      new Request("https://cms.test/api/ext/rel/tag/options?ids=t-draft,t-pub"),
      {},
      ctx,
    );
    const picked = (await byIds.json()) as { options: Array<{ id: string }> };
    expect(picked.options.map((o) => o.id)).toEqual(["t-draft", "t-pub"]);

    const search = await route.handler(
      new Request("https://cms.test/api/ext/rel/tag/options"),
      {},
      ctx,
    );
    const all = (await search.json()) as { options: Array<{ id: string }> };
    expect(all.options.map((o) => o.id).sort()).toEqual(["t-draft", "t-pub"]);
  });
});

// ---- 2.0:loader 排除的插件(coreApi 不相容,例如還是 "^1.x")從旁邊的路也讀不到 ----

describe("plugins the loader leaves out stay out of the direct readers", () => {
  const legacy = { ...blogManifest, id: "legacy", name: "Legacy", coreApi: "^1.9.0" };

  async function seedLegacy(): Promise<void> {
    await seedBlog();
    await insertDx("legacy", legacy);
    await insertContent("legacy.post", "old", "published", { title: "Old", category: "news" });
    await insertDx("off", { ...blogManifest, id: "off", name: "Off" });
    await d1().prepare("UPDATE declarative_extensions SET enabled = 0 WHERE id = 'off'").run();
  }

  it("enabledCompatibleManifests lists only enabled plugins whose coreApi includes this core", async () => {
    await seedLegacy();
    const { enabledCompatibleManifests } = await import("../src/ext/dx/enabled-manifests");
    expect((await enabledCompatibleManifests()).map((r) => r.id)).toEqual(["blog"]);
    expect(await enabledCompatibleManifests("legacy")).toEqual([]);
    expect(await enabledCompatibleManifests("off")).toEqual([]);
    expect((await enabledCompatibleManifests("blog")).map((r) => r.id)).toEqual(["blog"]);
  });

  it("the Content API answers 404 for a ^1.x plugin's published content", async () => {
    await seedLegacy();
    const { raw } = await createApiToken("ok");
    const list = await GET(makeReq("/api/content/legacy/post", { token: raw }), params("legacy", "post"));
    expect(list.status).toBe(404);
    const detail = await GET(makeReq("/api/content/legacy/post/old", { token: raw }), params("legacy", "post", ["old"]));
    expect(detail.status).toBe(404);
    expect((await GET(makeReq("/api/content/blog/post", { token: raw }), params("blog", "post"))).status).toBe(200);
  });

  it("the admin type directory leaves the plugin out", async () => {
    await seedLegacy();
    const { listDeclarativeTypes } = await import("../src/ext/dx/type-directory");
    const ids = (await listDeclarativeTypes()).map((t) => t.typeKey);
    expect(ids).toContain("blog.post");
    expect(ids).not.toContain("legacy.post");
  });

  it("a relation into the plugin keeps the title but gets no link (its routes are gone)", async () => {
    await insertDx("legacy", { ...legacy, publicRoutes: [{ pattern: "/old/:slug", view: "detail", contentType: "post" }] });
    await d1()
      .prepare("INSERT INTO contents (id, type, slug, status, data, created_at, updated_at) VALUES ('l1', 'legacy.post', 'old', 'published', ?, 1, 1)")
      .bind(JSON.stringify({ title: "Old" }))
      .run();
    const { resolveRelations } = await import("../src/ext/dx/relation-resolve");
    expect(await resolveRelations("legacy.post", ["l1"])).toEqual([{ id: "l1", title: "old", href: null }]);
  });
});
