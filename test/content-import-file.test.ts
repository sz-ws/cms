import { describe, expect, it } from "vitest";
import { EXPORT_FORMAT, RESTORE_BATCH_BYTES, RESTORE_ENTRY_BYTES } from "../src/lib/content-format";
import { fileLines, inspectExport, restoreBatches } from "../src/lib/content-import-file";

// 瀏覽器端讀匯出檔:哪些檔案整份拒絕、哪些行讀不懂、怎麼切批。

const meta = JSON.stringify({ kind: "meta", format: EXPORT_FORMAT, exportedAt: 7, filter: { type: "blog.post", after: null } });
const entry = (id: string, text = "") => JSON.stringify({ kind: "entry", id, data: { text } });
const end = (entries: number, more: object = {}) =>
  JSON.stringify({ kind: "end", counts: { settings: 0, media: 0, entries }, truncated: { media: false, entries: false }, resume: null, ...more });
const file = (...lines: string[]) => new Blob([lines.join("\n") + "\n"]);

describe("inspectExport", () => {
  it("accepts a complete file", async () => {
    expect(await inspectExport(file(meta, entry("a"), entry("b"), end(2)))).toEqual({ ok: true, entries: 2, exportedAt: 7, unreadable: [], next: null });
  });

  it("refuses other files, other versions, cut-off and altered files", async () => {
    const reason = async (blob: Blob) => {
      const r = await inspectExport(blob);
      return r.ok ? "ok" : r.reason;
    };
    expect(await reason(new Blob([""]))).toBe("not_export");
    expect(await reason(new Blob(["PK\u0003\u0004 not json"]))).toBe("not_export");
    expect(await reason(file(entry("a"), end(1)))).toBe("not_export");
    expect(await inspectExport(file(meta.replace("export/1", "export/2"), end(0)))).toEqual({ ok: false, reason: "version", format: "szws-cms-export/2" });
    expect(await reason(file(meta, entry("a")))).toBe("cut_off");
    expect(await reason(new Blob([[meta, entry("a"), entry("b").slice(0, 12)].join("\n")]))).toBe("cut_off");
    expect(await reason(file(meta, entry("a"), end(2)))).toBe("damaged");
    expect(await reason(file(meta, entry("a"), entry("b"), end(1)))).toBe("damaged");
    expect(await reason(file(meta, end(0), entry("a")))).toBe("damaged");
  });

  it("names the lines it cannot read and keeps the rest", async () => {
    const blob = file(meta, entry("a"), entry("b").slice(0, 20), "", entry("c"), end(3));
    expect(await inspectExport(blob)).toMatchObject({ ok: true, entries: 2, unreadable: [3] });
  });

  it("points at the next part of a large site", async () => {
    const more = { truncated: { media: false, entries: true }, resume: { after: "a" } };
    expect(await inspectExport(file(meta, entry("a"), end(1, more)))).toMatchObject({ ok: true, next: { type: "blog.post", after: "a" } });
  });
});

describe("reading", () => {
  it("joins characters and lines split across chunks, and accepts CRLF", async () => {
    const bytes = new TextEncoder().encode("一二三\r\n四\n\n五");
    const chunked = {
      stream: () => new ReadableStream<Uint8Array>({ start(c) { for (const b of bytes) c.enqueue(new Uint8Array([b])); c.close(); } }),
    } as Blob;
    const lines = [];
    for await (const line of fileLines(chunked)) lines.push(line);
    expect(lines).toEqual([{ number: 1, text: "一二三" }, { number: 2, text: "四" }, { number: 4, text: "五" }]);
  });

  it("cuts batches by size and leaves out a line that cannot fit in the database", async () => {
    const big = "x".repeat(RESTORE_BATCH_BYTES * 0.6);
    const huge = "字".repeat(RESTORE_ENTRY_BYTES / 2);
    const blob = file(meta, entry("a", big), entry("b", big), entry("c", huge), entry("d"), end(4));
    expect(await inspectExport(blob)).toMatchObject({ ok: true, entries: 3, unreadable: [4] });
    const batches = [];
    for await (const batch of restoreBatches(blob, { write: true, overwrite: false })) batches.push(batch);
    expect(batches.map((b) => b.lines)).toEqual([[2], [3, 5]]);
    expect(JSON.parse(batches[1]!.body)).toMatchObject({ format: EXPORT_FORMAT, write: true, overwrite: false, entries: [{ id: "b" }, { id: "d" }] });
  });
});
