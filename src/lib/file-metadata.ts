// 照片與影片裡「看不見的那些資料」:拍攝地點(GPS)、時間、機型、軟體留下的說明。
// 上傳的檔案任何人都下載得到,所以存進媒體庫之前先拿掉(lib/storage.ts 的 putFile);
// 舊檔案由媒體庫的清理按鈕走同一支。
//
// ── 做法:原地塗掉,不搬動 ─────────────────────────────────────────────────
// 不重新壓縮,也幾乎不改檔案長度:要拿掉的那一段填 0(或改成該格式定義的「空段」),其餘
// 一個 byte 都不動。這些格式到處存著「第幾個 byte 開始是影像」(MP4 的 stco、HEIF 的 iloc、
// 手機 JPEG 的 MPF),刪掉一段就得把每一個位址都改對;填 0 不必。唯一會變短的是影像結束之後
// 的多餘資料,那裡沒有東西會被指到。
//
// ── 先走完,再動手 ─────────────────────────────────────────────────────────
// 整份走完、每一段都看懂了才套用修改。任何一處看不懂(截斷、長度對不上、沒見過的必要區塊)
// 就一個 byte 都不改,回 "unknown",由呼叫端告訴使用者。寧可老實說沒處理,也不把檔案弄壞。
//
// ── 留下什麼 ───────────────────────────────────────────────────────────────
// 影響畫面的都留:方向(Exif 只剩這一格)、色彩描述檔、透明度、動畫、手機 HDR 照片的亮度圖與它的
// 參數。其餘採正面表列:沒列在 KEEP 裡的段落一律拿掉,新的相機廠商區塊不必等人來補名單。
//
// 不處理:GIF(沒有放地點的欄位)、PDF 與壓縮檔裡面包著的照片。

/**
 * clean   —— 看懂了,本來就沒有要拿掉的東西
 * cleaned —— 看懂了,拿掉了
 * unknown —— 看不懂,檔案原封不動
 */
export type MetadataOutcome = "clean" | "cleaned" | "unknown";

export interface MetadataResult {
  outcome: MetadataOutcome;
  /** 要存的 byte。和傳進來的是同一塊記憶體(原地修改),尾巴有多餘資料時比較短。 */
  bytes: Uint8Array<ArrayBuffer>;
}

export type MetadataContainer = "jpeg" | "png" | "webp" | "bmff";

/** 認格式要看幾個 byte。 */
export const CONTAINER_SNIFF_BYTES = 12;

/** 修改與段落數量的上限:刻意做成幾百萬個小段落的檔案不能把 Worker 的記憶體吃光。 */
const MAX_PARTS = 20_000;

/** 看不懂。只在這個檔案裡丟與接。 */
class NotUnderstood extends Error {}

function giveUp(why: string): never {
  throw new NotUnderstood(why);
}

function u16(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}
function u32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function u32le(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
/** 大端序,n 個 byte(0、2、4、8)。超過安全整數就是不可能的位址。 */
function uint(b: Uint8Array, o: number, n: number): number {
  let value = 0;
  for (let i = 0; i < n; i++) value = value * 256 + b[o + i];
  if (!Number.isSafeInteger(value)) giveUp("number too large");
  return value;
}
function tag(b: Uint8Array, o: number): string {
  return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
}
function startsWith(b: Uint8Array, o: number, text: string): boolean {
  if (o + text.length > b.length) return false;
  for (let i = 0; i < text.length; i++) if (b[o + i] !== text.charCodeAt(i)) return false;
  return true;
}
function latin1(text: string): Uint8Array {
  return Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);
}

/** 要做的修改。先記下來,整份走完才套用。 */
class Edits {
  private readonly list: { from: number; to: number; head: Uint8Array | null }[] = [];
  /** 檔案在這裡結束(影像結束之後的多餘資料不留)。 */
  end: number;

  constructor(private readonly bytes: Uint8Array<ArrayBuffer>) {
    this.end = bytes.length;
  }

  /** [from, to) 換成 head,剩下的填 0。 */
  blank(from: number, to: number, head: Uint8Array | null = null): void {
    if (from < 0 || to > this.bytes.length || from + (head?.length ?? 0) > to) giveUp("range out of bounds");
    if (this.list.length >= MAX_PARTS) giveUp("too many parts");
    if (to > from) this.list.push({ from, to, head });
  }

  write(from: number, head: Uint8Array): void {
    this.blank(from, from + head.length, head);
  }

  apply(): MetadataResult {
    const { bytes } = this;
    let changed = this.end < bytes.length;
    for (const { from, to, head } of this.list) {
      const rest = from + (head?.length ?? 0);
      if (!changed) {
        changed = (head?.some((v, i) => bytes[from + i] !== v) ?? false) || bytes.subarray(rest, to).some((v) => v !== 0);
      }
      if (head) bytes.set(head, from);
      bytes.fill(0, rest, to);
    }
    return { outcome: changed ? "cleaned" : "clean", bytes: bytes.subarray(0, this.end) };
  }
}

// ---- Exif:只留方向 --------------------------------------------------------

/** 只有方向一格的 TIFF 有多長。 */
const ORIENTATION_TIFF_BYTES = 26;

/** TIFF 的第一個 IFD 寫的方向(1–8)。沒寫、讀不出來都是 null。 */
function readOrientation(b: Uint8Array, from: number, to: number): number | null {
  if (to - from < 14) return null;
  const little = b[from] === 0x49 && b[from + 1] === 0x49;
  if (!little && !(b[from] === 0x4d && b[from + 1] === 0x4d)) return null;
  const r16 = (o: number) => (little ? b[o] | (b[o + 1] << 8) : u16(b, o));
  const r32 = (o: number) => (little ? u32le(b, o) : u32(b, o));
  if (r16(from + 2) !== 42) return null;
  const ifd = from + r32(from + 4);
  if (ifd + 2 > to) return null;
  const count = r16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > to) return null;
    if (r16(entry) !== 0x0112) continue;
    const value = r16(entry + 2) === 4 ? r32(entry + 8) : r16(entry + 8);
    return value >= 1 && value <= 8 ? value : null;
  }
  return null;
}

function orientationTiff(orientation: number): Uint8Array {
  const out = new Uint8Array(ORIENTATION_TIFF_BYTES);
  // "MM", 42, 第一個 IFD 在 8;一格:0x0112、SHORT、1 個、值;沒有下一個 IFD。
  out.set([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation]);
  return out;
}

// ---- JPEG ------------------------------------------------------------------

const EXIF_HEADER = "Exif\0\0";
const XMP_HEADER = "http://ns.adobe.com/xap/1.0/\0";
const HDR_NAMESPACE = "http://ns.adobe.com/hdr-gain-map/1.0/";
/** APP2 裡影響畫面的:色彩描述檔、多張影像的位置表、ISO 的 HDR 亮度圖參數。 */
const APP2_KEEP = ["ICC_PROFILE\0", "MPF\0", "urn:iso:std:iso:ts:21496:-1\0"];

/** 這個 marker 後面沒有長度與內容(RSTn、TEM)。 */
const standalone = (m: number): boolean => m === 0x01 || (m >= 0xd0 && m <= 0xd7);

/** 從 from 起的一張 JPEG。回傳它結束的位置(EOI 之後),沒有 EOI 就是檔尾。 */
function jpegImage(b: Uint8Array, from: number, edits: Edits): number {
  let o = from + 2;
  for (;;) {
    // marker 之間的多餘 byte 解碼器會跳過;塗掉,免得裡面藏著東西。
    const ff = b.indexOf(0xff, o);
    if (ff < 0) {
      edits.blank(o, b.length);
      return b.length;
    }
    if (ff > o) edits.blank(o, ff);
    let at = ff + 1;
    while (b[at] === 0xff) at++;
    if (at >= b.length) return b.length;
    const marker = b[at];
    if (marker === 0xd9) return at + 1;
    if (marker === 0x00 || marker === 0xd8) giveUp("unexpected marker");
    if (standalone(marker)) {
      o = at + 1;
      continue;
    }
    if (at + 3 > b.length) giveUp("truncated segment");
    const length = u16(b, at + 1);
    const end = at + 1 + length;
    if (length < 2 || end > b.length) giveUp("truncated segment");
    jpegSegment(b, marker, at + 3, end, edits);
    o = marker === 0xda ? scanEnd(b, end) : end;
  }
}

/** 影像資料從 o 起,到下一個真的 marker 為止(FF00 與 RSTn 是資料的一部分)。 */
function scanEnd(b: Uint8Array, o: number): number {
  for (let at = b.indexOf(0xff, o); at >= 0; at = b.indexOf(0xff, at)) {
    let next = at + 1;
    while (b[next] === 0xff) next++;
    if (next >= b.length) return b.length;
    if (b[next] !== 0x00 && !standalone(b[next])) return next - 1;
    at = next + 1;
  }
  return b.length;
}

function jpegSegment(b: Uint8Array, marker: number, from: number, to: number, edits: Edits): void {
  const isApp = marker >= 0xe0 && marker <= 0xef;
  if (!isApp && marker !== 0xfe) return;
  // APP0(JFIF)與 APP14(Adobe:色彩轉換方式,拿掉會變色)。
  if (marker === 0xe0 || marker === 0xee) return;
  if (marker === 0xe2 && APP2_KEEP.some((name) => startsWith(b, from, name))) return;
  if (marker === 0xe1 && startsWith(b, from, EXIF_HEADER)) {
    const orientation = readOrientation(b, from + EXIF_HEADER.length, to);
    if (orientation === null || to - from < EXIF_HEADER.length + ORIENTATION_TIFF_BYTES) edits.blank(from, to);
    else edits.blank(from + EXIF_HEADER.length, to, orientationTiff(orientation));
    return;
  }
  if (marker === 0xe1 && startsWith(b, from, XMP_HEADER)) {
    const start = from + XMP_HEADER.length;
    const packet = hdrXmp(new TextDecoder().decode(b.subarray(start, to)));
    if (packet && packet.length <= to - start) {
      edits.blank(start, to, latin1(packet.padEnd(to - start)));
      return;
    }
  }
  edits.blank(from, to);
}

const HDR_VALUES = ["GainMapMin", "GainMapMax", "Gamma", "OffsetSDR", "OffsetHDR", "HDRCapacityMin", "HDRCapacityMax"];
const NUMBER = "[-+0-9.eE]{1,24}";

/**
 * HDR 照片(Ultra HDR)的亮度圖參數寫在 XMP 裡,整段拿掉照片會變暗。所以只把認得的那幾個數字
 * 抄進一份新的 XMP,原文一個字都不帶。不是 HDR 照片回 null。
 */
function hdrXmp(xml: string): string | null {
  if (!xml.includes(HDR_NAMESPACE)) return null;
  const version = /hdrgm:Version(?:="|>)([0-9.]{1,8})["<]/.exec(xml)?.[1];
  if (!version) return null;
  const attrs = [`hdrgm:Version="${version}"`];
  const lists: string[] = [];
  for (const name of HDR_VALUES) {
    const single = new RegExp(`hdrgm:${name}(?:="|>)\\s*(${NUMBER})\\s*["<]`).exec(xml)?.[1];
    if (single) {
      attrs.push(`hdrgm:${name}="${single}"`);
      continue;
    }
    const seq = new RegExp(`<hdrgm:${name}>\\s*<rdf:Seq>((?:\\s*<rdf:li>${NUMBER}</rdf:li>){1,4})\\s*</rdf:Seq>`).exec(xml)?.[1];
    if (seq) lists.push(`<hdrgm:${name}><rdf:Seq>${seq.replace(/\s+/g, "")}</rdf:Seq></hdrgm:${name}>`);
  }
  const base = /hdrgm:BaseRenditionIsHDR(?:="|>)(True|False)["<]/i.exec(xml)?.[1];
  if (base) attrs.push(`hdrgm:BaseRenditionIsHDR="${base}"`);

  const items: string[] = [];
  for (const [item] of xml.matchAll(/<Container:Item\b[^>]{0,500}>/g)) {
    const semantic = /Item:Semantic="(Primary|GainMap)"/.exec(item)?.[1];
    if (!semantic || items.length >= 4) continue;
    const length = /Item:Length="(\d{1,10})"/.exec(item)?.[1];
    const padding = /Item:Padding="(\d{1,10})"/.exec(item)?.[1];
    items.push(
      `<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="${semantic}" Item:Mime="image/jpeg"` +
        `${length ? ` Item:Length="${length}"` : ""}${padding ? ` Item:Padding="${padding}"` : ""}/></rdf:li>`,
    );
  }
  const directory = items.length > 0 ? `<Container:Directory><rdf:Seq>${items.join("")}</rdf:Seq></Container:Directory>` : "";
  return (
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    `<rdf:Description rdf:about="" xmlns:hdrgm="${HDR_NAMESPACE}"` +
    // 只在用到時才宣告:新的一份要塞得進原來那一段。
    (directory
      ? ' xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/"'
      : "") +
    ` ${attrs.join(" ")}>${lists.join("")}${directory}</rdf:Description></rdf:RDF></x:xmpmeta>`
  );
}

/**
 * 手機照片在第一張後面常接著別的東西:HDR 亮度圖(又一張 JPEG,有自己的 Exif)、動態照片的影片、
 * 廠商的資料。JPEG 逐張走一遍;從第一個不是 JPEG 的東西起都不留 —— 瀏覽器不會顯示它們。
 */
function cleanJpeg(b: Uint8Array, edits: Edits): void {
  let end = jpegImage(b, 0, edits);
  for (;;) {
    let next = end;
    while (next < b.length && b[next] === 0) next++;
    if (!(b[next] === 0xff && b[next + 1] === 0xd8 && b[next + 2] === 0xff)) break;
    try {
      end = jpegImage(b, next, edits);
    } catch (e) {
      if (!(e instanceof NotUnderstood)) throw e;
      break; // 第一張是好的;後面這張讀不懂,就當成多餘的資料
    }
  }
  edits.end = end;
}

// ---- PNG -------------------------------------------------------------------

const PNG_KEEP = new Set([
  "IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "bKGD", "hIST", "pHYs", "sPLT",
  "cICP", "mDCV", "cLLI", "acTL", "fcTL", "fdAT",
]);
/** 拿掉的區塊改叫這個名字:小寫開頭 = 看不懂可以跳過,第二個小寫 = 私人用途。 */
const PNG_VOID = latin1("voId");

let crcTable: Uint32Array | null = null;
function crc32(parts: Uint8Array[], zeros: number): number {
  crcTable ??= Uint32Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c;
  });
  let crc = 0xffffffff;
  for (const part of parts) for (const v of part) crc = crcTable[(crc ^ v) & 0xff] ^ (crc >>> 8);
  for (let i = 0; i < zeros; i++) crc = crcTable[crc & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function u32bytes(value: number): Uint8Array {
  return Uint8Array.of(value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function cleanPng(b: Uint8Array, edits: Edits): void {
  let o = 8;
  while (o < b.length) {
    if (o + 12 > b.length) giveUp("truncated chunk");
    const length = u32(b, o);
    const type = tag(b, o + 4);
    const data = o + 8;
    const end = data + length;
    if (end + 4 > b.length) {
      // 影像資料傳到一半斷掉的檔案:瀏覽器畫得出前半張,後面也沒有別的區塊了。
      if (type === "IDAT" || type === "fdAT") return;
      giveUp("truncated chunk");
    }
    if (type === "IEND") {
      edits.end = end + 4;
      return;
    }
    if (!PNG_KEEP.has(type)) {
      if (!/^[a-z][A-Za-z]{3}$/.test(type)) giveUp(`unknown critical chunk`);
      const orientation = type === "eXIf" ? readOrientation(b, data, end) : null;
      const name = orientation === null ? PNG_VOID : latin1("eXIf");
      const head = orientation === null ? new Uint8Array(0) : orientationTiff(orientation);
      if (head.length > length) giveUp("short eXIf");
      edits.write(o + 4, name);
      edits.blank(data, end, head);
      edits.write(end, u32bytes(crc32([name, head], length - head.length)));
    }
    o = end + 4;
  }
  giveUp("no IEND");
}

// ---- WebP ------------------------------------------------------------------

const WEBP_KEEP = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP"]);

function cleanWebp(b: Uint8Array, edits: Edits): void {
  const size = u32le(b, 4) + 8;
  const limit = Math.min(size, b.length);
  let flags = -1;
  let keepsExif = false;
  let picture = false;
  const walk = (from: number, to: number): void => {
    let o = from;
    while (o + 8 <= to) {
      const type = tag(b, o);
      const data = o + 8;
      const end = data + u32le(b, o + 4);
      picture ||= type === "VP8 " || type === "VP8L" || type === "ANMF";
      if (end > to) {
        if (to === b.length && (type === "VP8 " || type === "VP8L" || type === "ANMF")) return;
        giveUp("truncated chunk");
      }
      if (type === "VP8X" && end > data) flags = data;
      else if (type === "ANMF" && end - data > 16) walk(data + 16, end);
      else if (type === "EXIF") {
        const tiff = startsWith(b, data, EXIF_HEADER) ? data + EXIF_HEADER.length : data;
        const orientation = readOrientation(b, tiff, end);
        if (orientation === null || end - tiff < ORIENTATION_TIFF_BYTES) {
          edits.write(o, latin1("JUNK"));
          edits.blank(data, end);
        } else {
          keepsExif = true;
          edits.blank(tiff, end, orientationTiff(orientation));
        }
      } else if (!WEBP_KEEP.has(type)) {
        edits.write(o, latin1("JUNK"));
        edits.blank(data, end);
      }
      o = end + (end & 1); // 奇數長度補一個 byte
    }
  };
  walk(12, limit);
  if (!picture) giveUp("no picture");
  // 檔頭的旗標:0x04 = 有 XMP,0x08 = 有 Exif。說有而沒有,嚴格的讀取程式會抱怨。
  if (flags >= 0) edits.write(flags, Uint8Array.of(b[flags] & ~(keepsExif ? 0x04 : 0x0c)));
  edits.end = limit;
}

// ---- ISO BMFF:AVIF、HEIC、MP4、MOV -----------------------------------------

interface Box {
  type: string;
  start: number;
  /** 內容從這裡開始(標頭之後)。 */
  data: number;
  end: number;
}

function boxes(b: Uint8Array, from: number, to: number, allowCutMdat = false): Box[] {
  const list: Box[] = [];
  let o = from;
  while (o + 8 <= to) {
    let size = u32(b, o);
    const type = tag(b, o + 4);
    let data = o + 8;
    if (size === 1) {
      if (o + 16 > to) giveUp("truncated box");
      size = uint(b, o + 8, 8);
      data = o + 16;
    } else if (size === 0) {
      size = to - o;
    }
    let end = o + size;
    if (end < data) giveUp("bad box size");
    if (end > to) {
      if (!allowCutMdat || type !== "mdat") giveUp("truncated box");
      end = to;
    }
    if (list.length >= MAX_PARTS) giveUp("too many boxes");
    list.push({ type, start: o, data, end });
    o = end;
  }
  return list;
}

const FREE = latin1("free");

/** 整個 box 變成格式定義的「空白」box:長度不變,誰的位址都不會跑掉。 */
function freeBox(edits: Edits, box: Box): void {
  edits.write(box.start + 4, FREE);
  edits.blank(box.data, box.end);
}

function cleanBmff(b: Uint8Array, edits: Edits): void {
  const top = boxes(b, 0, b.length, true);
  // Canon 的 RAW(CR3)借用同一種外殼,解讀影像的參數就放在我們會塗掉的地方。
  if (startsWith(b, 8, "crx ")) giveUp("camera raw");
  const media = top.filter((box) => box.type === "mdat");
  let understood = false;
  const fragmented = top.some((box) => box.type === "moof");
  for (const box of top) {
    if (box.type === "moov") {
      cleanMovie(b, box, media, fragmented, edits);
      understood = true;
    } else if (box.type === "meta") {
      const children = metaChildren(b, box);
      const handler = children.find((c) => c.type === "hdlr");
      if (handler && handler.data + 12 <= handler.end && tag(b, handler.data + 8) === "pict") {
        cleanItems(b, box, children, edits);
        understood = true;
      } else {
        freeBox(edits, box);
      }
    } else if (box.type === "uuid" || box.type === "udta") {
      freeBox(edits, box);
    } else if (box.type === "free" || box.type === "skip") {
      edits.blank(box.data, box.end); // 剪輯軟體會把舊的目錄留在這裡
    }
  }
  if (!understood) giveUp("no movie or picture");
}

/** meta 的內容在 ISO 裡先有 4 byte 的版本,在 QuickTime 裡直接就是第一個 box(hdlr)。 */
function metaChildren(b: Uint8Array, meta: Box): Box[] {
  return boxes(b, tag(b, meta.data + 4) === "hdlr" ? meta.data : meta.data + 4, meta.end);
}

// -- 影片 --

/** trak/udta 裡跟播放有關的:音量校正、軌道用途。 */
const TRACK_UDTA_KEEP = new Set(["ludt", "kind", "strk"]);
/** 只有聲音的檔案:歌名與封面是給人看的,留著;只拿掉地點。 */
const LOCATION_ATOMS = new Set(["\u00a9xyz", "loci"]);

function handlerOf(b: Uint8Array, trak: Box): string {
  const mdia = boxes(b, trak.data, trak.end).find((c) => c.type === "mdia");
  const hdlr = mdia && boxes(b, mdia.data, mdia.end).find((c) => c.type === "hdlr");
  return hdlr && hdlr.data + 12 <= hdlr.end ? tag(b, hdlr.data + 8) : "";
}

function cleanMovie(b: Uint8Array, moov: Box, media: Box[], fragmented: boolean, edits: Edits): void {
  const children = boxes(b, moov.data, moov.end);
  if (children.some((c) => c.type === "cmov")) giveUp("compressed movie header");
  const tracks = children.filter((c) => c.type === "trak");
  if (tracks.length > 100) giveUp("too many tracks");
  const handlers = tracks.map((trak) => handlerOf(b, trak));
  const audioOnly = handlers.includes("soun") && !handlers.includes("vide");
  for (const box of children) {
    if (box.type === "udta" && audioOnly) {
      for (const child of udtaChildren(b, box)) if (LOCATION_ATOMS.has(child.type)) freeBox(edits, child);
    } else if (box.type === "udta" || box.type === "uuid" || (box.type === "meta" && !audioOnly)) {
      freeBox(edits, box);
    } else if (box.type === "free" || box.type === "skip") {
      edits.blank(box.data, box.end);
    }
  }
  tracks.forEach((trak, i) => {
    if (handlers[i] === "meta") {
      // 跟著影片走的感測器資料(運動相機每秒記一次位置)。軌道與它的內容都不留。
      if (fragmented) giveUp("fragmented metadata track");
      blankSamples(b, trak, media, edits);
      freeBox(edits, trak);
      return;
    }
    for (const box of boxes(b, trak.data, trak.end)) {
      if (box.type === "meta") freeBox(edits, box);
      if (box.type !== "udta") continue;
      for (const child of udtaChildren(b, box)) if (!TRACK_UDTA_KEEP.has(child.type)) freeBox(edits, child);
    }
  });
}

/** QuickTime 的 udta 可以用 4 個 0 收尾,不是一個 box。 */
function udtaChildren(b: Uint8Array, udta: Box): Box[] {
  const terminated = udta.end - udta.data >= 4 && u32(b, udta.end - 4) === 0;
  try {
    return boxes(b, udta.data, udta.end);
  } catch (e) {
    if (!terminated || !(e instanceof NotUnderstood)) throw e;
    return boxes(b, udta.data, udta.end - 4);
  }
}

function blankSamples(b: Uint8Array, trak: Box, media: Box[], edits: Edits): void {
  const child = (box: Box | undefined, type: string): Box | undefined =>
    box && boxes(b, box.data, box.end).find((c) => c.type === type);
  const stbl = child(child(child(trak, "mdia"), "minf"), "stbl");
  if (!stbl) return giveUp("no sample table");
  const tables = new Map(boxes(b, stbl.data, stbl.end).map((c) => [c.type, c]));
  const need = (type: string, bytes: number): Box => {
    const box = tables.get(type);
    if (!box || box.end - box.data < bytes) return giveUp("bad sample table");
    return box;
  };
  const stsz = need("stsz", 12);
  const fixed = u32(b, stsz.data + 4);
  const samples = u32(b, stsz.data + 8);
  if (fixed === 0 && stsz.data + 12 + samples * 4 > stsz.end) giveUp("bad sample sizes");
  const stsc = need("stsc", 8);
  const runs = u32(b, stsc.data + 4);
  if (stsc.data + 8 + runs * 12 > stsc.end) giveUp("bad chunk map");
  const wide = !tables.has("stco");
  const offsets = need(wide ? "co64" : "stco", 8);
  const chunks = u32(b, offsets.data + 4);
  const width = wide ? 8 : 4;
  if (offsets.data + 8 + chunks * width > offsets.end) giveUp("bad chunk offsets");

  let sample = 0;
  let run = 0;
  for (let chunk = 1; chunk <= chunks && sample < samples; chunk++) {
    while (run + 1 < runs && u32(b, stsc.data + 8 + (run + 1) * 12) <= chunk) run++;
    const perChunk = runs > 0 ? u32(b, stsc.data + 8 + run * 12 + 4) : 0;
    const last = Math.min(samples, sample + perChunk);
    let size = 0;
    if (fixed > 0) size = (last - sample) * fixed;
    else for (let i = sample; i < last; i++) size += u32(b, stsz.data + 12 + i * 4);
    sample = last;
    const at = uint(b, offsets.data + 8 + (chunk - 1) * width, width);
    if (!media.some((box) => at >= box.data && at + size <= box.end)) giveUp("samples outside the media data");
    edits.blank(at, at + size);
  }
}

// -- 圖片(AVIF、HEIC)--

interface Extent {
  from: number;
  to: number;
}

function cleanItems(b: Uint8Array, meta: Box, children: Box[], edits: Edits): void {
  const find = (type: string): Box | undefined => children.find((c) => c.type === type);
  for (const box of children) if (box.type === "uuid" || box.type === "udta") freeBox(edits, box);
  const iinf = find("iinf");
  const iloc = find("iloc");
  if (!iinf || !iloc) return giveUp("no item tables");

  const kinds = new Map<number, string>();
  const countBytes = b[iinf.data] === 0 ? 2 : 4;
  for (const infe of boxes(b, iinf.data + 4 + countBytes, iinf.end)) {
    if (infe.type !== "infe" || infe.end - infe.data < 12) continue;
    const version = b[infe.data];
    if (version < 2) giveUp("old item list");
    else if (version === 2) kinds.set(u16(b, infe.data + 4), tag(b, infe.data + 8));
    else kinds.set(u32(b, infe.data + 4), tag(b, infe.data + 10));
  }

  const isMetadata = (id: number): boolean => ["Exif", "mime", "uri "].includes(kinds.get(id) ?? "");
  const located = itemExtents(b, iloc, find("idat"), isMetadata);
  const drop = located.filter((item) => isMetadata(item.id));
  if (drop.length > 64) giveUp("too many metadata items");
  const keep = located.filter((item) => !isMetadata(item.id)).flatMap((item) => item.extents);
  const inIdat = (extent: Extent): boolean => {
    const idat = find("idat");
    return idat !== undefined && extent.from >= idat.data && extent.to <= idat.end;
  };
  for (const { id, extents } of drop) {
    for (const extent of extents) {
      if (extent.from < meta.end && extent.to > meta.start && !inIdat(extent)) giveUp("metadata overlaps the index");
      if (keep.some((k) => k.from < extent.to && k.to > extent.from)) giveUp("metadata overlaps the picture");
    }
    if (kinds.get(id) === "Exif" && extents.length === 1 && extents[0].to - extents[0].from >= 4 + ORIENTATION_TIFF_BYTES) {
      // 前 4 byte 說 TIFF 從哪裡開始。留一份合法的(沒寫方向就寫 1),讀取程式才不會嫌壞掉。
      const { from, to } = extents[0];
      const tiff = Math.min(to, from + 4 + u32(b, from));
      edits.blank(from, to, Uint8Array.of(0, 0, 0, 0, ...orientationTiff(readOrientation(b, tiff, to) ?? 1)));
    } else {
      for (const { from, to } of extents) edits.blank(from, to);
    }
  }
}

function itemExtents(
  b: Uint8Array,
  iloc: Box,
  idat: Box | undefined,
  mustLocate: (id: number) => boolean,
): { id: number; extents: Extent[] }[] {
  const version = b[iloc.data];
  if (version > 2 || iloc.end - iloc.data < 8) giveUp("item location version");
  const sizes = u16(b, iloc.data + 4);
  const offsetSize = sizes >> 12;
  const lengthSize = (sizes >> 8) & 15;
  const baseSize = (sizes >> 4) & 15;
  const indexSize = version > 0 ? sizes & 15 : 0;
  if ([offsetSize, lengthSize, baseSize, indexSize].some((n) => n !== 0 && n !== 4 && n !== 8)) giveUp("item location sizes");
  const wide = version === 2;
  let o = iloc.data + 6;
  const read = (n: number): number => {
    if (o + n > iloc.end) giveUp("truncated item locations");
    o += n;
    return uint(b, o - n, n);
  };
  const count = read(wide ? 4 : 2);
  const items: { id: number; extents: Extent[] }[] = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    const id = read(wide ? 4 : 2);
    const method = version > 0 ? read(2) & 15 : 0;
    const reference = read(2);
    const base = read(baseSize);
    const extents: Extent[] = [];
    for (let n = read(2); n > 0; n--) {
      if (++total > MAX_PARTS) giveUp("too many extents");
      read(indexSize);
      const offset = read(offsetSize);
      const length = read(lengthSize);
      const start = method === 1 ? (idat?.data ?? giveUp("no idat")) : 0;
      const from = start + base + offset;
      if (mustLocate(id) && (method > 1 || reference !== 0 || length === 0 || from + length > b.length)) {
        giveUp("metadata item cannot be located");
      }
      if (method <= 1) extents.push({ from, to: from + length });
    }
    items.push({ id, extents });
  }
  return items;
}

// ---- 入口 ------------------------------------------------------------------

const BMFF_FIRST_BOXES = new Set(["ftyp", "moov", "mdat", "wide", "free", "skip", "pnot"]);

/** 檔頭是哪一種。只看 byte,不看副檔名與 Content-Type(兩者都是別人說的)。 */
export function sniffMetadataContainer(b: Uint8Array): MetadataContainer | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (startsWith(b, 0, "\x89PNG\r\n\x1a\n")) return "png";
  if (startsWith(b, 0, "RIFF") && startsWith(b, 8, "WEBP")) return "webp";
  if (b.length >= 8 && BMFF_FIRST_BOXES.has(tag(b, 4))) return "bmff";
  return null;
}

/**
 * 拿掉一個檔案裡看不見的資料。**原地修改** bytes(呼叫端要給自己的那一份)。不認得的格式與看不懂的
 * 檔案回 "unknown",byte 沒有動過。永不 throw。
 */
export function stripFileMetadata(bytes: Uint8Array<ArrayBuffer>): MetadataResult {
  const container = sniffMetadataContainer(bytes);
  if (container === null) return { outcome: "unknown", bytes };
  const edits = new Edits(bytes);
  try {
    if (container === "jpeg") cleanJpeg(bytes, edits);
    else if (container === "png") cleanPng(bytes, edits);
    else if (container === "webp") cleanWebp(bytes, edits);
    else cleanBmff(bytes, edits);
  } catch (e) {
    // 走到一半才發現看不懂:修改還沒套用,檔案是原來的樣子。
    if (!(e instanceof NotUnderstood)) console.error("[file-metadata] unexpected failure", e);
    return { outcome: "unknown", bytes };
  }
  return edits.apply();
}
