import { nanoid } from "nanoid";
import { getStorage } from "./cf";
import { CONTAINER_SNIFF_BYTES, sniffMetadataContainer, stripFileMetadata } from "./file-metadata";
import { sniffImageSize, SNIFF_BYTES } from "./image-dimensions";
import { declareVisitorFacing, wrote } from "./visitor-facing";
// 注意:loader 以動態 import 載入,避免 storage → loader → registry → posts/api →
// storage 的靜態循環相依(會造成 "Cannot access before initialization")。

// 06 §2:Storage 抽象層。所有檔案操作經此,extension 不直接碰 R2 binding。

export interface StoredFile {
  key: string;
  size: number;
  contentType: string;
  /**
   * Alt text(圖片替代文字)。存在 R2 object 的 customMetadata["alt"],
   * 不另建 D1 資料表:R2 `list()` 帶 include: ["customMetadata"] 就能一次撈回,
   * 不需要第二次查詢,也不需要 runtime DDL / migration。
   * undefined = 未設定(與空字串同義,寫入端會把空字串當成「清除」)。
   */
  alt?: string;
  /**
   * 原生像素寬 / 高。與 alt 同樣住在 R2 customMetadata(欄位名 "w" / "h"),
   * 不另建 D1 表、不需要 migration —— list() 已經 include customMetadata,
   * 所以尺寸是**免費**跟著回來的,沒有第二次查詢。
   *
   * undefined = 這個物件沒有尺寸資訊。三種情況都會這樣:非圖片、嗅不出來的
   * 格式、或是這個功能上線**之前**就已經在 bucket 裡的舊檔。render 端遇到
   * undefined 就不放 width/height 屬性,行為與現況一致(不會壞)。
   */
  width?: number;
  height?: number;
  /**
   * 檔案裡看不見的資料(拍攝地點、時間、機型)查過了沒。`checked` = 查過,有的話已經拿掉;
   * `unknown` = 檔案的結構看不懂,照原樣存著,可能還寫著拍攝地點。省略 = 沒查過(這個功能之前
   * 上傳的舊檔案),或是這一種檔案不會寫地點。存在 customMetadata,欄位名 "loc"。
   */
  location?: "checked" | "unknown";
}

/** customMetadata 的欄位名。單一常數,避免各處字面值飄移。 */
const ALT_META_KEY = "alt";
const WIDTH_META_KEY = "w";
const HEIGHT_META_KEY = "h";
const LOCATION_META_KEY = "loc";
const LOCATION_META = { checked: "1", unknown: "?" } as const;

function locationOf(meta: Record<string, string> | undefined): { location?: StoredFile["location"] } {
  const raw = meta?.[LOCATION_META_KEY];
  if (raw === LOCATION_META.checked) return { location: "checked" };
  return raw === LOCATION_META.unknown ? { location: "unknown" } : {};
}

/** customMetadata 的字串值 → 正整數;非法一律 undefined。 */
function parseDim(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** 從 customMetadata 取出寬高(兩邊都在才算數)。 */
function dimsOf(meta: Record<string, string> | undefined): {
  width?: number;
  height?: number;
} {
  const width = parseDim(meta?.[WIDTH_META_KEY]);
  const height = parseDim(meta?.[HEIGHT_META_KEY]);
  return width !== undefined && height !== undefined ? { width, height } : {};
}

/**
 * 取檔頭前 SNIFF_BYTES 個 byte 來嗅尺寸。
 *
 * ReadableStream 一律回 null:要 peek 就得 tee 或整份讀進來,前者會讓兩端的
 * backpressure 互相卡住,後者等於把串流上傳的意義消掉。上傳路徑
 * (/api/media/upload)傳的是 File(Blob),走得到 slice,所以實務上不會落在
 * 這個分支;真的走串流的呼叫端就沒有尺寸,render 端已經能處理 undefined。
 */
async function sniffDims(
  body: ReadableStream | ArrayBuffer | Blob,
  contentType: string,
): Promise<{ width?: number; height?: number }> {
  if (!contentType.toLowerCase().startsWith("image/")) return {};
  try {
    let head: ArrayBuffer;
    if (body instanceof Blob) {
      head = await body.slice(0, SNIFF_BYTES).arrayBuffer();
    } else if (body instanceof ArrayBuffer) {
      head = body.slice(0, SNIFF_BYTES);
    } else {
      return {};
    }
    const size = sniffImageSize(new Uint8Array(head));
    return size ? { width: size.width, height: size.height } : {};
  } catch {
    // 嗅探絕不可以讓上傳失敗 —— 尺寸是加分項,檔案本身才是重點。
    return {};
  }
}

/**
 * 拿掉隱藏資料時整份要讀進記憶體;比這大的照原樣存。後台上傳上限 25 MB(media-upload.ts),
 * 只有插件自己存的大檔會超過。
 */
const HIDDEN_DATA_MAX_BYTES = 40 * 1024 * 1024;

/** 比這小的檔案放不下一組經緯度(光是 Exif 的 GPS 表就更長)。 */
const LOCATION_MIN_BYTES = 64;

/** 不會寫拍攝地點的圖片與影片格式(網頁素材、螢幕錄影)。 */
const NO_LOCATION_TYPES = /^(image\/(svg\+xml|gif|bmp|x-icon|vnd\.microsoft\.icon)|video\/webm)\b/i;
/** 瀏覽器常常不認得、送成 octet-stream 的相機檔。 */
const CAMERA_EXTS = /\.(heic|heif|tiff?|dng|cr2|cr3|nef|arw|raf|orf|rw2|jxl|avi|mkv|mts|m2ts|3gp|mov)$/i;

/** 這種檔案可能寫著拍攝地點嗎(只看名字與型別;讀不懂結構時用來決定要不要講)。 */
function mayHideLocation(contentType: string, name: string): boolean {
  if (NO_LOCATION_TYPES.test(contentType)) return false;
  return /^(image\/|video\/|audio\/(mp4|m4a|x-m4a))/i.test(contentType) || CAMERA_EXTS.test(name);
}

type StoredBody = ReadableStream | ArrayBuffer | Uint8Array<ArrayBuffer> | Blob;

/**
 * 存檔之前拿掉看不見的資料(file-metadata.ts)。認格式只看檔頭,別種檔案不會被讀進記憶體。
 * 永不 throw:處理不了就存原檔,location 說實話。
 */
async function withoutHiddenData(
  body: ReadableStream | ArrayBuffer | Blob,
  contentType: string,
  name: string,
): Promise<{ body: StoredBody; location?: StoredFile["location"] }> {
  const size = body instanceof ReadableStream ? Infinity : body instanceof Blob ? body.size : body.byteLength;
  const suspect = size >= LOCATION_MIN_BYTES && mayHideLocation(contentType, name);
  const asIs = { body, ...(suspect ? { location: "unknown" as const } : {}) };
  // 串流不能先看一眼再放回去。圖片夠小,收進來處理;其他串流(影片)照原樣存。
  if (body instanceof ReadableStream) {
    if (!suspect || !/^image\//i.test(contentType)) return asIs;
    const buffer = await new Response(body).arrayBuffer();
    return withoutHiddenData(buffer, contentType, name);
  }
  try {
    const head = body instanceof Blob ? await body.slice(0, CONTAINER_SNIFF_BYTES).arrayBuffer() : body.slice(0, CONTAINER_SNIFF_BYTES);
    if (sniffMetadataContainer(new Uint8Array(head)) === null || size > HIDDEN_DATA_MAX_BYTES) return asIs;
    // 自己的一份:下面是原地修改,呼叫端手上的資料不能跟著變。
    const own = new Uint8Array(body instanceof Blob ? await body.arrayBuffer() : body.slice(0));
    const { outcome, bytes } = stripFileMetadata(own);
    if (outcome === "unknown") return { body, location: "unknown" };
    return { body: outcome === "cleaned" ? bytes : body, location: "checked" };
  } catch (error) {
    console.error("[storage] could not check a file for hidden data; storing it unchanged", error);
    return asIs;
  }
}

/**
 * alt 長度上限。R2 對單一 object 的 metadata 總量有限額(數 KB),
 * 且 alt 屬性本來就該是一句話;超過一律截斷而非拒絕,避免上傳失敗。
 */
export const MAX_ALT_LENGTH = 500;

/**
 * alt 正規化:trim + 摺疊所有空白(含換行/控制字元)成單一空格 + 截斷。
 * alt 屬性是單行文字,換行進去只會變成無意義的空白。
 * 回傳空字串代表「沒有 alt」。
 */
export function normalizeAlt(raw: string): string {
  return raw.replace(/\s+/gu, " ").trim().slice(0, MAX_ALT_LENGTH);
}

/** 從原始檔名取小寫副檔名,僅允許 [a-z0-9]{1,8};否則回傳 "bin"。 */
function safeExt(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot < 0 || dot === filename.length - 1) return "bin";
  const ext = filename.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : "bin";
}

/** 產生 key:`<scope>/<yyyy>/<mm>/<nanoid>.<ext>`。 */
function makeKey(scope: string, filename: string): string {
  const now = new Date();
  const yyyy = now.getUTCFullYear().toString();
  const mm = (now.getUTCMonth() + 1).toString().padStart(2, "0");
  return `${scope}/${yyyy}/${mm}/${nanoid()}.${safeExt(filename)}`;
}

/** 後台儀表板「檔案數量 / 總容量」快照的 tag(components/admin/dashboard/widget-data.ts)。 */
export const STORAGE_INDEX_TAG = "storage:index";

/**
 * storage 是低頻 mutation、高頻 dashboard read；成功寫入後才失效統計 snapshot。
 * 立刻過期({ expire: 0 }),不用 "max":stale-while-revalidate 要背景重算,這個專案沒有 queue。
 * 動態 import 避免 storage 基礎模組把 next/cache 拉進 scheduled/build 路徑。在 Next 的請求
 * 之外(排程、測試)revalidateTag 會 throw —— 只記錄,絕不連累這次寫入。
 */
async function invalidateStorageIndex(): Promise<void> {
  try {
    const { revalidateTag } = await import("next/cache");
    revalidateTag(STORAGE_INDEX_TAG, { expire: 0 });
  } catch (error) {
    console.error("[storage:cache] could not expire the storage snapshot", error);
  }
}

export async function putFile(
  scope: string, // "core" 或 extId
  filename: string, // 原始檔名(只取副檔名)
  body: ReadableStream | ArrayBuffer | Blob,
  contentType: string,
  alt?: string, // 選填:一併寫入 customMetadata["alt"](空字串 = 不寫)
): Promise<StoredFile> {
  const key = makeKey(scope, filename);
  const normalized = alt ? normalizeAlt(alt) : "";
  // 尺寸在**寫入時**嗅一次就定案:R2 不會重跑上傳,漏掉就永遠補不回來。
  const dims = await sniffDims(body, contentType);
  const kept = await withoutHiddenData(body, contentType, filename);
  const customMetadata: Record<string, string> = {};
  if (normalized) customMetadata[ALT_META_KEY] = normalized;
  if (dims.width !== undefined && dims.height !== undefined) {
    customMetadata[WIDTH_META_KEY] = String(dims.width);
    customMetadata[HEIGHT_META_KEY] = String(dims.height);
  }
  if (kept.location) customMetadata[LOCATION_META_KEY] = LOCATION_META[kept.location];
  const obj = await getStorage().put(key, kept.body, {
    httpMetadata: { contentType },
    // customMetadata 只在有值時帶,免得每個物件都掛一個空欄位。
    ...(Object.keys(customMetadata).length > 0 ? { customMetadata } : {}),
  });
  const file: StoredFile = {
    key,
    size: obj?.size ?? 0,
    contentType,
    ...(normalized ? { alt: normalized } : {}),
    ...dims,
    ...(kept.location ? { location: kept.location } : {}),
  };
  await invalidateStorageIndex();
  // storage:uploaded hook(03 §1:({ key, size, contentType }))。
  // 動態 import 打破循環相依(見檔頭註解)。
  const { getExtRuntime } = await import("@/ext/loader");
  const rt = await getExtRuntime();
  await rt.hooks.doAction("storage:uploaded", file);
  return file;
}

/** range:只要其中一段(影片的 Range 請求)。超出檔尾的起點由 R2 丟錯。 */
export async function getFile(key: string, range?: R2Range): Promise<R2ObjectBody | null> {
  return (await getStorage().get(key, range ? { range } : undefined)) ?? null;
}

/**
 * 只取 metadata(不拉 body)。給 render 端補 width/height 用 —— DetailView 之類
 * 的 server component 手上只有一個 storage key,尺寸得從這裡來。
 * R2 head() 不計輸出流量,單張圖成本約等於一次 metadata 查詢。
 */
export async function headFile(key: string): Promise<StoredFile | null> {
  const obj = await getStorage().head(key);
  if (!obj) return null;
  const alt = obj.customMetadata?.[ALT_META_KEY];
  return {
    key,
    size: obj.size,
    contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
    ...(alt ? { alt } : {}),
    ...dimsOf(obj.customMetadata),
    ...locationOf(obj.customMetadata),
  };
}

/**
 * 刪 R2 物件。2.0:刪完把檔案區(key 的第一段)交給 visitorFacing 的規則(src/lib/visitor-facing.ts):
 * `core`(後台媒體庫)帶著記號,刪了讓存起來的公開頁重算;`avatars` 與插件的檔案區預設不算
 * (插件標 Extension.visitorFacingFiles 加入)。上傳不用:每次上傳都是新的網址。
 */
export async function deleteFile(key: string): Promise<void> {
  await getStorage().delete(key);
  await invalidateStorageIndex();
  wrote("files", fileScope(key));
}

/** key 的第一段:`core`、`avatars` 或插件 id(見 makeKey)。 */
function fileScope(key: string): string {
  const slash = key.indexOf("/");
  return slash < 0 ? key : key.slice(0, slash);
}

// core 自己的檔案區,跟插件用同一個記號:媒體庫的檔案畫在公開頁上,頭像不畫。
declareVisitorFacing("core", "files", [
  ["core", true],
  ["avatars", false],
]);

export async function listFiles(
  prefix: string,
  cursor?: string,
): Promise<{ files: StoredFile[]; cursor?: string }> {
  // 注意:不帶 include 的話 R2 list 不回傳 contentType;customMetadata 同理
  // ——alt 就住在那裡,所以兩個都要 include(一次 list 全撈回,不必逐檔 head())。
  const result = await getStorage().list({
    prefix,
    cursor,
    limit: 100,
    include: ["httpMetadata", "customMetadata"],
  });
  const files: StoredFile[] = result.objects.map((o) => {
    const alt = o.customMetadata?.[ALT_META_KEY];
    return {
      key: o.key,
      size: o.size,
      contentType: o.httpMetadata?.contentType ?? "application/octet-stream",
      ...(alt ? { alt } : {}),
      ...dimsOf(o.customMetadata),
      ...locationOf(o.customMetadata),
    };
  });
  return {
    files,
    cursor: result.truncated ? result.cursor : undefined,
  };
}

/** updateFileAlt 的結果。conflict = 期間物件被別人覆蓋,呼叫端該重試。 */
export type UpdateAltResult =
  | { ok: true; file: StoredFile }
  | { ok: false; reason: "not_found" | "conflict" };

/**
 * 更新單一 object 的 alt(customMetadata)。
 *
 * R2 沒有「只改 metadata」的 API:`put()` 會整個覆蓋 object,連 body 一起。
 * 所以這裡必須先 get 出原始 body,再連同(合併過的)metadata put 回去——
 * 直接 put(key, null) 或 put 空 body 會把檔案內容清空,是資料損毀。
 *
 * 兩個保命細節:
 * 1. httpMetadata 與其他 customMetadata 欄位原樣帶回,只動 alt 這一格。
 * 2. `onlyIf: { etagMatches }`:get 與 put 之間若有人重新上傳同一個 key,
 *    put 會被拒絕(回 null)而不是拿舊 body 蓋掉新檔案 → 回 conflict。
 *
 * body 走 arrayBuffer() 而非 stream:上傳端上限 25MB(見 /api/media/upload),
 * 在 Workers 記憶體預算內;streaming 反而要自行處理長度與重試。
 */
export async function updateFileAlt(
  key: string,
  alt: string,
): Promise<UpdateAltResult> {
  const obj = await getStorage().get(key);
  if (!obj) return { ok: false, reason: "not_found" };

  const normalized = normalizeAlt(alt);
  const customMetadata = { ...(obj.customMetadata ?? {}) };
  if (normalized) customMetadata[ALT_META_KEY] = normalized;
  else delete customMetadata[ALT_META_KEY]; // 空字串 = 清除 alt

  const contentType =
    obj.httpMetadata?.contentType ?? "application/octet-stream";
  const body = await obj.arrayBuffer();

  const put = await getStorage().put(key, body, {
    httpMetadata: obj.httpMetadata ?? { contentType },
    customMetadata,
    onlyIf: { etagMatches: obj.etag },
  });
  if (!put) return { ok: false, reason: "conflict" };
  // 公開頁把媒體庫的替代文字畫在圖上(ext/dx/views/media-dims.ts),存起來的頁面要重算。
  wrote("files", fileScope(key));

  return {
    ok: true,
    file: {
      key,
      size: put.size,
      contentType,
      ...(normalized ? { alt: normalized } : {}),
      // w / h 已經隨 customMetadata 原樣寫回(見上方 spread);回傳的 DTO 也要帶,
      // 否則 admin 端存一次 alt 就會把尺寸從畫面上抹掉。
      ...dimsOf(customMetadata),
      ...locationOf(customMetadata),
    },
  };
}

// ---- 舊檔案:拿掉拍攝地點 ----------------------------------------------------
// 上傳時就處理的規則(withoutHiddenData)管不到先前已經存著的檔案。媒體庫的按鈕一批一批叫
// 這一支(/api/media/clean)。網址不變,只換內容;看過的都留下記號,中斷之後從頭再來也只會
// 略過它們,不會重讀。

/** 一批最多讀幾個檔案、幾個 byte。一次只有一份在記憶體裡。 */
const CLEAN_BATCH_FILES = 12;
const CLEAN_BATCH_BYTES = 30 * 1024 * 1024;

export interface CleanBatch {
  /** 這一批看過幾個檔案(含不必處理的)。 */
  checked: number;
  /** 拿掉了東西的有幾個。 */
  cleaned: number;
  /** 看不懂、照原樣留著的檔案。 */
  unknown: string[];
  /** 接著做要給的游標;null = 全部看完了。 */
  cursor: string | null;
}

/** 游標是 `<這一頁從第幾個開始>:<R2 的游標>`:一頁一百個檔案,一批做不完。壞的當作從頭。 */
function parseCleanCursor(raw: string | null): { offset: number; page: string | undefined } {
  const match = /^(\d{1,4}):([^]*)$/.exec(raw ?? "");
  return match ? { offset: Number(match[1]), page: match[2] || undefined } : { offset: 0, page: undefined };
}

export async function cleanStoredFiles(rawCursor: string | null): Promise<CleanBatch> {
  const { offset, page } = parseCleanCursor(rawCursor);
  const listing = await getStorage().list({ limit: 100, cursor: page, include: ["httpMetadata", "customMetadata"] });
  const batch: CleanBatch = { checked: 0, cleaned: 0, unknown: [], cursor: null };
  let files = 0;
  let bytes = 0;
  let index = offset;
  for (; index < listing.objects.length; index++) {
    const listed = listing.objects[index];
    const known = locationOf(listed.customMetadata).location;
    const contentType = listed.httpMetadata?.contentType ?? "";
    if (known === undefined && mayHideLocation(contentType, listed.key)) {
      if (files >= CLEAN_BATCH_FILES || (files > 0 && bytes + listed.size > CLEAN_BATCH_BYTES)) break;
      files++;
      bytes += listed.size;
      const outcome = await cleanStoredFile(listed.key);
      if (outcome === "cleaned") batch.cleaned++;
      if (outcome === "unknown") batch.unknown.push(listed.key);
    } else if (known === "unknown") {
      batch.unknown.push(listed.key);
    }
    batch.checked++;
  }
  if (index < listing.objects.length) batch.cursor = `${index}:${page ?? ""}`;
  else if (listing.truncated) batch.cursor = `0:${listing.cursor}`;
  if (batch.cleaned > 0) await invalidateStorageIndex();
  return batch;
}

/** 一個檔案。期間被換掉或刪掉(etag 不同)就不動它,也不留記號。 */
async function cleanStoredFile(key: string): Promise<"clean" | "cleaned" | "unknown" | "skipped"> {
  const obj = await getStorage().get(key);
  if (!obj) return "skipped";
  let result: ReturnType<typeof stripFileMetadata> | null = null;
  if (obj.size <= HIDDEN_DATA_MAX_BYTES) result = stripFileMetadata(new Uint8Array(await obj.arrayBuffer()));
  else await obj.body?.cancel();
  // 太大的檔案不讀進來,也就不能重寫一次留記號;每次都會列出來。
  if (!result) return "unknown";
  const location = result.outcome === "unknown" ? "unknown" : "checked";
  const put = await getStorage().put(key, result.bytes, {
    httpMetadata: obj.httpMetadata,
    customMetadata: { ...(obj.customMetadata ?? {}), [LOCATION_META_KEY]: LOCATION_META[location] },
    onlyIf: { etagMatches: obj.etag },
  });
  return put ? result.outcome : "skipped";
}

/** 媒體庫有幾個檔案(清理進度的分母)。每 1000 個一次 list,超過上限回 null。 */
export async function countStoredFiles(maxPages = 20): Promise<number | null> {
  let total = 0;
  let cursor: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const page = await getStorage().list({ cursor, limit: 1000 });
    total += page.objects.length;
    if (!page.truncated) return total;
    cursor = page.cursor;
  }
  return null;
}
