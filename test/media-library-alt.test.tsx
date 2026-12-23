import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// 公開的單篇頁:內容自己沒寫替代文字的圖,用媒體庫裡那張圖的替代文字。
const state = vi.hoisted(() => ({ heads: [] as string[], alts: {} as Record<string, string>, data: {} as Record<string, unknown> }));

vi.mock("next/headers", () => ({ draftMode: async () => ({ isEnabled: false }) }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("notFound"); } }));
vi.mock("next/link", () => ({ default: ({ children }: { children: unknown }) => children }));
vi.mock("@/lib/i18n/server", () => ({ getLocale: async () => "en" }));
vi.mock("@/lib/datetime-server", () => ({ getSiteTimeZone: async () => "UTC" }));
vi.mock("@/lib/site-origins", () => ({ siteOrigins: async () => ["https://site.test"] }));
vi.mock("@/lib/storage", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/storage")>()),
  headFile: async (key: string) => {
    state.heads.push(key);
    if (key.includes("broken")) throw new Error("r2 down");
    return { key, size: 1, contentType: "image/png", ...(state.alts[key] ? { alt: state.alts[key] } : {}) };
  },
}));
vi.mock("@/ext/dx/runtime", async (importActual) => ({
  ...(await importActual<typeof import("@/ext/dx/runtime")>()),
  getContentProvider: async () => ({
    getBySlug: async () => ({ id: "a", type: "blog.post", locale: "en", translationGroup: "a", slug: "a", status: "published", data: state.data, createdAt: 1, updatedAt: 1 }),
  }),
}));

import { DetailView } from "../src/ext/dx/views/DetailView";
import { RICHTEXT_IMAGES_MAX } from "../src/ext/dx/views/media-dims";

const key = (name: string) => `core/2026/10/${name}.png`;
const image = (name: string, alt?: string) => ({ type: "image", attrs: { src: `/api/files/${key(name)}`, ...(alt === undefined ? {} : { alt }) } });

async function alts(data: Record<string, unknown>): Promise<string[]> {
  state.data = { title: "Post", ...data };
  const html = renderToStaticMarkup(
    await DetailView({
      extId: "blog",
      slug: "a",
      contentType: {
        name: "post",
        slugField: "title",
        fields: [
          { key: "title", type: "text" },
          { key: "cover", type: "media" },
          { key: "photos", type: "gallery" },
          { key: "body", type: "richtext" },
          { key: "rows", type: "repeater", fields: [{ key: "photo", type: "media" }, { key: "note", type: "richtext" }] },
        ],
      },
    }),
  );
  return [...html.matchAll(/ alt="([^"]*)"/g)].map((m) => m[1]!);
}

beforeEach(() => {
  state.heads = [];
  state.alts = { [key("cat")]: "A cat" };
});

describe("public pages use the media library's alt text", () => {
  it("for every kind of picture, only where the content has none", async () => {
    const body = { type: "doc", content: [image("cat"), image("cat", "Mine"), image("dog"), { type: "blockquote", content: [image("cat", " ")] }] };
    expect(await alts({ cover: key("cat"), photos: [key("dog"), key("cat")], body, rows: [{ photo: key("cat"), note: { type: "doc", content: [image("cat")] } }] })).toEqual([
      "A cat", "Post", "A cat", "A cat", "Mine", "", "A cat", "A cat", "A cat",
    ]);
    // 同一張圖只問一次。
    expect([...state.heads].sort()).toEqual([key("cat"), key("dog")]);
  });

  it("falls back to what it drew before, and asks for a limited number of pictures in the text", async () => {
    expect(await alts({ cover: key("broken") })).toEqual(["Post"]);
    state.heads = [];
    const out = await alts({ body: { type: "doc", content: Array.from({ length: 45 }, (_, i) => image(`p${i}`)) } });
    expect(out).toHaveLength(45);
    expect(state.heads).toHaveLength(RICHTEXT_IMAGES_MAX);
  });
});
