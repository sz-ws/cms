import { beforeEach, describe, expect, it, vi } from "vitest";

// 分享圖(/api/og/<ext>/<type>/<slug>)是公開端點。只有已發佈、而且真的有公開頁的內容能給沒登入的人;
// 草稿(含排程中的)只有打得開後台的人看得到(編輯器的分享圖預覽用同一個網址)。

const state = vi.hoisted(() => ({
  user: null as null | { role: "admin" | "editor" | "guest" },
  entry: null as null | Record<string, unknown>,
  authorName: null as string | null,
  publicRoutes: [] as unknown[],
  props: null as null | Record<string, unknown>,
  failRender: false,
  loads: 0,
}));

vi.mock("@/lib/auth", async (importActual) => ({
  ...(await importActual<typeof import("../src/lib/auth")>()),
  getSessionUser: async () => state.user,
}));
vi.mock("@/lib/settings", () => ({ getSetting: async (_k: string, fallback: unknown) => fallback }));
vi.mock("@/lib/datetime-server", () => ({ getSiteTimeZone: async () => "Asia/Taipei" }));
vi.mock("@/ext/dx/public-author", () => ({ publicAuthorName: async () => state.authorName }));
vi.mock("@/ext/dx/runtime", async (importActual) => ({
  ...(await importActual<typeof import("../src/ext/dx/runtime")>()),
  getContentProvider: async () => ({
    getBySlug: async (_type: string, slug: string) => (state.entry && state.entry.slug === slug ? state.entry : null),
  }),
}));
vi.mock("@/ext/loader", () => ({
  getExtRuntime: async () => ({
    byId: (id: string) =>
      id === "blog"
        ? {
            id: "blog",
            og: { image: { template: "blog" } },
            contentTypes: [
              {
                name: "post",
                slugField: "title",
                fields: [
                  { key: "title", type: "text" },
                  { key: "excerpt", type: "text" },
                  { key: "author", type: "text" },
                  { key: "cover", type: "media" },
                ],
              },
            ],
            publicRoutes: state.publicRoutes,
          }
        : undefined,
  }),
}));
vi.mock("workers-og", () => ({
  ImageResponse: class extends Response {
    constructor(element: { props: Record<string, unknown> }, options: { headers?: HeadersInit }) {
      state.loads++;
      state.props = element.props;
      super(
        state.failRender
          ? new ReadableStream({ start: () => Promise.reject(new Error("render failed")) })
          : "png",
        { headers: { "Cache-Control": "public, immutable, max-age=31536000", ...(options.headers as object) } },
      );
    }
  },
  loadGoogleFont: async () => new ArrayBuffer(0),
}));

import { GET } from "../src/app/api/og/[extId]/[type]/[slug]/route";

const get = (slug: string, query = "") =>
  GET(new Request(`https://site.test/api/og/blog/post/${slug}${query}`), {
    params: Promise.resolve({ extId: "blog", type: "post", slug }),
  });

const post = (over: Record<string, unknown> = {}) => ({
  id: "p1",
  type: "blog.post",
  slug: "secret",
  status: "draft",
  publishAt: null,
  data: { title: "還沒公開", excerpt: "秘密", author: "user-internal-id" },
  createdAt: 1,
  updatedAt: 1000,
  ...over,
});

beforeEach(() => {
  state.user = null;
  state.entry = null;
  state.authorName = null;
  state.publicRoutes = [{ detailOf: "post" }];
  state.props = null;
  state.failRender = false;
  state.loads = 0;
});

describe("GET /api/og: who can see which entry", () => {
  it("answers a draft exactly like an entry that does not exist, and never draws it", async () => {
    const missing = await get("nope");
    state.entry = post();
    const draft = await get("secret");
    expect(draft.status).toBe(404);
    expect(await draft.text()).toBe(await missing.text());
    expect([...draft.headers]).toEqual([...missing.headers]);
    expect(state.loads).toBe(0);
  });

  it("a scheduled entry is still a draft; a signed-in customer (guest) is not staff", async () => {
    state.entry = post({ publishAt: Date.now() + 60_000 });
    expect((await get("secret")).status).toBe(404);
    state.user = { role: "guest" };
    expect((await get("secret")).status).toBe(404);
  });

  it("an editor sees the draft's image, and nothing keeps a copy", async () => {
    state.entry = post();
    state.user = { role: "editor" };
    const res = await get("secret", "?v=1000");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(state.props?.title).toBe("還沒公開");
  });

  it("a published entry without a public page is not public either", async () => {
    state.entry = post({ status: "published" });
    state.publicRoutes = [{}];
    expect((await get("secret")).status).toBe(404);
    state.user = { role: "editor" };
    expect((await get("secret")).status).toBe(200);
  });
});

describe("GET /api/og: a published entry", () => {
  it("is drawn for everyone, and only the versioned address is kept for long", async () => {
    state.entry = post({ status: "published" });
    const versioned = await get("secret", "?v=1000");
    expect(versioned.status).toBe(200);
    expect(versioned.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    for (const query of ["", "?v=999", "?v=x"]) {
      expect((await get("secret", query)).headers.get("cache-control")).toBe("public, max-age=300");
    }
  });

  it("prints the author's name, never the stored id", async () => {
    state.entry = post({ status: "published" });
    await get("secret");
    expect(JSON.stringify(state.props)).not.toContain("user-internal-id");
    state.authorName = "王小明";
    await get("secret");
    expect(state.props?.author).toBe("王小明");
  });

  it("does not hand a storage key to the image renderer (it only loads absolute addresses)", async () => {
    state.entry = post({ status: "published", data: { title: "有封面", cover: "core/2026/01/abc.jpg" } });
    await get("secret");
    expect(state.props?.avatar).toBeUndefined();
  });

  it("a failed drawing is a 500 that nobody stores", async () => {
    state.entry = post({ status: "published" });
    state.failRender = true;
    const res = await get("secret", "?v=1000");
    expect(res.status).toBe(500);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
