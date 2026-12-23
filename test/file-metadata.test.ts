import { beforeEach, describe, expect, it, vi } from "vitest";
import { stripFileMetadata } from "@/lib/file-metadata";
import { LOCATED_FILES, locatedFile, type LocatedFile } from "./fixtures/located-files";

// 上傳的照片與影片不能說出拍攝地點(lib/file-metadata.ts 與 lib/storage.ts)。
// 檔案是真的編碼器做的;像素相同另外用 Pillow 與 ffmpeg 比對過(在 Worker 裡解不了碼),
// 這裡驗的是「影像資料一個 byte 都沒動」與「地點不見了」。

const text = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
const SECRETS = /SECRET|25\.03|GPSLatitude|Photoshop/;

/** TIFF 格式的「經度、緯度」分數裡的秒數(1234/100、5678/100),大小端都找。 */
function hasGpsNumbers(b: Uint8Array): boolean {
  const s = text(b);
  return ["\0\0\x04\xd2", "\xd2\x04\0\0", "\0\0\x16\x2e", "\x2e\x16\0\0"].some((n) => s.includes(n));
}

/** 方向那一格(大端序:0x0112、SHORT、1 個、值)。 */
const orientation = (b: Uint8Array) => /\x01\x12\0\x03\0\0\0\x01\0([\s\S])/.exec(text(b))?.[1].charCodeAt(0);

function between(b: Uint8Array, from: string, to?: string | number): string {
  const s = text(b);
  const start = s.indexOf(from);
  return s.slice(start, typeof to === "string" ? s.indexOf(to, start) : to && start + to);
}

describe("stripFileMetadata", () => {
  it.each(LOCATED_FILES)("%s: the place is gone, and a second pass finds nothing", (name) => {
    const before = locatedFile(name);
    expect(SECRETS.test(text(before)), "the fixture holds a place").toBe(true);
    const { outcome, bytes } = stripFileMetadata(locatedFile(name));
    expect(outcome).toBe("cleaned");
    expect(text(bytes)).not.toMatch(SECRETS);
    expect(hasGpsNumbers(bytes)).toBe(false);
    if (name !== "jpegHdr") expect(bytes.length).toBe(before.length);
    expect(stripFileMetadata(bytes.slice()).outcome).toBe("clean");
  });

  it.each(["jpeg", "png", "webp", "heic"] as const)("%s: a portrait still stands up", (name) => {
    expect(orientation(stripFileMetadata(locatedFile(name)).bytes)).toBe(6);
  });

  it("does not touch the picture data or the colour profile", () => {
    const same = (name: LocatedFile, from: string, to?: string | number) =>
      expect(between(stripFileMetadata(locatedFile(name)).bytes, from, to)).toBe(between(locatedFile(name), from, to));
    same("jpeg", "\xff\xda");
    same("jpeg", "ICC_PROFILE\0", 600);
    same("png", "IDAT", "IEND");
    same("png", "iCCP", 300);
    same("webp", "VP8 ", "EXIF");
    same("webp", "ICCP", "VP8 ");
    same("mov", "mdat", "moov");
  });

  it("keeps what makes a phone's HDR picture bright, and drops the video behind it", () => {
    const { bytes } = stripFileMetadata(locatedFile("jpegHdr"));
    const out = text(bytes);
    expect(out).toContain('hdrgm:HDRCapacityMax="2.3"');
    expect(out).toContain("<rdf:li>2.1</rdf:li><rdf:li>2.2</rdf:li><rdf:li>2.3</rdf:li>");
    expect(out).toMatch(/Item:Semantic="GainMap" Item:Mime="image\/jpeg" Item:Length="\d+"/);
    expect(out).not.toContain("MotionPhoto");
    expect(out).not.toContain("ftyp");
  });

  it("a cut-off or damaged file comes back untouched, whatever the damage", () => {
    for (const name of LOCATED_FILES) {
      const whole = locatedFile(name);
      const step = Math.max(1, Math.floor(whole.length / 400));
      for (let i = 0; i < whole.length; i += step) {
        const flipped = whole.slice();
        flipped[i] ^= 0xff;
        for (const damaged of [whole.slice(0, i), flipped]) {
          const before = damaged.slice();
          const { outcome, bytes } = stripFileMetadata(damaged);
          if (outcome !== "unknown") continue;
          // expect() 在這個迴圈裡太慢;只在真的不同時才報。
          if (text(bytes) !== text(before)) throw new Error(`${name}: changed at ${i} although not understood`);
        }
      }
    }
  });

  it("a file made of millions of tiny parts is refused, not chewed through", () => {
    const png = new Uint8Array(4 * 1024 * 1024);
    png.set([137, 80, 78, 71, 13, 10, 26, 10]);
    for (let i = 8; i + 12 < png.length; i += 12) png.set([0, 0, 0, 0, 0x74, 0x45, 0x58, 0x74], i);
    expect(stripFileMetadata(png).outcome).toBe("unknown");
  });

  it("does not know other files", () => {
    expect(stripFileMetadata(new TextEncoder().encode("%PDF-1.7 hello")).outcome).toBe("unknown");
    expect(stripFileMetadata(new Uint8Array(0)).outcome).toBe("unknown");
  });
});

// ---- 存檔的每一條路 ---------------------------------------------------------

interface FakeObject {
  bytes: Uint8Array<ArrayBuffer>;
  etag: string;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
}
const bucket = vi.hoisted(() => ({ store: new Map<string, unknown>(), gets: 0, puts: 0 }));
const store = () => bucket.store as Map<string, FakeObject>;

vi.mock("@/lib/cf", () => ({
  getStorage: () => ({
    async put(
      key: string,
      value: Blob | ArrayBuffer | Uint8Array<ArrayBuffer>,
      options?: Omit<FakeObject, "bytes" | "etag"> & { onlyIf?: { etagMatches: string } },
    ) {
      const old = store().get(key);
      if (options?.onlyIf && old?.etag !== options.onlyIf.etagMatches) return null;
      bucket.puts++;
      const bytes = new Uint8Array(await new Response(value).arrayBuffer());
      store().set(key, {
        bytes,
        etag: `e${bucket.puts}`,
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      });
      return { key, size: bytes.length };
    },
    async get(key: string) {
      const o = store().get(key);
      if (!o) return null;
      bucket.gets++;
      return { ...o, size: o.bytes.length, arrayBuffer: async () => o.bytes.slice().buffer };
    },
    async head(key: string) {
      const o = store().get(key);
      return o ? { key, size: o.bytes.length, httpMetadata: o.httpMetadata, customMetadata: o.customMetadata } : null;
    },
    async list({ limit, cursor, include }: { limit: number; cursor?: string; include?: string[] }) {
      const keys = [...store().keys()].sort();
      const from = cursor ? Number(cursor) : 0;
      const objects = keys.slice(from, from + limit).map((key) => {
        const o = store().get(key)!;
        return { key, size: o.bytes.length, ...(include ? { httpMetadata: o.httpMetadata, customMetadata: o.customMetadata } : {}) };
      });
      const truncated = from + limit < keys.length;
      return { objects, truncated, ...(truncated ? { cursor: String(from + limit) } : {}) };
    },
  }),
}));
vi.mock("@/ext/loader", () => ({ getExtRuntime: async () => ({ hooks: { doAction: async () => {} } }) }));
vi.mock("next/cache", () => ({ revalidateTag: () => {} }));

import { cleanStoredFiles, countStoredFiles, headFile, listFiles, putFile } from "@/lib/storage";

const TYPES: Record<LocatedFile, string> = {
  jpeg: "image/jpeg",
  jpegHdr: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
  heic: "", // 桌機的瀏覽器不認得 HEIC,送出空的型別
  mov: "video/quicktime",
  telemetry: "video/mp4",
};

beforeEach(() => {
  store().clear();
  bucket.gets = 0;
  bucket.puts = 0;
});

describe("every way into storage", () => {
  it.each(LOCATED_FILES)("putFile: %s is stored without the place", async (name) => {
    const file = await putFile("core", `IMG_1.${name}`, new Blob([locatedFile(name)]), TYPES[name] || "application/octet-stream");
    expect(file.location).toBe("checked");
    expect(text(store().get(file.key)!.bytes)).not.toMatch(SECRETS);
    expect(file.size).toBe(store().get(file.key)!.bytes.length);
  });

  it("takes an ArrayBuffer without changing the caller's copy, and a stream", async () => {
    const mine = locatedFile("jpeg");
    const a = await putFile("core", "a.jpg", mine.buffer, "image/jpeg");
    expect(text(mine)).toMatch(SECRETS);
    const b = await putFile("core", "b.jpg", new Blob([locatedFile("jpeg")]).stream(), "image/jpeg");
    for (const { key } of [a, b]) expect(text(store().get(key)!.bytes)).not.toMatch(SECRETS);
  });

  it("goes by the file itself, not by what the upload calls it", async () => {
    const { key } = await putFile("core", "notes.txt", new Blob([locatedFile("jpeg")]), "text/plain");
    expect(text(store().get(key)!.bytes)).not.toMatch(SECRETS);
  });

  it("stores a picture it cannot read unchanged, and says so", async () => {
    const cut = locatedFile("jpeg").slice(0, 90);
    const file = await putFile("core", "cut.jpg", new Blob([cut]), "image/jpeg");
    expect(file.location).toBe("unknown");
    expect(store().get(file.key)!.bytes).toEqual(cut);
    expect((await headFile(file.key))?.location).toBe("unknown");
  });

  it("has nothing to say about files that hold no place", async () => {
    const pdf = await putFile("core", "a.pdf", new Blob(["%PDF-1.7"]), "application/pdf");
    const svg = await putFile("core", "a.svg", new Blob(["<svg/>"]), "image/svg+xml");
    expect([pdf.location, svg.location]).toEqual([undefined, undefined]);
  });
});

describe("cleaning files that are already there", () => {
  const seed = (n: number, bytes: () => Uint8Array<ArrayBuffer>, contentType: string, prefix = "core/2025/01/") => {
    for (let i = 0; i < n; i++) {
      const key = `${prefix}${String(i).padStart(4, "0")}.bin`;
      store().set(key, { bytes: bytes(), etag: `old${i}`, httpMetadata: { contentType }, customMetadata: { alt: `alt ${i}`, w: "24" } });
    }
  };
  const sweep = async (start: string | null = null) => {
    const totals = { batches: 0, checked: 0, cleaned: 0, unknown: [] as string[] };
    let cursor = start;
    do {
      const batch = await cleanStoredFiles(cursor);
      totals.batches++;
      totals.checked += batch.checked;
      totals.cleaned += batch.cleaned;
      totals.unknown.push(...batch.unknown);
      cursor = batch.cursor;
    } while (cursor !== null && totals.batches < 100);
    return totals;
  };

  it("cleans them in batches at the same address, keeping alt text and type", async () => {
    seed(130, () => locatedFile("jpeg"), "image/jpeg");
    seed(3, () => new TextEncoder().encode("%PDF"), "application/pdf", "core/2025/02/");
    seed(1, () => locatedFile("jpeg").slice(0, 90), "image/jpeg", "core/2025/03/");
    const keys = [...store().keys()];
    const first = await cleanStoredFiles(null);
    expect(first).toMatchObject({ checked: 12, cleaned: 12 });
    const totals = await sweep(first.cursor);
    expect(totals.checked + first.checked).toBe(134);
    expect(totals.cleaned + first.cleaned).toBe(130);
    expect(totals.unknown).toEqual(["core/2025/03/0000.bin"]);
    expect([...store().keys()]).toEqual(keys);
    for (const o of store().values()) if (o.bytes.length > 90) expect(text(o.bytes)).not.toMatch(SECRETS);
    expect(store().get(keys[7])).toMatchObject({
      httpMetadata: { contentType: "image/jpeg" },
      customMetadata: { alt: "alt 7", w: "24", loc: "1" },
    });

    // 從頭再來一次:都有記號了,一個檔案都不必再讀。
    bucket.gets = 0;
    expect(await sweep()).toMatchObject({ checked: 134, cleaned: 0, unknown: ["core/2025/03/0000.bin"] });
    expect(bucket.gets).toBe(0);
    expect(await countStoredFiles()).toBe(134);
    expect((await listFiles("")).files.filter((f) => f.location === "checked")).toHaveLength(100);
  });

  it("leaves a file alone when it was replaced in the meantime", async () => {
    seed(1, () => locatedFile("jpeg"), "image/jpeg");
    const [[key, original]] = [...store()];
    const swap = vi.spyOn(Response.prototype, "arrayBuffer");
    const real = original.bytes.slice.bind(original.bytes);
    original.bytes.slice = ((...args: []) => {
      store().set(key, { ...original, bytes: new Uint8Array([1]), etag: "newer" });
      return real(...args);
    }) as typeof original.bytes.slice;
    await cleanStoredFiles(null);
    expect(store().get(key)!.etag).toBe("newer");
    swap.mockRestore();
  });
});
