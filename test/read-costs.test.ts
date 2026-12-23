// 訪客、爬蟲、API / AI 連線與每個請求都會走到的路徑,D1 讀幾列。D1 照「讀過的列」計費,所以這裡在一個
// 大小像真的站上(5,000 筆內容、123 個設定、3,000 個登入狀態)量 workerd 的 meta.rows_read:
// 哪一條又開始讀整個類型或整張表,這個檔就紅。省下來的讀取不能換來舊資料,所以同時釘住「寫完就看得到」。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, meterD1, type D1Meter } from "./helpers/d1-meter";
import { seedSite } from "./helpers/realistic-site";

const h = vi.hoisted(() => ({ meter: null as unknown }));
vi.mock("@/lib/cf", () => ({
  getEnv: () => ({ DB: (h.meter as D1Meter).db }),
  getDB: () => (h.meter as D1Meter).db,
  getStorage: () => undefined,
}));
vi.mock("@/ext/loader", async () => {
  const { HookBus } = await import("../src/ext/hooks");
  const rt = { enabled: [], all: [], hooks: new HookBus(), byId: () => undefined, isCompatible: () => true, slots: { value: (_: unknown, fallback: unknown) => fallback } };
  return { getExtRuntime: async () => rt, invalidateExtRuntimeMemo: () => {} };
});
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("next/navigation", () => ({ notFound: () => {}, redirect: () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "cms.test" }), cookies: async () => ({ get: () => undefined }), draftMode: async () => ({ isEnabled: false }) }));
vi.setConfig({ testTimeout: 60_000 }); // 每個「新的 isolate」都要重新載入 module

const meter = meterD1();
h.meter = meter;
const POST = "blog.post";
const DAY = 86_400_000;

/** 一個新的 isolate:每個 module 都是全新的一份,記憶體裡什麼都沒有。 */
async function isolate() {
  vi.resetModules();
  const [{ CoreContentProvider }, { HookBus }, stamps, seo, totals] = await Promise.all([
    import("../src/ext/dx/content-provider"),
    import("../src/ext/hooks"),
    import("../src/lib/request-stamps"),
    import("../src/ext/dx/seo-cache"),
    import("../src/ext/dx/content-totals"),
  ]);
  const provider = new CoreContentProvider(new HookBus());
  await provider.ensureType({ type: POST, slugField: "title", fields: [{ key: "title", type: "text" }] });
  return { provider, stamps, seo, totals };
}
type Isolate = Awaited<ReturnType<typeof isolate>>;
const list = (i: Isolate) => i.provider.query(POST, { filter: { status: "published" }, sort: { field: "createdAt", dir: "desc" }, perPage: 20 });
const total = async (i: Isolate) => (await list(i)).total;
const counted = () => meter.real.prepare("SELECT count(*) AS n FROM contents WHERE type = ? AND status = 'published'").bind(POST).first<number>("n");
const cost = async (work: () => Promise<unknown>) => {
  meter.reset();
  await work();
  return meter.rowsRead();
};

beforeAll(async () => {
  await applyMigrations(meter.real);
  await seedSite(meter.real);
}, 120_000);
beforeEach(() => meter.reset());
afterEach(() => vi.useRealTimers());

describe("lists and entries", () => {
  it("entries by id are found by their id, not by reading the whole type", async () => {
    const { provider } = await isolate();
    // 一頁 API 帶的關聯大約這麼多;只有兩三個時,SQLite 自己就會用 id 找。
    const ids = Array.from({ length: 60 }, (_, i) => `blog-${i * 7 + 20}`);
    expect(await cost(async () => expect(await provider.getMany(POST, [...ids, "catalog-1"])).toHaveLength(60))).toBeLessThan(130);
  });

  it("a list page reads its own rows; the total is counted once", async () => {
    const i = await isolate();
    const first = await cost(() => list(i));
    expect(first).toBeLessThan(2100); // 這個 isolate 第一次數:整個類型一趟,不是三趟
    expect(await cost(async () => expect(await total(i)).toBe(await counted()))).toBeLessThan(80);
  });

  it("every way content changes shows in the next list of another isolate", async () => {
    const [writer, reader] = [await isolate(), await isolate()];
    const same = async (label: string) => expect(await total(reader), label).toBe(await counted());
    await same("start");
    const made = await writer.provider.create(POST, { title: "Counted", status: "published" });
    await same("create");
    await writer.provider.update(POST, made.id, { status: "draft" });
    await same("unpublish");
    // 刪掉的是最舊的那幾筆:MAX(updated_at) 不會動。
    vi.useFakeTimers({ now: Date.now() + 10_000, toFake: ["Date"] });
    await same("settled");
    expect(await cost(() => list(reader))).toBeLessThan(80);
    await writer.provider.delete(POST, "blog-3");
    await same("move to trash");
    await writer.provider.delete(POST, "blog-4", { permanent: true });
    await same("delete for good");
    // 排程發佈寫的 updated_at 是那一輪開始的時間,可能比別人剛存的舊。
    await meter.real.prepare("UPDATE contents SET status = 'draft', publish_at = 5, updated_at = 5 WHERE id = 'blog-6'").run();
    await writer.totals.totalsChanged(POST);
    await same("before the scheduled publish");
    const { runDueJobs } = await import("../src/lib/jobs");
    await runDueJobs(10);
    expect(await meter.real.prepare("SELECT status FROM contents WHERE id = 'blog-6'").first("status")).toBe("published");
    await same("scheduled publish");
    // 不經過 core 直接用 SQL 刪:五分鐘內。
    await meter.real.prepare("DELETE FROM contents WHERE id = 'blog-9'").run();
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await same("deleted by hand");
  });

  it("an entry dated in the future never freezes the total", async () => {
    const i = await isolate();
    await meter.real.prepare("UPDATE contents SET updated_at = ? WHERE id = 'blog-11'").bind(Date.now() + 365 * DAY).run();
    await list(i);
    await meter.real.prepare("DELETE FROM contents WHERE id = 'blog-13'").run();
    expect(await total(i)).toBe(await counted());
    await meter.real.prepare("UPDATE contents SET updated_at = 1 WHERE id = 'blog-11'").run();
  });

  it("the retention job finds expired entries without reading the type", async () => {
    const plan = await meter.real
      .prepare("EXPLAIN QUERY PLAN SELECT id FROM contents WHERE type = ? AND created_at < ? LIMIT 50")
      .bind("contact.submission", 1)
      .all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join()).toContain("contents_type_created (type=? AND created_at<?)");
  });
});

describe("robots, sitemap and feed on a cold isolate", () => {
  const contentRows = () => meter.rowsRead(/"contents"/);

  it("robots.txt reads no content", async () => {
    await isolate();
    const { default: robots } = await import("../src/app/robots");
    await robots();
    expect(contentRows()).toBe(0);
  });

  it("the feed reads the newest entries, not every entry", async () => {
    const { seo } = await isolate();
    const { feedItems } = await seo.getFeedSnapshot();
    expect(feedItems).toHaveLength(50);
    expect([...feedItems].sort((a, b) => b.pubDate - a.pubDate)).toEqual(feedItems);
    expect(contentRows()).toBeLessThan(50 * 4 + 20);
  });

  it("the sitemap reads each entry once", async () => {
    const { seo } = await isolate();
    const { sitemapPages } = await seo.getSitemapSnapshot();
    expect(contentRows()).toBeLessThan(4100);
    const { results } = await meter.real
      .prepare("SELECT DISTINCT type, slug FROM contents WHERE status = 'published' AND type IN ('blog.post', 'portfolio.item', 'docs.page')")
      .all();
    const entries = sitemapPages.flatMap((page) => page.urls).filter((url) => url.path.split("/").length > 2);
    expect(results.length).toBeGreaterThan(3000);
    expect(entries).toHaveLength(results.length);
  });
});

describe("what every request pays", () => {
  const stamp = async (i: Isolate) => {
    const { settings } = await i.stamps.getRequestStamps();
    return settings.ok ? settings.stamp : "failed";
  };
  const put = (key: string, at: number) =>
    meter.real.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?1, '1', ?2) ON CONFLICT(key) DO UPDATE SET updated_at = ?2").bind(key, at).run();

  it("asking whether settings changed does not read the settings table", async () => {
    const i = await isolate();
    await stamp(i); // 冷啟動的合併讀取
    const known = await stamp(i);
    expect(await cost(async () => expect(await stamp(i)).toBe(known))).toBeLessThan(25);
  });

  it("another isolate's insert, change and removal each show in the next request", async () => {
    const i = await isolate();
    await stamp(i);
    let last = await stamp(i);
    const moved = async (label: string) => {
      const next = await stamp(i);
      expect(next, label).not.toBe(last);
      expect(next).toBe(`${await meter.real.prepare("SELECT count(*) AS n FROM settings").first("n")}:${await meter.real.prepare("SELECT max(updated_at) AS m FROM settings").first("m")}`);
      last = next;
    };
    await put("ext.gone.a", 1); // 比既有的都舊:MAX(updated_at) 不動
    await moved("insert");
    await put("core.siteTitle", Date.now());
    await moved("change");
    const { SETTINGS_REMOVED_SQL } = await import("../src/lib/stamps");
    await put("ext.gone.a", 2);
    await put("core.zz", 3);
    await moved("insert again");
    await meter.real.prepare("DELETE FROM settings WHERE key = 'ext.gone.a'").run();
    await meter.real.prepare(SETTINGS_REMOVED_SQL).run();
    await moved("uninstall");
    await meter.real.prepare("DELETE FROM settings WHERE key = 'ext.banktransfer.bankName'").run();
    vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ["Date"] });
    await moved("deleted by hand, a minute later");
  });

  it("signing in clears one person's expired sessions, not everyone's", async () => {
    const plan = await meter.real.prepare("EXPLAIN QUERY PLAN DELETE FROM sessions WHERE user_id = ? AND expires_at < ?").bind("u5", 1).all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join()).toContain("sessions_user");
  });

  it("checkout does not read the list of tables", async () => {
    const { legacyManagedTable } = await import("../src/ext/commerce-kit/legacy-ownership");
    const { db } = await import("../src/lib/db");
    const deps = { db: db() } as never;
    expect(await cost(async () => expect(await legacyManagedTable(deps, "ext_shop_orders")).toBe(false))).toBeLessThan(5);
    await meter.real.prepare("CREATE TABLE ext_shop_orders_managed (order_no TEXT PRIMARY KEY)").run();
    expect(await legacyManagedTable(deps, "ext_shop_orders")).toBe(true);
  });
});
