import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";

// 從匯出檔還原(src/lib/content-import.ts、content-import-file.ts、/api/export/restore)。資料庫是全部正式
// migration 的真 D1;檔案由真的 /api/export 引擎產生、經過真的 route 寫回來。

vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => undefined,
}));
const revalidated = vi.hoisted(() => ({ count: 0 }));
vi.mock("next/cache", () => ({ revalidatePath: () => void revalidated.count++ }));
const session = vi.hoisted(() => ({ role: "admin" as "admin" | "editor" | "guest" | null }));
vi.mock("@/lib/auth", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/auth")>();
  const user = () => (session.role ? ({ id: "u1", email: "a@test", name: "Mei", role: session.role, avatarKey: null } as never) : null);
  return {
    ...actual,
    getSessionUser: async () => user(),
    requireAuth: async (min: "admin" | "editor" | "guest" = "editor") => actual.assertMinRole(user(), min),
  };
});

import { POST } from "../src/app/api/export/restore/route";
import { CoreContentProvider } from "../src/ext/dx/content-provider";
import { HookBus } from "../src/ext/hooks";
import { parseManifest } from "../src/ext/dx/manifest";
import { toTypeDef } from "../src/ext/dx/runtime";
import { exportRecords, ndjsonStream, type MetaRecord } from "../src/lib/content-export";
import { EXPORT_FORMAT, RESTORE_BATCH_ENTRIES, type RestoreResult } from "../src/lib/content-format";
import { inspectExport, restoreBatches, runRestore } from "../src/lib/content-import-file";
import { runDueJobs } from "../src/lib/jobs";
import { listRevisions } from "../src/lib/revisions";
import { searchContent } from "../src/lib/search";
import { invalidateSettingsCache } from "../src/lib/settings";

const d1 = () => (env as { DB: D1Database }).DB;
const MIGRATIONS = import.meta.glob("../migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const ORIGIN = "https://cms.test";

const MANIFEST = {
  kind: "declarative",
  id: "blog",
  name: "Blog",
  version: "1.0.0",
  coreApi: ">=1.9.0",
  contentTypes: [
    {
      name: "post",
      label: "Post",
      slugField: "title",
      fields: [
        { key: "title", type: "text", required: true },
        { key: "body", type: "richtext" },
        { key: "cover", type: "media" },
        { key: "rating", type: "number" },
        { key: "featured", type: "boolean" },
        { key: "day", type: "date" },
        { key: "tone", type: "select", options: ["calm", "loud"] },
        { key: "tags", type: "relations", to: "blog.post" },
        { key: "steps", type: "repeater", fields: [{ key: "label", type: "text" }] },
      ],
    },
    { name: "message", label: "Message", public: true, fields: [{ key: "text", type: "text" }] },
  ],
  publicRoutes: [
    { pattern: "/blog", view: "list", contentType: "post" },
    { pattern: "/contact", view: "form", contentType: "message" },
  ],
};

const META: MetaRecord = {
  kind: "meta",
  format: EXPORT_FORMAT,
  exportedAt: 1,
  includes: ["setting", "media", "entry"],
  excludes: [],
  types: [],
  filter: { type: null, after: null },
  limits: { maxEntries: 0, maxMediaObjects: 0 },
};

let provider: CoreContentProvider;

const exportFile = (opts: { pageBudget?: number; after?: string } = {}) =>
  new Response(
    ndjsonStream(
      exportRecords({ d1: d1(), r2: undefined, meta: META, settings: [{ kind: "setting", key: "core.siteTitle", value: "Old name" }], type: null, after: opts.after ?? null, mediaCursor: null, pageBudget: opts.pageBudget }),
    ),
  ).blob();

const rows = async () => (await d1().prepare("SELECT * FROM contents ORDER BY id").all<Record<string, unknown>>()).results;

/** 改檔案裡的某幾行。 */
const edited = async (file: Blob, change: (record: Record<string, unknown>) => unknown) =>
  new Blob([
    (await file.text())
      .trimEnd()
      .split("\n")
      .map((l) => JSON.stringify(change(JSON.parse(l) as Record<string, unknown>)))
      .join("\n") + "\n",
  ]);

function request(body: string, origin: string | null = ORIGIN): Request {
  return new Request(`${ORIGIN}/api/export/restore`, { method: "POST", headers: origin ? { Origin: origin } : {}, body });
}

async function send(body: string): Promise<RestoreResult[]> {
  const res = await POST(request(body));
  if (res.status !== 200) throw new Error(`${res.status} ${await res.text()}`);
  return ((await res.json()) as { results: RestoreResult[] }).results;
}

const check = (file: Blob) => runRestore(file, { write: false, overwrite: false }, send);
const restore = (file: Blob, overwrite = false) => runRestore(file, { write: true, overwrite }, send);

const wipe = async () => {
  for (const table of ["content_translations", "content_submissions", "content_revisions", "contents", "content_trash_revisions", "content_trash", "content_fts", "search_index_rows", "settings", "declarative_extensions", "heartbeats"]) {
    await d1().prepare(`DELETE FROM ${table}`).run();
  }
  invalidateSettingsCache();
};
const install = (enabled = 1) =>
  d1()
    .prepare("INSERT OR REPLACE INTO declarative_extensions (id, manifest, version, enabled, installed_at, updated_at) VALUES ('blog', ?, '1.0.0', ?, 0, 0)")
    .bind(JSON.stringify(MANIFEST), enabled)
    .run();

beforeAll(async () => {
  for (const file of Object.keys(MIGRATIONS).sort()) {
    const statements = MIGRATIONS[file].replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean);
    for (const sql of statements) await d1().prepare(sql).run();
  }
  await d1().prepare("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u1', 'a@test', 'Mei', '', 'admin', 0)").run();
});

beforeEach(async () => {
  await wipe();
  await install();
  session.role = "admin";
  revalidated.count = 0;
  const parsed = parseManifest(MANIFEST);
  if (!parsed.ok || !parsed.manifest) throw new Error(parsed.error);
  provider = new CoreContentProvider(new HookBus());
  for (const ct of parsed.manifest.contentTypes ?? []) await provider.ensureType(toTypeDef("blog", ct));
});

/** 兩種語言的一篇、一篇排程草稿、一封訊息。 */
async function seed() {
  const en = await provider.create("blog.post", {
    title: "Hello",
    body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "line one \\n 二\u2028" }] }] },
    cover: "core/2026/07/abc.png",
    rating: 4.5,
    featured: false,
    day: 1_700_000_000_000,
    tone: "calm",
    steps: [{ label: "a" }, { label: "b" }],
    note: "a key no field declares",
    status: "published",
  });
  const zh = await provider.create("blog.post", {
    title: "你好", slug: "hello", locale: "zh-Hant", translationGroup: en.translationGroup, tags: [en.id], status: "published",
  });
  const later = await provider.create("blog.post", { title: "Later", publishAt: Date.now() + 86_400_000 });
  const message = await provider.create("blog.message", { text: "Private question" });
  return { en, zh, later, message };
}

describe("round trip through the real export and the real route", () => {
  it("brings every column back into an empty database, and a second run changes nothing", async () => {
    const { en, zh } = await seed();
    const before = await rows();
    const file = await exportFile();
    await wipe();
    await install();

    expect(await check(file)).toMatchObject({ seen: 4, new: 4, same: 0, differs: 0, skipped: 0, created: 0, due: 0 });
    expect(await rows()).toEqual([]);

    expect(await restore(file)).toMatchObject({ created: 4, replaced: 0, skipped: 0 });
    expect(await rows()).toEqual(before);
    expect(revalidated.count).toBeGreaterThan(0);

    const revisions = await d1().prepare("SELECT count(*) AS n FROM content_revisions").first<{ n: number }>();
    for (const run of [await check(file), await restore(file), await restore(file, true)]) {
      expect(run).toMatchObject({ new: 0, same: 4, differs: 0, skipped: 0, created: 0, replaced: 0 });
    }
    expect(await rows()).toEqual(before);
    expect(await d1().prepare("SELECT count(*) AS n FROM content_revisions").first()).toEqual(revisions);

    // 還原回來的內容跟自己建立的一樣能用:搜尋、版本紀錄、列表總數、設定沒被套用。
    expect((await searchContent("Hello", 10)).map((r) => r.id)).toContain(en.id);
    expect(await listRevisions(zh.id)).toMatchObject([{ reason: "create", slug: "hello", status: "published", actorName: "Mei" }]);
    expect((await provider.query("blog.post", {})).total).toBe(3);
    expect(await d1().prepare("SELECT count(*) AS n FROM settings WHERE key = 'core.siteTitle'").first()).toEqual({ n: 0 });
  });

  it("works in batches on a site larger than one request, and across the parts of a cut-up export", async () => {
    const insert = d1().prepare("INSERT INTO contents (id, type, locale, translation_group, slug, status, publish_at, data, created_at, updated_at) VALUES (?1,'blog.post','en',?1,?1,'published',NULL,?2,5,6)");
    const n = 600;
    for (let i = 0; i < n; i += 100) {
      await d1().batch(Array.from({ length: 100 }, (_, k) => insert.bind(`e${String(i + k).padStart(5, "0")}`, JSON.stringify({ title: `Post ${i + k}` }))));
    }
    const before = await rows();
    const first = await exportFile({ pageBudget: 1 });
    const info = await inspectExport(first);
    expect(info).toMatchObject({ ok: true, entries: 250, next: { after: "e00249" } });
    const rest = await exportFile({ after: "e00249" });
    expect(await inspectExport(rest)).toMatchObject({ ok: true, entries: 350, next: null });
    await wipe();
    await install();

    const sizes: number[] = [];
    for await (const batch of restoreBatches(first, { write: false, overwrite: false })) sizes.push(batch.lines.length);
    expect(Math.max(...sizes)).toBe(RESTORE_BATCH_ENTRIES);
    expect(await restore(first)).toMatchObject({ created: 250 });
    expect(await restore(rest)).toMatchObject({ created: 350 });
    expect(await rows()).toEqual(before);
  });

  it("carries on after stopping halfway", async () => {
    await seed();
    const file = await exportFile();
    const before = await rows();
    await d1().prepare("DELETE FROM contents WHERE type = 'blog.message'").run();
    expect(await restore(file)).toMatchObject({ created: 1, same: 3 });
    expect((await rows()).map((r) => r.id)).toEqual(before.map((r) => r.id));
  });
});

describe("what is already on the site", () => {
  it("is never replaced unless asked, and then the replaced version stays in the history", async () => {
    const { en } = await seed();
    const file = await exportFile();
    const original = (await rows()).find((r) => r.id === en.id)!;
    await provider.update("blog.post", en.id, { title: "Changed since", rating: 1 });
    // 沒有經過版本紀錄的修改(直接改資料庫)也要留得住。
    await d1().prepare("UPDATE contents SET data = json_set(data, '$.title', 'Changed by hand') WHERE id = ?").bind(en.id).run();
    const changed = await rows();

    expect(await check(file)).toMatchObject({ same: 3, differs: 1, kept: 1 });
    expect(await restore(file)).toMatchObject({ differs: 1, created: 0, replaced: 0, kept: 1 });
    expect(await rows()).toEqual(changed);

    expect(await restore(file, true)).toMatchObject({ replaced: 1, kept: 0 });
    const after = (await rows()).find((r) => r.id === en.id)!;
    expect({ ...after, updated_at: 0 }).toEqual({ ...original, updated_at: 0 });
    expect(await check(file)).toMatchObject({ same: 4, differs: 0 });

    const history = await d1().prepare("SELECT reason, data FROM content_revisions WHERE content_id = ? ORDER BY created_at DESC").bind(en.id).all<{ reason: string; data: string }>();
    expect(history.results[0]).toEqual({ reason: "restore", data: original.data });
    expect(JSON.parse(history.results[1]!.data)).toMatchObject({ title: "Changed by hand" });
    // 搜尋找得到新的字,找不到被換掉的。
    expect((await searchContent("Hello", 10)).map((r) => r.id)).toContain(en.id);
    expect(await searchContent("hand", 10)).toEqual([]);
  });

  it("finishes in one run when an address only becomes free during it", async () => {
    const a = await provider.create("blog.post", { title: "Alpha" });
    const b = await provider.create("blog.post", { title: "Beta" });
    const file = await exportFile();
    // 之後 Beta 刪了,Alpha 改用 beta 這個網址。
    await provider.delete("blog.post", b.id, { permanent: true });
    await provider.update("blog.post", a.id, { title: "Beta" });
    expect(await restore(file, true)).toMatchObject({ created: 1, replaced: 1, skipped: 0 });
    expect(await restore(file, true)).toMatchObject({ same: 2, created: 0, replaced: 0 });
  });

  it("says why an entry cannot come back: trash, a taken address, a taken language, another type's id", async () => {
    const { en, zh, later, message } = await seed();
    const file = await exportFile();
    await provider.delete("blog.post", later.id); // 進垃圾桶
    await provider.delete("blog.post", en.id, { permanent: true });
    await provider.delete("blog.post", zh.id, { permanent: true });
    await provider.create("blog.post", { title: "Hello" }); // 用掉 en 的網址
    await provider.create("blog.post", { title: "另一篇", locale: "zh-Hant", translationGroup: en.translationGroup });
    await d1().prepare("UPDATE contents SET type = 'blog.other' WHERE id = ?").bind(message.id).run();
    const before = await rows();

    const tally = await restore(file, true);
    expect(tally).toMatchObject({ skipped: 4, created: 0, replaced: 0 });
    const reasons = Object.fromEntries(tally.problems.map((p) => [p.reason, p.name]));
    expect(reasons).toEqual({ in_trash: "later", address_taken: "hello", translation_taken: "hello", id_taken: message.id });
    expect(await rows()).toEqual(before);
  });
});

describe("what the file says is checked again", () => {
  it("refuses entries the site's own rules refuse, and restores the rest", async () => {
    const { en, zh, later, message } = await seed();
    const file = await edited(await exportFile(), (r) => {
      if (r.id === en.id) return { ...r, data: { ...(r.data as object), body: { type: "doc", content: [{ type: "script" }] } } };
      if (r.id === zh.id) return { ...r, slug: "../admin" };
      if (r.id === later.id) return { ...r, extra: { ...(r.extra as object), brand_new_column: 1 } };
      return r;
    });
    await wipe();
    await install();
    const tally = await restore(file);
    expect(tally).toMatchObject({ created: 1, skipped: 3 });
    const why = new Map(tally.problems.map((p) => [p.reason + ":" + p.name, p.detail]));
    expect(why.get("invalid:hello")).toContain('field "body"');
    expect(why.get("invalid:../admin")).toContain("slug");
    expect(why.has("newer_site:later")).toBe(true);
    expect((await rows()).map((r) => r.id)).toEqual([message.id]);
  });

  it("refuses content whose plugin is off", async () => {
    await seed();
    const file = await exportFile();
    await wipe();
    await install(0);
    expect(await check(file)).toMatchObject({ skipped: 4, new: 0 });
    expect((await check(file)).problems[0]).toMatchObject({ reason: "unknown_type", line: 3 });
  });

  it("reads files without locale and translation group", async () => {
    const { later } = await seed();
    const file = await edited(await exportFile(), (r) => ({ ...r, extra: undefined }));
    expect(await check(file)).toMatchObject({ same: 4 });
    await provider.delete("blog.post", later.id, { permanent: true });
    expect(await restore(file)).toMatchObject({ created: 1 });
    expect((await rows()).find((r) => r.id === later.id)).toMatchObject({ locale: "en", translation_group: later.id });
  });

  it("warns about drafts that will publish at once, and never publishes a message", async () => {
    const { later, message } = await seed();
    const past = Date.now() - 1000;
    const file = await edited(await exportFile(), (r) => (r.id === later.id || r.id === message.id ? { ...r, publishAt: past } : r));
    await wipe();
    await install();
    expect(await check(file)).toMatchObject({ new: 4, due: 1 });
    await restore(file);
    expect(await d1().prepare("SELECT state FROM content_submissions WHERE content_id = ?").bind(message.id).first()).toEqual({ state: "unread" });
    await runDueJobs(Date.now()).catch(() => {});
    expect((await rows()).find((r) => r.id === message.id)?.status).toBe("draft");
  });
});

describe("POST /api/export/restore: who and what", () => {
  const body = (over: Record<string, unknown> = {}) => JSON.stringify({ format: EXPORT_FORMAT, write: true, entries: [{}], ...over });

  it("takes only a same-origin request from a full admin", async () => {
    expect((await POST(request(body(), null))).status).toBe(403);
    expect((await POST(request(body(), "https://evil.test"))).status).toBe(403);
    session.role = null;
    expect((await POST(request(body()))).status).toBe(401);
    session.role = "editor";
    expect((await POST(request(body()))).status).toBe(403);
  });

  it("refuses another format, too many entries and a body that is too large", async () => {
    const other = await POST(request(body({ format: "szws-cms-export/2" })));
    expect([other.status, await other.json()]).toEqual([400, { error: "unsupported_format", supported: EXPORT_FORMAT }]);
    expect((await POST(request(body({ entries: Array(RESTORE_BATCH_ENTRIES + 1).fill({}) })))).status).toBe(400);
    expect((await POST(request("nope"))).status).toBe(400);
    expect((await POST(request(body({ entries: ["x".repeat(3_100_000)] })))).status).toBe(413);
  });

  it("only looks unless told to write", async () => {
    await seed();
    const file = await exportFile();
    await d1().prepare("DELETE FROM contents").run();
    for await (const batch of restoreBatches(file, { write: true, overwrite: true })) {
      const { format, entries } = JSON.parse(batch.body) as Record<string, unknown>;
      expect((await send(JSON.stringify({ format, entries }))).every((r) => r.outcome === "new" && !r.written)).toBe(true);
    }
    expect(await rows()).toEqual([]);
  });
});
