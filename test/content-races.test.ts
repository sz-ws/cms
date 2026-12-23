import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";

// 兩個人(或人與排程)同時動同一筆內容:誰的東西都不能不見,也不能說「存好了」卻沒存。
// 資料庫跑的是全部正式的 migration。交錯點用 provider.get / db 讀完之後插進另一個動作來固定。

vi.mock("@/lib/cf", () => ({
  getEnv: () => env,
  getDB: () => (env as { DB: unknown }).DB,
  getStorage: () => undefined,
}));
const revalidated = vi.hoisted(() => ({ calls: 0 }));
vi.mock("next/cache", () => ({ revalidatePath: () => void revalidated.calls++, revalidateTag: () => void revalidated.calls++ }));
const runtime = vi.hoisted(() => ({
  onUpdated: null as null | ((payload: unknown) => Promise<void>),
  whoAsked: null as null | (() => Promise<void>),
}));
vi.mock("@/ext/loader", async () => {
  const { HookBus } = await import("../src/ext/hooks");
  const hooks = new HookBus();
  hooks.register("test", "content:updated", async (payload: unknown) => void (await runtime.onUpdated?.(payload)));
  return { getExtRuntime: async () => ({ hooks, enabled: [], all: [], byId: () => undefined, unavailableById: new Map() }) };
});
vi.mock("@/lib/auth", async (importActual) => ({ ...(await importActual<object>()), getSessionUser: async () => (await runtime.whoAsked?.(), null) }));

import { CoreContentProvider } from "../src/ext/dx/content-provider";
import { HookBus } from "../src/ext/hooks";
import { countTrash } from "../src/lib/content-trash";
import { runDueJobs } from "../src/lib/jobs";
import { searchContent } from "../src/lib/search";

const d1 = () => (env as { DB: D1Database }).DB;
const MIGRATIONS = import.meta.glob("../migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const TYPE = "blog.post";
let provider: CoreContentProvider;
let hooks: HookBus;

beforeAll(async () => {
  for (const file of Object.keys(MIGRATIONS).sort()) {
    const statements = MIGRATIONS[file].replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean);
    for (const sql of statements) await d1().prepare(sql).run();
  }
});

beforeEach(async () => {
  for (const table of ["content_revisions", "contents", "content_trash", "content_fts"]) await d1().prepare(`DELETE FROM ${table}`).run();
  runtime.onUpdated = null;
  runtime.whoAsked = null;
  hooks = new HookBus();
  provider = new CoreContentProvider(hooks);
  await provider.ensureType({
    type: TYPE,
    label: "Post",
    slugField: "title",
    fields: [
      { key: "title", type: "text", required: true },
      { key: "summary", type: "text" },
      { key: "body", type: "text" },
    ],
  });
});

const row = (id: string) =>
  d1().prepare("SELECT status, publish_at AS publishAt, updated_at AS updatedAt, data FROM contents WHERE id = ?").bind(id).first<{
    status: string;
    publishAt: number | null;
    updatedAt: number;
    data: string;
  }>();

/** 下一次 provider.get 讀完之後,先讓 `other` 做完,再把讀到的(已經過時的)交回去。 */
function afterNextRead(other: () => Promise<unknown>): void {
  const read = provider.get.bind(provider);
  provider.get = async (type, id) => {
    const entry = await read(type, id);
    provider.get = read;
    await other();
    return entry;
  };
}

describe("two writes at the same moment", () => {
  it("changes to different fields are both kept", async () => {
    const { id } = await provider.create(TYPE, { title: "Hello", summary: "old", body: "old" });
    afterNextRead(() => provider.update(TYPE, id, { body: "written by Mei" }));
    const saved = await provider.update(TYPE, id, { summary: "written by Wei" });
    expect(saved.data).toMatchObject({ summary: "written by Wei", body: "written by Mei" });
    expect(JSON.parse((await row(id))!.data)).toMatchObject({ summary: "written by Wei", body: "written by Mei" });
  });

  it("publishing from the list does not put back the text from before someone's save", async () => {
    const { id } = await provider.create(TYPE, { title: "Hello", body: "old" });
    afterNextRead(() => provider.update(TYPE, id, { body: "corrected" }));
    await provider.update(TYPE, id, { status: "published" });
    expect(await row(id)).toMatchObject({ status: "published" });
    expect(JSON.parse((await row(id))!.data).body).toBe("corrected");
  });

  it("many at once: nobody's field is lost", async () => {
    const { id } = await provider.create(TYPE, { title: "Hello" });
    await Promise.all(["a", "b", "c", "d"].map((key) => provider.update(TYPE, id, { [key]: key })));
    expect(JSON.parse((await row(id))!.data)).toMatchObject({ a: "a", b: "b", c: "c", d: "d" });
  });

  it("saving an entry that was just deleted fails, and leaves no trace of it in the search index or to plugins", async () => {
    const { id } = await provider.create(TYPE, { title: "Hello", body: "old" });
    const heard: string[] = [];
    hooks.register("test", "content:updated", () => void heard.push("updated"));
    afterNextRead(() => provider.delete(TYPE, id));
    await expect(provider.update(TYPE, id, { status: "published" })).rejects.toThrow(/not found/);
    expect(heard).toEqual([]);
    expect(await countTrash(TYPE)).toBe(1);
    expect(await d1().prepare("SELECT COUNT(*) AS n FROM content_fts WHERE content_id = ?").bind(id).first()).toEqual({ n: 0 });
  });
});

it("deleting an entry that went live a moment ago takes its page out of the cache", async () => {
  const { id } = await provider.create(TYPE, { title: "Hello" });
  // 刪除問「是誰刪的」的時候,排程剛好把它發佈。
  runtime.whoAsked = async () => {
    runtime.whoAsked = null;
    await provider.update(TYPE, id, { status: "published" });
    revalidated.calls = 0;
  };
  await provider.delete(TYPE, id);
  expect(await countTrash(TYPE)).toBe(1);
  expect(revalidated.calls).toBeGreaterThan(0);
});

describe("the scheduled publisher and an editor", () => {
  /** 兩筆都到期;排程發佈第一筆的時候(hook 裡),編輯者動了第二筆。 */
  async function whilePublishing(edit: (id: string) => Promise<unknown>): Promise<string> {
    const past = Date.now() - 60_000;
    const first = await provider.create(TYPE, { title: "First", publishAt: past });
    const second = await provider.create(TYPE, { title: "Second", body: "old", publishAt: past });
    // 撈到期的那一句沒有排序:哪一筆先發佈都一樣,動的是另一筆。
    let edited = "";
    runtime.onUpdated = async (payload) => {
      if (edited) return;
      edited = (payload as { id: string }).id === first.id ? second.id : first.id;
      await edit(edited);
    };
    await runDueJobs(Date.now());
    return edited;
  }

  it("an entry moved to a later date is not published now", async () => {
    const later = Date.now() + 86_400_000;
    const id = await whilePublishing((entry) => provider.update(TYPE, entry, { publishAt: later }));
    expect(await row(id)).toMatchObject({ status: "draft", publishAt: later });
  });

  it("text saved meanwhile is what gets published and what search finds, and the version number moves on", async () => {
    let saved = 0;
    const id = await whilePublishing(async (entry) => {
      saved = (await provider.update(TYPE, entry, { body: "Platypus" })).updatedAt;
    });
    const now = await row(id);
    expect(now).toMatchObject({ status: "published", publishAt: null });
    expect(JSON.parse(now!.data).body).toBe("Platypus");
    expect(now!.updatedAt).toBeGreaterThan(saved);
    expect((await searchContent("Platypus", 5)).map((r) => r.id)).toEqual([id]);
  });
});
