import { beforeEach, describe, expect, it, vi } from "vitest";

// 內文編輯器貼上網頁或文件時,裡面的圖片由站台自己去抓再存進媒體庫(表單帶 url 而不是 file)。

const state = vi.hoisted(() => ({ saved: [] as { filename: string; contentType: string; size: number }[] }));
vi.mock("@/lib/security", () => ({ assertSameOrigin: () => undefined, originErrorResponse: () => null }));
vi.mock("@/lib/access-api", () => ({ requireMediaAccess: async () => ({ id: "admin" }) }));
vi.mock("@/lib/auth", () => ({ authErrorResponse: () => null }));
vi.mock("@/lib/rate-limit", () => ({ hitRateLimit: async () => false }));
vi.mock("@/ext/services", () => ({ createServices: async () => ({}) }));
vi.mock("@/lib/media-upload", () => ({
  MEDIA_UPLOAD_MAX_BYTES: 1000,
  saveMediaUpload: async (_s: unknown, input: { filename: string; contentType: string; body: Blob }) => {
    state.saved.push({ filename: input.filename, contentType: input.contentType, size: input.body.size });
    return { key: "core/2026/12/x.png", size: input.body.size, contentType: input.contentType, url: "/api/files/core/2026/12/x.png" };
  },
}));

import { POST } from "../src/app/api/media/upload/route";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(40).fill(0)]);
function post(url: string) {
  const body = new FormData();
  body.append("url", url);
  return POST(new Request("https://cms.test/api/media/upload", { method: "POST", body }));
}

beforeEach(() => {
  state.saved = [];
  vi.unstubAllGlobals();
});

describe("POST /api/media/upload with a url", () => {
  it("downloads the picture and stores it like an upload, by the type in the file", async () => {
    vi.stubGlobal("fetch", async () => new Response(PNG, { headers: { "content-type": "text/plain" } }));
    const res = await post("https://docs.example.com/a?x=1");
    expect(res.status).toBe(201);
    expect(state.saved).toEqual([{ filename: "image.png", contentType: "image/png", size: PNG.length }]);
  });

  it("refuses private addresses, pages and files over the limit, and stores nothing", async () => {
    const fetched = vi.fn(async (input: string) =>
      input.includes("big") ? new Response(new Uint8Array(2000)) : new Response("<html>"),
    );
    vi.stubGlobal("fetch", fetched);
    expect((await post("http://127.0.0.1/a.png")).status).toBe(400);
    expect(fetched).not.toHaveBeenCalled();
    expect(await (await post("https://a.example.com/page")).json()).toEqual({ error: "not_an_image" });
    expect((await post("https://a.example.com/big")).status).toBe(413);
    expect(state.saved).toEqual([]);
  });
});
