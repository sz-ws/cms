import { Extension } from "@tiptap/core";
import type { Node as PMNode, NodeType } from "@tiptap/pm/model";
import { Fragment, Slice } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { dropPoint } from "@tiptap/pm/transform";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { richtextImageSrc } from "./richtext-schema";
import {
  isUploadableImage,
  uploadImage,
  type ImageSource,
  type ImageUploadFailure,
  type UploadedImage,
} from "./upload-image";

// 在內文貼上或拖進圖片:上傳到媒體庫,傳好才插進文件。
//
// 文件裡從頭到尾只會有 `/api/files/<key>` 的圖片。上傳中的佔位是 decoration,不是節點,所以
// 不管什麼時候存檔,都不會存到 data:、blob: 或別站的網址。做法:
//   · 檔案(截圖、拖進來的照片):在游標處放一個佔位。
//   · 其他途徑帶進來的圖片節點(貼一段網頁或 Google 文件、打 `![](網址)`):同一個 transaction
//     之後立刻由 appendTransaction 換成佔位。本站的完整網址直接改成 /api/files/<key>。
//   · 佔位由 view 依序上傳(ImageQueue)。成功就換成圖片節點;失敗就拿掉佔位並說明原因。
// 打開舊內容時本來就在裡面的外站圖片不動。

/** 一次貼上最多收幾張:上傳的 API 每分鐘 30 次。 */
export const PASTE_IMAGES_MAX = 20;

export interface PendingImage {
  id: string;
  source: ImageSource;
  alt: string | null;
}

export interface ImagePasteStatus {
  /** 這一批總共幾張、已經處理完幾張;沒有在上傳時 total 是 0。 */
  done: number;
  total: number;
  /** 沒加進去的圖片與原因;下一次貼上時清空。 */
  failures: { name: string | null; reason: ImageUploadFailure }[];
}

export const IDLE_STATUS: ImagePasteStatus = { done: 0, total: 0, failures: [] };

export interface ImagePasteOptions {
  onStatus: (status: ImagePasteStatus) => void;
  /** 佔位上的字(給報讀軟體)。 */
  label: () => string;
  upload: (source: ImageSource, onProgress: (fraction: number) => void) => Promise<UploadedImage>;
  /** 本站的 origin:同站的完整網址不必再抓一次。 */
  origin: () => string;
}

type Meta =
  | { add: { pos: number; image: PendingImage }[] }
  /** 傳完的那一個;`next` = 圖片放進去之後,原本排在同一處的其他佔位該去的位置。 */
  | { remove: string; next?: { from: number; to: number } };

interface PasteState {
  /** 上傳中的佔位。 */
  set: DecorationSet;
  /** 打開時就在內容裡的圖片:不動。 */
  known: ReadonlySet<unknown>;
}

export const imagePasteKey = new PluginKey<PasteState>("richtextImagePaste");

let counter = 0;
const nextId = () => `img-${++counter}`;

/** 這個 src 是本站媒體庫的檔案就回它的標準寫法;別站的(就算路徑長得一樣)是 null。 */
function ownImageSrc(src: unknown, origin: string): string | null {
  if (typeof src === "string" && /^https?:\/\//i.test(src.trim())) {
    try {
      if (new URL(src.trim()).origin !== origin) return null;
    } catch {
      return null;
    }
  }
  return richtextImageSrc(src);
}

function imageSrcs(doc: PMNode): Set<unknown> {
  const out = new Set<unknown>();
  doc.descendants((node) => {
    if (node.type.name === "image") out.add(node.attrs.src);
    return !node.isTextblock;
  });
  return out;
}

/** 網頁裡的 1×1 透明圖(追蹤點、排版用的墊片):不是使用者要的圖片。 */
function isSpacer(src: string): boolean {
  return src.startsWith("data:") && src.length < 160;
}

/** 剛進到文件裡、不是本站檔案的圖片 → 佔位。沒有就回 null。純函式(只看 state)。 */
export function replaceForeignImages(
  state: EditorState,
  known: ReadonlySet<unknown>,
  origin: string,
): Transaction | null {
  const found: { pos: number; node: PMNode }[] = [];
  state.doc.descendants((node, pos) => {
    if (node.type.name === "image" && !known.has(node.attrs.src)) found.push({ pos, node });
    return !node.isTextblock;
  });
  const tr = state.tr;
  const add: { pos: number; image: PendingImage }[] = [];
  for (const { pos, node } of found) {
    const at = tr.mapping.map(pos);
    const src = String(node.attrs.src ?? "").trim();
    const own = ownImageSrc(src, origin);
    if (own !== null) {
      if (own !== node.attrs.src) tr.setNodeMarkup(at, undefined, { ...node.attrs, src: own });
      continue;
    }
    const $at = tr.doc.resolve(at);
    const paragraph = state.schema.nodes.paragraph;
    // 拿掉之後那一層不能是空的(整份文件只有這張圖):換成空段落。
    if ($at.parent.canReplace($at.index(), $at.index() + 1) || !paragraph) tr.delete(at, at + node.nodeSize);
    else tr.replaceWith(at, at + node.nodeSize, paragraph.create());
    if (isSpacer(src)) continue;
    add.push({
      pos: at,
      image: { id: nextId(), source: { url: src }, alt: typeof node.attrs.alt === "string" ? node.attrs.alt : null },
    });
  }
  if (!tr.docChanged) return null;
  if (add.length > 0) tr.setMeta(imagePasteKey, { add } satisfies Meta);
  return tr;
}

/**
 * 傳好的圖片放回佔位的位置。空段落裡 → 放在它前面,游標留在下面繼續打字。
 * 回傳圖片後面的位置(同一處的下一張接在那裡)。
 */
function insertImage(tr: Transaction, pos: number, node: PMNode): number {
  const $pos = tr.doc.resolve(pos);
  if ($pos.depth > 0 && $pos.parent.isTextblock) {
    const above = $pos.node(-1);
    const index = $pos.index(-1);
    const code = $pos.parent.type.spec.code === true;
    const target = code ? index + 1 : index;
    if ((code || $pos.parent.content.size === 0) && above.canReplaceWith(target, target, node.type)) {
      const at = code ? $pos.after() : $pos.before();
      tr.insert(at, node);
      return at + node.nodeSize;
    }
  }
  tr.replaceRangeWith(pos, pos, node);
  let end = tr.mapping.map(pos);
  tr.mapping.maps.at(-1)?.forEach((_from, _to, start, stop) => {
    tr.doc.nodesBetween(start, stop, (child, at) => {
      if (child.type === node.type) end = at + child.nodeSize;
    });
  });
  return end;
}

/** 剪貼簿裡該當成圖片檔處理的檔案;null = 照一般的貼上走。 */
export function filesToPaste(data: Pick<DataTransfer, "files" | "getData">): File[] | null {
  const files = Array.from(data.files ?? []);
  if (files.length === 0) return null;
  // Word、試算表與網頁會同時給 HTML 與一張「整段的截圖」:有字就用 HTML。只有一張圖的 HTML
  // (在網頁上按「複製圖片」)則用檔案,不必再去抓網址。
  const html = data.getData("text/html");
  if (html) {
    const text = html
      .replace(/<!--[\s\S]*?-->|<(style|script|title)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<[^>]*>/g, "")
      .replace(/&nbsp;|\s/g, "");
    if (text.length > 0 || (html.match(/<img\b/gi)?.length ?? 0) > 1) return null;
  }
  return files;
}

/** 依序上傳佔位、換成圖片。 */
class ImageQueue {
  private readonly started = new Set<string>();
  private readonly elements = new Map<string, HTMLElement>();
  private waiting: PendingImage[] = [];
  private running = false;
  private closed = false;
  private status: ImagePasteStatus = IDLE_STATUS;

  constructor(
    private readonly view: EditorView,
    private readonly options: ImagePasteOptions,
  ) {}

  /** 文件每次更新後看一次:新的佔位排進去。 */
  update(): void {
    const set = imagePasteKey.getState(this.view.state)?.set;
    const fresh = (set?.find() ?? [])
      .map((d) => d.spec.image as PendingImage)
      .filter((image) => !this.started.has(image.id));
    if (fresh.length === 0) return;
    for (const image of fresh) this.started.add(image.id);
    const base = this.running ? this.status : IDLE_STATUS;
    this.report({ ...base, total: base.total + fresh.length });
    this.waiting.push(...fresh);
    if (!this.running) void this.run();
  }

  refuse(failures: ImagePasteStatus["failures"]): void {
    if (failures.length === 0) return;
    this.report({ ...this.status, failures: [...(this.running ? this.status.failures : []), ...failures] });
  }

  register(id: string, element: HTMLElement): void {
    this.elements.set(id, element);
  }

  destroy(): void {
    this.closed = true;
    this.waiting = [];
  }

  private report(status: ImagePasteStatus): void {
    this.status = status;
    if (!this.closed) this.options.onStatus(status);
  }

  private async run(): Promise<void> {
    this.running = true;
    for (let image = this.waiting.shift(); image; image = this.waiting.shift()) {
      // 上傳途中使用者按了復原或刪掉那一段:不必傳了。
      if (this.find(image.id) === null) {
        this.report({ ...this.status, done: this.status.done + 1 });
        continue;
      }
      const { id } = image;
      const result = await this.options.upload(image.source, (fraction) => {
        this.elements.get(id)?.style.setProperty("--upload", String(fraction));
      });
      if (this.closed) return;
      this.finish(image, result);
      const failed = "failure" in result ? [{ name: nameOf(image.source), reason: result.failure }] : [];
      this.report({ ...this.status, done: this.status.done + 1, failures: [...this.status.failures, ...failed] });
    }
    this.running = false;
    this.report({ done: 0, total: 0, failures: this.status.failures });
  }

  private find(id: string): number | null {
    const set = imagePasteKey.getState(this.view.state)?.set;
    return set?.find(undefined, undefined, (spec) => (spec.image as PendingImage).id === id)[0]?.from ?? null;
  }

  private finish(image: PendingImage, result: UploadedImage): void {
    this.elements.delete(image.id);
    const pos = this.find(image.id);
    if (pos === null) return;
    const { state } = this.view;
    const type = state.schema.nodes.image as NodeType | undefined;
    const { tr } = state;
    const meta: Meta = { remove: image.id };
    if ("src" in result && type) {
      meta.next = { from: pos, to: insertImage(tr, pos, type.create({ src: result.src, alt: image.alt })) };
    }
    this.view.dispatch(tr.setMeta(imagePasteKey, meta));
  }
}

function nameOf(source: ImageSource): string | null {
  return "file" in source ? source.file.name || null : null;
}

function placeholder(image: PendingImage, pos: number, options: ImagePasteOptions, queue: () => ImageQueue | null) {
  return Decoration.widget(
    pos,
    () => {
      const box = document.createElement("span");
      box.className =
        "my-3 block h-24 max-w-sm overflow-hidden rounded-[8px] bg-black/[0.05] admin:bg-ink/[0.06] select-none";
      box.contentEditable = "false";
      box.setAttribute("role", "img");
      box.setAttribute("aria-label", options.label());
      box.dataset.uploading = image.id;
      const bar = document.createElement("span");
      bar.className = "block h-full origin-left bg-(--admin-accent)/20 transition-transform duration-200";
      bar.style.transform = "scaleX(var(--upload, 0.04))";
      box.appendChild(bar);
      queue()?.register(image.id, box);
      return box;
    },
    // side 1:使用者在這裡接著打字,圖片排在他打的字後面;同一處的幾張照順序。
    { side: 1, key: image.id, image, ignoreSelection: true },
  );
}

export function imagePastePlugin(options: ImagePasteOptions): Plugin<PasteState> {
  let queue: ImageQueue | null = null;

  /** 放佔位;收不了的(格式不對、超過張數)直接說明。回傳有沒有東西要做。 */
  function place(view: EditorView, files: File[], pos: number | null): void {
    const images = files.filter(isUploadableImage);
    const taken = images.slice(0, PASTE_IMAGES_MAX);
    if (taken.length > 0) {
      const tr = view.state.tr;
      if (pos === null) tr.deleteSelection();
      const at = pos ?? tr.selection.from;
      tr.setMeta(imagePasteKey, {
        add: taken.map((file) => ({ pos: at, image: { id: nextId(), source: { file }, alt: null } })),
      } satisfies Meta);
      view.dispatch(tr);
    }
    // 排在 dispatch 之後:開始新的一批會先清掉上一批的說明。
    queue?.refuse([
      ...files.filter((f) => !isUploadableImage(f)).map((f) => ({ name: f.name || null, reason: "unsupported" as const })),
      ...images.slice(PASTE_IMAGES_MAX).map((f) => ({ name: f.name || null, reason: "too_many" as const })),
    ]);
  }

  return new Plugin<PasteState>({
    key: imagePasteKey,
    state: {
      init: (_config, state) => ({ set: DecorationSet.empty, known: imageSrcs(state.doc) }),
      apply(tr, { set, known }) {
        const mapped = set.map(tr.mapping, tr.doc);
        const meta = tr.getMeta(imagePasteKey) as Meta | undefined;
        if (!meta) return { set: mapped, known };
        if ("remove" in meta) {
          const gone = mapped.find(undefined, undefined, (spec) => (spec.image as PendingImage).id === meta.remove);
          const rest = mapped.remove(gone);
          if (!meta.next) return { set: rest, known };
          const { from, to } = meta.next;
          const ids = new Set(set.find(from, from).map((d) => (d.spec.image as PendingImage).id));
          const moved = rest.find(undefined, undefined, (spec) => ids.has((spec.image as PendingImage).id));
          // 先記下來:DecorationSet.remove 會把傳進去的陣列清空。
          const images = moved.map((d) => d.spec.image as PendingImage);
          return {
            set: rest.remove(moved).add(tr.doc, images.map((image) => placeholder(image, to, options, () => queue))),
            known,
          };
        }
        const added = meta.add.map(({ pos, image }) => placeholder(image, pos, options, () => queue));
        return { set: mapped.add(tr.doc, added), known };
      },
    },
    appendTransaction(transactions, _old, state) {
      if (!transactions.some((tr) => tr.docChanged)) return null;
      return replaceForeignImages(state, imagePasteKey.getState(state)?.known ?? new Set(), options.origin());
    },
    view(view) {
      queue = new ImageQueue(view, options);
      return {
        update: () => queue?.update(),
        destroy: () => {
          queue?.destroy();
          queue = null;
        },
      };
    },
    props: {
      decorations: (state) => imagePasteKey.getState(state)?.set,
      handlePaste(view, event) {
        const files = event.clipboardData && filesToPaste(event.clipboardData);
        if (!files) return false;
        // 不是圖片、但同時帶著文字的(例如從檔案總管複製路徑):照一般文字貼上。
        if (!files.some(isUploadableImage) && event.clipboardData?.getData("text/plain")) return false;
        place(view, files, null);
        return true;
      },
      handleDrop(view, event, _slice, moved) {
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (moved || files.length === 0) return false;
        // 不擋下來的話,瀏覽器會離開這一頁去打開那個檔案。
        event.preventDefault();
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? view.state.selection.to;
        const image = view.state.schema.nodes.image;
        const near = image ? dropPoint(view.state.doc, at, new Slice(Fragment.from(image.create()), 0, 0)) : null;
        place(view, files, near ?? at);
        return true;
      },
    },
  });
}

/** Tiptap 的包裝。 */
export function imagePasteExtension(options: Pick<ImagePasteOptions, "onStatus" | "label">) {
  return Extension.create({
    name: "imagePaste",
    // 排在連結的貼上處理之前。
    priority: 1000,
    addProseMirrorPlugins: () => [
      imagePastePlugin({ ...options, upload: uploadImage, origin: () => window.location.origin }),
    ],
  });
}
