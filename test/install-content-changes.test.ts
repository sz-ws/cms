import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";

// 更新宣告式插件會影響既有內容時,安裝路由先擋下並列出來(src/ext/dx/content-contract.ts)。

vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => (env as { STORAGE?: unknown }).STORAGE,
}));
vi.mock("@/lib/auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/auth")>()),
  requireAuth: async () => ({ id: "u-admin", email: "a@t.co", name: "A", role: "admin" as const }),
}));
vi.mock("@/lib/security", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/security")>()),
  assertSameOrigin: () => {},
}));
vi.mock("@/ext/loader", () => ({
  getExtRuntime: async () => ({
    all: [],
    enabled: [],
    byId: () => undefined,
    hooks: { doAction: async () => {}, applyFilters: async (_n: string, v: unknown) => v },
  }),
  invalidateExtRuntimeMemo: () => {},
}));

import { POST } from "../src/app/api/registry/install/route";
import { parseManifest } from "../src/ext/dx/manifest";
import { contentContractChanges } from "../src/ext/dx/content-contract";

const d1 = () => (env as { DB: D1Database }).DB;

type Field = Record<string, unknown>;
const manifest = (version: string, contentTypes: unknown[] | undefined, extra: Field = {}) => ({
  kind: "declarative",
  id: "recipes",
  name: "Recipes",
  version,
  coreApi: ">=1.0.0",
  ...(contentTypes ? { contentTypes } : {}),
  ...extra,
});
const recipe = (fields: Field[], extra: Field = {}) => ({ name: "recipe", label: { en: "Recipe", "zh-Hant": "食譜" }, fields, ...extra });
const title: Field = { key: "title", type: "text", label: "Title" };

const install = async (body: Field) => {
  const res = await POST(
    new Request("https://cms.test/api/registry/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "recipes", ...body }),
    }),
  );
  return { status: res.status, body: (await res.json()) as Field };
};

let seq = 0;
async function entry(data: unknown, type = "recipes.recipe") {
  const id = `e${seq++}`;
  await d1()
    .prepare("INSERT INTO contents (id, type, locale, translation_group, status, data, created_at, updated_at) VALUES (?, ?, 'en', ?, 'draft', ?, 1, 1)")
    .bind(id, type, id, typeof data === "string" ? data : JSON.stringify(data))
    .run();
}

const parsed = (m: unknown) => {
  const result = parseManifest(m);
  if (!result.manifest) throw new Error(result.error);
  return result.manifest;
};
/** 舊欄位 → 新欄位,回傳 [kind, path, entries]。 */
async function diff(before: Field[], after: Field[], extra: Field = {}, nextExtra: Field = extra) {
  const changes = await contentContractChanges(
    parsed(manifest("1.0.0", [recipe(before, extra)])),
    parsed(manifest("1.1.0", [recipe(after, nextExtra)])),
  );
  return changes.map((c) => [c.kind, c.path, c.entries]);
}

const installedVersion = async () =>
  (await d1().prepare("SELECT version FROM declarative_extensions WHERE id = 'recipes'").first<{ version: string }>())?.version;

beforeAll(async () => {
  await d1().batch(
    [
      "CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS extensions (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, installed_at INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS declarative_extensions (id TEXT PRIMARY KEY, manifest TEXT NOT NULL, version TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, source TEXT, stylesheet TEXT, installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, scripts_approval TEXT);",
      "CREATE TABLE IF NOT EXISTS ext_migrations (id TEXT PRIMARY KEY, ext_id TEXT NOT NULL, applied_at INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS declarative_previous (id TEXT PRIMARY KEY NOT NULL, manifest TEXT NOT NULL, version TEXT NOT NULL, source TEXT, stylesheet TEXT, scripts_approval TEXT, replaced_at INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS contents (id TEXT PRIMARY KEY, type TEXT NOT NULL, locale TEXT NOT NULL DEFAULT 'en', translation_group TEXT NOT NULL DEFAULT '', slug TEXT, status TEXT NOT NULL DEFAULT 'draft', publish_at INTEGER, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);",
    ].map((sql) => d1().prepare(sql)),
  );
});

beforeEach(async () => {
  await d1().batch(
    ["declarative_extensions", "settings", "login_attempts", "ext_migrations", "declarative_previous", "contents"].map((t) =>
      d1().prepare(`DELETE FROM ${t}`),
    ),
  );
});

describe("install: an update that would harm content waits for a confirmation", () => {
  const v1 = manifest("1.0.0", [recipe([title, { key: "servings", type: "number", label: "Servings" }])]);
  const v2 = manifest("2.0.0", [recipe([title])]);

  it("lists what is affected, installs nothing, and goes ahead with the hash of that list", async () => {
    expect((await install({ manifest: v1 })).status).toBe(200);
    await entry({ title: "Soup", servings: 4 });
    await entry({ title: "Bread" });

    const refused = await install({ manifest: v2 });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      error: "content_changes_review_required",
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      fromVersion: "1.0.0",
      toVersion: "2.0.0",
      changes: [
        { kind: "field_removed", type: "recipe", typeLabel: { en: "Recipe", "zh-Hant": "食譜" }, path: "servings", labels: ["Servings"], entries: 1 },
      ],
    });
    expect(await installedVersion()).toBe("1.0.0");

    expect((await install({ manifest: v2, approveContentChanges: refused.body.hash })).status).toBe(200);
    expect(await installedVersion()).toBe("2.0.0");
  });

  it("asks again when the list is no longer the one that was confirmed", async () => {
    await install({ manifest: v1 });
    await entry({ title: "Soup", servings: 4 });
    const { hash } = (await install({ manifest: v2 })).body;
    await entry({ title: "Stew", servings: 2 });

    const again = await install({ manifest: v2, approveContentChanges: hash });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: "content_changes_changed", changes: [{ entries: 2 }] });
    expect(again.body.hash).not.toBe(hash);
    expect(await installedVersion()).toBe("1.0.0");
  });

  it("covers going back to the previous version", async () => {
    await install({ manifest: v2 });
    await install({ manifest: v1 });
    await entry({ title: "Soup", servings: 4 });
    const refused = await install({ rollback: true });
    expect(refused.body).toMatchObject({ error: "content_changes_review_required", changes: [{ path: "servings", entries: 1 }] });
    expect((await install({ rollback: true, approveContentChanges: refused.body.hash })).status).toBe(200);
    expect(await installedVersion()).toBe("2.0.0");
  });

  it("does not interrupt a first install, even over content an earlier install left behind", async () => {
    await entry({ title: "Soup", servings: 4 });
    expect((await install({ manifest: v2 })).status).toBe(200);
  });

  it("does not interrupt additions, or removing what no entry uses", async () => {
    await install({ manifest: v1 });
    await entry({ title: "Bread", servings: null });
    const more = manifest("1.1.0", [
      recipe([{ ...title, required: true }, { key: "note", type: "richtext" }, { key: "steps", type: "repeater", fields: [{ key: "text", type: "text", required: true }] }]),
      { name: "chef", fields: [{ key: "name", type: "text", required: true }] },
    ]);
    expect(await install({ manifest: more })).toMatchObject({ status: 200 });
  });
});

describe("content contract: what counts as affected", () => {
  it("a removed (or renamed) content type: every entry of that type", async () => {
    await entry({ title: "a" });
    await entry("not json");
    await entry({ title: "x" }, "recipes.recipes");
    const changes = await contentContractChanges(
      parsed(manifest("1.0.0", [recipe([title])])),
      parsed(manifest("2.0.0", [{ ...recipe([title]), name: "dish" }])),
    );
    expect(changes).toEqual([
      { kind: "type_removed", type: "recipe", typeLabel: { en: "Recipe", "zh-Hant": "食譜" }, entries: 2 },
    ]);
  });

  it("removed fields inside a group, a repeater and a block", async () => {
    const leaf = [{ key: "name", type: "text" }, { key: "unit", type: "text" }];
    const kept = [{ key: "name", type: "text" }];
    const fields = (sub: Field[]) => [
      { key: "g", type: "group", fields: sub },
      { key: "r", type: "repeater", fields: sub },
      { key: "b", type: "blocks", blocks: [{ name: "hero-a", fields: sub }, { name: "other", fields: leaf }] },
    ];
    await entry({ g: { name: "x", unit: "kg" }, r: [{ name: "x" }, { name: "y", unit: "g" }], b: [{ block: "hero-a", unit: "g" }] });
    await entry({ g: { name: "x", unit: " " }, r: [{ unit: "" }], b: [{ block: "other", unit: "g" }] });
    await entry({ g: "odd", r: "odd", b: ["odd", 3, null] });
    await entry("not json");
    expect(await diff(fields(leaf), fields(kept))).toEqual([
      ["field_removed", "g.unit", 1],
      ["field_removed", "r.unit", 1],
      ["field_removed", "b.hero-a.unit", 1],
    ]);
  });

  it("a removed block", async () => {
    const blocks = (...names: string[]) => [{ key: "b", type: "blocks", blocks: names.map((name) => ({ name, fields: [{ key: "t", type: "text" }] })) }];
    await entry({ b: [{ block: "quote" }, { block: "quote" }] });
    await entry({ b: [{ block: "hero" }] });
    expect(await diff(blocks("hero", "quote"), blocks("hero"))).toEqual([["block_removed", "b.quote", 1]]);
  });

  it("a changed field type: entries with a value; text that stays text is fine", async () => {
    await entry({ a: "12", when: 1700000000000, link: "e1" });
    await entry({ a: "", when: null });
    const link = (to: string) => ({ key: "link", type: "relation", to });
    expect(await diff([{ key: "a", type: "text" }], [{ key: "a", type: "number" }])).toEqual([["field_type_changed", "a", 1]]);
    expect(await diff([{ key: "when", type: "date" }], [{ key: "when", type: "number" }])).toEqual([["field_type_changed", "when", 1]]);
    expect(await diff([link("recipes.chef")], [link("shop.item")])).toEqual([["field_type_changed", "link", 1]]);
    expect(await diff([{ key: "a", type: "text" }], [{ key: "a", type: "richtext" }])).toEqual([]);
    expect(await diff([{ key: "a", type: "text" }], [{ key: "a", type: "select", options: ["12"] }])).toEqual([]);
    expect(await diff([{ key: "a", type: "text" }], [{ key: "a", type: "select", options: ["13"] }])).toEqual([["field_type_changed", "a", 1]]);
  });

  it("removed options and lowered limits: only entries over the new line", async () => {
    const level = (...options: string[]) => [{ key: "level", type: "select", options }];
    await entry({ level: "hard", rows: [{ t: "1" }, { t: "2" }, { t: "3" }] });
    await entry({ level: "easy", rows: [{ t: "1" }] });
    expect(await diff(level("easy", "mid", "hard"), level("easy", "new"))).toEqual([["options_removed", "level", 1]]);
    expect(await diff(level("easy", "mid", "hard"), level("hard", "easy"))).toEqual([]);
    const rows = (max?: number) => [{ key: "rows", type: "repeater", fields: [{ key: "t", type: "text" }], ...(max ? { max } : {}) }];
    expect(await diff(rows(), rows(2))).toEqual([["limit_lowered", "rows", 1]]);
    expect(await diff(rows(2), rows(5))).toEqual([]);
  });

  it("newly required: entries without a value, also in rows, and for a field that is new", async () => {
    const rows = (required: boolean) => [title, { key: "rows", type: "repeater", fields: [{ key: "t", type: "text", required }] }];
    await entry({ title: "a", rows: [{ t: "1" }, { t: "\n" }] });
    await entry({ title: "b", rows: [{ t: "1" }] });
    await entry({ title: "　" });
    expect(await diff(rows(false), rows(true))).toEqual([["field_required", "rows.t", 1]]);
    expect(await diff([title], [{ ...title, required: true }])).toEqual([["field_required", "title", 1]]);
    expect(await diff([title], [title, { key: "source", type: "text", required: true }])).toEqual([["field_required", "source", 3]]);
  });

  it("an inbox is never saved again, so stricter rules do not count; removed fields still do", async () => {
    const inbox = { kind: "submission" };
    await entry({ title: "hello", topic: "old" });
    const before = [title, { key: "topic", type: "select", options: ["old", "new"] }];
    expect(await diff(before, [title, { key: "topic", type: "select", options: ["new"] }, { key: "phone", type: "text", required: true }], inbox)).toEqual([]);
    expect(await diff(before, [title], inbox)).toEqual([["field_removed", "topic", 1]]);
  });

  it("many changes in one update fit in D1's limits", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ key: `f${i}`, type: "text" }));
    await entry(Object.fromEntries(many.map((f) => [f.key, "x"])));
    expect(await diff([title, ...many], [title])).toHaveLength(40);
  });
});
