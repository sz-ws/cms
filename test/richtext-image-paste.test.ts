import { describe, expect, it, vi } from "vitest";
import { getSchema } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { history, undo, redo } from "@tiptap/pm/history";
import type { EditorView } from "@tiptap/pm/view";
import { richtextExtensions } from "../src/ext/dx/fields/richtext-extensions";
import {
  filesToPaste,
  imagePasteKey,
  imagePastePlugin,
  type ImagePasteStatus,
  type PendingImage,
} from "../src/ext/dx/fields/richtext-image-paste";
import { dataUrlToFile, readUploadResponse, uploadForm, type ImageSource, type UploadedImage } from "../src/ext/dx/fields/upload-image";
import { normalizeRichtextImages } from "../src/ext/dx/fields/richtext-schema";

const schema = getSchema(richtextExtensions());
const KEY = "core/2026/12/abc123.png";
const SRC = `/api/files/${KEY}`;
const PNG = `data:image/png;base64,${btoa("x".repeat(400))}`;
const p = (text = "") => ({ type: "paragraph", ...(text ? { content: [{ type: "text", text }] } : {}) });
const image = (src: string, alt: string | null = null) => ({ type: "image", attrs: { src, alt, title: null } });

/** 沒有 DOM 的編輯器:真的 state、真的 plugin,view 只做 dispatch。 */
function open(content: unknown[], upload: (s: ImageSource) => Promise<UploadedImage>) {
  const statuses: ImagePasteStatus[] = [];
  const saved: unknown[] = [];
  const plugin = imagePastePlugin({ onStatus: (s) => statuses.push(s), label: () => "", upload, origin: () => "https://cms.test" });
  const view = {
    state: EditorState.create({ schema, doc: schema.nodeFromJSON({ type: "doc", content }), plugins: [plugin, history()] }),
    dispatch(tr: Parameters<EditorView["dispatch"]>[0]) {
      view.state = view.state.apply(tr);
      saved.push(view.state.doc.toJSON());
      side.update?.(view as unknown as EditorView, view.state);
    },
    posAtCoords: () => null,
  };
  const side = plugin.spec.view!(view as unknown as EditorView);
  const pasteFiles = (files: File[]) =>
    plugin.props.handlePaste!.call(plugin, view as unknown as EditorView, { clipboardData: { files, getData: () => "" } } as unknown as ClipboardEvent, null as never);
  const last = () => statuses.at(-1);
  return { view, saved, statuses, pasteFiles, last, doc: () => (view.state.doc.toJSON() as { content: unknown[] }).content, side };
}

const png = (name = "image.png") => new File(["png"], name, { type: "image/png" });
const ok = async (): Promise<UploadedImage> => ({ src: SRC });

describe("pasted picture files", () => {
  it("go into the document only once uploaded, above the empty line being typed on", async () => {
    let release!: (r: UploadedImage) => void;
    const e = open([p("one"), p()], () => new Promise((r) => (release = r)));
    e.view.dispatch(e.view.state.tr.setSelection((await import("@tiptap/pm/state")).TextSelection.atEnd(e.view.state.doc)));
    expect(e.pasteFiles([png()])).toBe(true);
    expect(e.doc()).toEqual([p("one"), p()]);
    expect(e.last()).toMatchObject({ done: 0, total: 1 });
    release({ src: SRC });
    await vi.waitFor(() => expect(e.last()).toMatchObject({ total: 0, failures: [] }));
    expect(e.doc()).toEqual([p("one"), image(SRC), p()]);
  });

  it("keep their order, and typing meanwhile is kept", async () => {
    const releases: ((r: UploadedImage) => void)[] = [];
    const e = open([p()], () => new Promise((r) => releases.push(r)));
    e.pasteFiles([png("a.png"), png("b.png")]);
    e.view.dispatch(e.view.state.tr.insertText("typed", 1));
    releases[0]!({ src: SRC });
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]!({ src: SRC.replace("abc123", "def456") });
    await vi.waitFor(() => expect(e.last()?.total).toBe(0));
    const doc = JSON.stringify(e.doc());
    expect(doc).toContain("typed");
    expect(doc.indexOf("abc123")).toBeGreaterThan(doc.indexOf("typed"));
    expect(doc.indexOf("def456")).toBeGreaterThan(doc.indexOf("abc123"));
  });

  it("a failed upload leaves nothing behind and says which file and why", async () => {
    const e = open([p("one")], async () => ({ failure: "too_large" }));
    e.pasteFiles([png("huge.png"), new File(["x"], "photo.heic", { type: "image/heic" })]);
    await vi.waitFor(() => expect(e.last()?.total).toBe(0));
    expect(e.last()?.failures).toEqual([
      { name: "photo.heic", reason: "unsupported" },
      { name: "huge.png", reason: "too_large" },
    ]);
    expect(e.doc()).toEqual([p("one")]);
    expect(imagePasteKey.getState(e.view.state)!.set.find()).toEqual([]);
  });

  it("a picture whose place was undone away is not put back", async () => {
    const releases: ((r: UploadedImage) => void)[] = [];
    const e = open([p("one"), p("two")], () => new Promise((r) => releases.push(r)));
    e.view.dispatch(e.view.state.tr.insert(5, schema.nodeFromJSON(image("https://cdn.example.com/a.jpg"))));
    e.view.dispatch(e.view.state.tr.delete(0, e.view.state.doc.child(0).nodeSize + e.view.state.doc.child(1).nodeSize));
    releases[0]!({ src: SRC });
    await vi.waitFor(() => expect(e.last()?.total).toBe(0));
    expect(JSON.stringify(e.doc())).not.toContain(KEY);
  });
});

describe("pictures inside pasted pages and documents", () => {
  it("are never in the document with a data:, blob: or foreign address", async () => {
    const sources: ImageSource[] = [];
    const e = open([p("start")], async (s) => (sources.push(s), { src: SRC }));
    const end = e.view.state.doc.content.size;
    const slice = [p("text"), image(PNG, "Poster"), image("https://cdn.example.com/a.jpg"), image("blob:https://x.test/1"), p("end")];
    e.view.dispatch(e.view.state.tr.insert(end, slice.map((n) => schema.nodeFromJSON(n))));
    await vi.waitFor(() => expect(e.last()?.total).toBe(0));
    expect(sources).toEqual([{ url: PNG }, { url: "https://cdn.example.com/a.jpg" }, { url: "blob:https://x.test/1" }]);
    expect(e.doc()).toEqual([p("start"), p("text"), image(SRC, "Poster"), image(SRC), image(SRC), p("end")]);
    for (const doc of e.saved) expect(JSON.stringify(doc)).not.toMatch(/data:|blob:|cdn\.example/);
  });

  it("undo and redo do not bring the outside address back", async () => {
    const e = open([p("start")], async () => ({ failure: "unreachable" }));
    e.view.dispatch(e.view.state.tr.insert(7, schema.nodeFromJSON(image("https://cdn.example.com/a.jpg"))));
    await vi.waitFor(() => expect(e.last()?.failures).toHaveLength(1));
    undo(e.view.state, e.view.dispatch);
    redo(e.view.state, e.view.dispatch);
    for (const doc of e.saved) expect(JSON.stringify(doc)).not.toContain("cdn.example");
  });

  it("a document that was only a picture stays valid", async () => {
    const e = open([p()], ok);
    e.view.dispatch(e.view.state.tr.replaceWith(0, 2, schema.nodeFromJSON(image("https://cdn.example.com/a.jpg"))));
    e.view.state.doc.check();
    await vi.waitFor(() => expect(e.last()?.total).toBe(0));
    e.view.state.doc.check();
    expect(e.doc()).toContainEqual(image(SRC));
  });

  it("this site's own pictures are kept without uploading; another site's with the same path is not trusted", async () => {
    const upload = vi.fn(async (): Promise<UploadedImage> => ({ failure: "unreachable" }));
    const e = open([p("start")], upload);
    e.view.dispatch(e.view.state.tr.insert(7, schema.nodeFromJSON(image(`https://cms.test${SRC}?w=640`))));
    expect(e.doc()).toEqual([p("start"), image(SRC)]);
    expect(upload).not.toHaveBeenCalled();
    e.view.dispatch(e.view.state.tr.insert(7, schema.nodeFromJSON(image(`https://other.test${SRC}`))));
    expect(upload).toHaveBeenCalledOnce();
  });

  it("an outside picture that was already in the entry is left alone", () => {
    const upload = vi.fn(ok);
    const e = open([image("https://cdn.example.com/old.jpg"), p("x")], upload);
    e.view.dispatch(e.view.state.tr.insertText("y", 2));
    expect(JSON.stringify(e.doc())).toContain("old.jpg");
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("filesToPaste", () => {
  const data = (files: File[], html: string) => ({ files: files as unknown as FileList, getData: (t: string) => (t === "text/html" ? html : "") });
  it("takes the file for a screenshot or one copied picture, the HTML for a document", () => {
    expect(filesToPaste(data([png()], ""))).toHaveLength(1);
    expect(filesToPaste(data([png()], '<meta charset="utf-8"><img src="https://a.test/x.png">'))).toHaveLength(1);
    expect(filesToPaste(data([png()], "<style>p{}</style><p>Quarterly report</p><img src='file:///a.png'>"))).toBeNull();
    expect(filesToPaste(data([], "<p>x</p>"))).toBeNull();
  });
});

describe("uploads", () => {
  it("a data: picture becomes a file; what cannot be fetched is refused without a request", () => {
    expect(dataUrlToFile(PNG)).toMatchObject({ name: "image.png", type: "image/png", size: 400 });
    expect(uploadForm({ url: "data:image/svg+xml;base64,AAAA" })).toEqual({ failure: "unsupported" });
    expect(uploadForm({ url: "blob:https://x.test/1" })).toEqual({ failure: "unreachable" });
    expect(uploadForm({ url: "file:///C:/a.png" })).toEqual({ failure: "unreachable" });
    expect((uploadForm({ url: "https://a.test/x.png" }) as FormData).get("url")).toBe("https://a.test/x.png");
  });

  it("each refusal has its own reason", () => {
    expect(readUploadResponse(201, { key: KEY })).toEqual({ src: SRC });
    expect(readUploadResponse(201, { key: "../x" })).toEqual({ failure: "failed" });
    expect(readUploadResponse(400, { error: "fetch_failed" })).toEqual({ failure: "unreachable" });
    expect(readUploadResponse(400, { error: "not_an_image" })).toEqual({ failure: "unsupported" });
    expect([401, 403, 413, 429, 500].map((s) => readUploadResponse(s, null))).toEqual(
      ["expired", "forbidden", "too_large", "rate_limited", "failed"].map((failure) => ({ failure })),
    );
  });
});

it("the server drops data: and blob: pictures from whatever is saved", () => {
  const out = normalizeRichtextImages({
    type: "doc",
    content: [p("a"), image(PNG), { type: "blockquote", content: [image("blob:https://x.test/1"), p("b")] }],
  } as never);
  expect(out).toEqual({ type: "doc", content: [p("a"), { type: "blockquote", content: [p("b")] }] });
});
