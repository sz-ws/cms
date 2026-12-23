import {
  EXPORT_FORMAT,
  RESTORE_BATCH_BYTES,
  RESTORE_BATCH_ENTRIES,
  RESTORE_ENTRY_BYTES,
  type RestoreResult,
  type RestoreSkip,
} from "./content-format";

// 在瀏覽器裡讀匯出檔(格式見 content-export.ts 檔頭),切成小批送去 /api/export/restore。檔案一行一行讀,
// 不整份放進記憶體。純函式,沒有 React 也沒有伺服器相依。

export type FileRefusal =
  /** 第一行不是匯出檔的開頭。 */
  | "not_export"
  /** 是匯出檔,但格式版本不是這個網站認得的。 */
  | "version"
  /** 沒有 "end" 那一行:下載沒完成。 */
  | "cut_off"
  /** 筆數跟 "end" 說的對不上,或 "end" 後面還有東西。 */
  | "damaged";

export interface ExportFile {
  ok: true;
  entries: number;
  exportedAt: number | null;
  /** 讀不懂的行。 */
  unreadable: number[];
  /** 匯出時就只裝了一部分(大網站);帶著這些參數可以下載接下去的部分。 */
  next: { type?: string; after: string; mediaCursor?: string } | null;
}

interface Line {
  number: number;
  text: string;
}

/** 逐行讀,略過空行。行號從 1 起算。 */
export async function* fileLines(file: Blob): AsyncGenerator<Line> {
  const reader = file.stream().getReader();
  const decoder = new TextDecoder();
  let number = 0;
  // 還沒看到換行的那一段;用陣列接,一行很長時不必每一塊都重接一次字串。
  let pending: string[] = [];
  const line = (tail: string): Line => {
    const text = [...pending, tail].join("").replace(/\r$/, "");
    pending = [];
    return { number: ++number, text };
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const parts = (done ? decoder.decode() : decoder.decode(value, { stream: true })).split("\n");
      for (const part of parts.slice(0, -1)) {
        const next = line(part);
        if (next.text.trim()) yield next;
      }
      pending.push(parts[parts.length - 1]!);
      if (done) break;
    }
    const last = line("");
    if (last.text.trim()) yield last;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function parseRecord(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
const string = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

const tooBig = (text: string) =>
  text.length > RESTORE_ENTRY_BYTES || (text.length * 3 > RESTORE_ENTRY_BYTES && new TextEncoder().encode(text).length > RESTORE_ENTRY_BYTES);

/** 先看整份檔案能不能用,什麼都還沒送出去。 */
export async function inspectExport(file: Blob): Promise<ExportFile | { ok: false; reason: FileRefusal; format?: string }> {
  let meta: Record<string, unknown> | undefined;
  let end: Record<string, unknown> | undefined;
  let entries = 0;
  const unreadable: number[] = [];
  for await (const { number, text } of fileLines(file)) {
    if (end) return { ok: false, reason: "damaged" };
    const record = parseRecord(text);
    if (!meta) {
      const format = record?.kind === "meta" ? string(record.format) : undefined;
      if (!record || !format?.startsWith("szws-cms-export/")) return { ok: false, reason: "not_export" };
      if (format !== EXPORT_FORMAT) return { ok: false, reason: "version", format };
      meta = record;
    } else if (!record || typeof record.kind !== "string" || (record.kind === "entry" && tooBig(text))) {
      unreadable.push(number);
    } else if (record.kind === "entry") {
      entries++;
    } else if (record.kind === "end") {
      end = record;
    }
  }
  if (!meta) return { ok: false, reason: "not_export" };
  if (!end) return { ok: false, reason: "cut_off" };
  // 少掉的筆數只能是讀不懂的那幾行;其他的少或多都表示檔案被動過。
  const missing = Number(object(end.counts).entries) - entries;
  if (!(missing >= 0 && missing <= unreadable.length)) return { ok: false, reason: "damaged" };

  const resume = object(end.resume);
  const after = object(end.truncated).entries === true ? string(resume.after) : undefined;
  const type = string(object(meta.filter).type);
  const mediaCursor = string(resume.mediaCursor);
  return {
    ok: true,
    entries,
    exportedAt: typeof meta.exportedAt === "number" ? meta.exportedAt : null,
    unreadable,
    next: after ? { after, ...(type ? { type } : {}), ...(mediaCursor ? { mediaCursor } : {}) } : null,
  };
}

export interface RestoreBatch {
  lines: number[];
  /** 請求的 body。entry 用檔案裡的原文拼進去,不重新序列化。 */
  body: string;
}

/** 檔案裡的 entry,切成 /api/export/restore 收得下的批。 */
export async function* restoreBatches(
  file: Blob,
  opts: { write: boolean; overwrite: boolean },
): AsyncGenerator<RestoreBatch> {
  let batch: Line[] = [];
  let bytes = 0;
  const flush = (): RestoreBatch => {
    const body = `{"format":${JSON.stringify(EXPORT_FORMAT)},"write":${opts.write},"overwrite":${opts.overwrite},"entries":[${batch.map((l) => l.text).join(",")}]}`;
    const lines = batch.map((l) => l.number);
    batch = [];
    bytes = 0;
    return { lines, body };
  };
  for await (const line of fileLines(file)) {
    if (parseRecord(line.text)?.kind !== "entry" || tooBig(line.text)) continue;
    const size = new TextEncoder().encode(line.text).length;
    if (batch.length > 0 && (batch.length === RESTORE_BATCH_ENTRIES || bytes + size > RESTORE_BATCH_BYTES)) yield flush();
    batch.push(line);
    bytes += size;
  }
  if (batch.length > 0) yield flush();
}

export interface RestoreProblem {
  line: number;
  type: string | null;
  name: string | null;
  reason: RestoreSkip;
  detail?: string;
}

export interface RestoreTally {
  /** 看過幾筆。 */
  seen: number;
  new: number;
  same: number;
  differs: number;
  skipped: number;
  /** 排程時間已過、寫進去就會發佈的。 */
  due: number;
  created: number;
  replaced: number;
  /** 不一樣而維持原樣的(沒有要覆寫,或剛好有人正在改)。 */
  kept: number;
  /** 不能還原的,最多列 PROBLEMS_KEPT 筆(總數看 skipped)。 */
  problems: RestoreProblem[];
}

export const PROBLEMS_KEPT = 200;
/** 有東西讓出網址之後,最多再看幾遍。 */
const MAX_PASSES = 5;

const EMPTY: RestoreTally = { seen: 0, new: 0, same: 0, differs: 0, skipped: 0, due: 0, created: 0, replaced: 0, kept: 0, problems: [] };

async function onePass(
  file: Blob,
  opts: { write: boolean; overwrite: boolean },
  send: (body: string) => Promise<RestoreResult[]>,
  onProgress: (tally: RestoreTally) => void,
): Promise<RestoreTally> {
  let tally = EMPTY;
  for await (const { lines, body } of restoreBatches(file, opts)) {
    const results = await send(body);
    if (results.length !== lines.length) throw new Error("restore: unexpected answer");
    const next = { ...tally, seen: tally.seen + results.length, problems: [...tally.problems] };
    results.forEach((r, i) => {
      next[r.outcome]++;
      if (r.due) next.due++;
      if (r.written) next[r.outcome === "new" ? "created" : "replaced"]++;
      else if (r.outcome === "differs") next.kept++;
      if (r.outcome === "skipped" && next.problems.length < PROBLEMS_KEPT) {
        next.problems.push({ line: lines[i]!, type: r.type, name: r.slug || r.id, reason: r.reason ?? "invalid", ...(r.detail ? { detail: r.detail } : {}) });
      }
    });
    tally = next;
    onProgress(tally);
  }
  return tally;
}

/**
 * 整份檔案跑一遍。寫入時,被佔住的網址可能在同一次還原裡才讓出來(原本佔著它的那一筆換回了舊網址),
 * 所以還有這種的、而且這一遍有寫進東西,就再看一遍:跑完之後再跑一次,什麼都不會再變。
 */
export async function runRestore(
  file: Blob,
  opts: { write: boolean; overwrite: boolean },
  send: (body: string) => Promise<RestoreResult[]>,
  onProgress: (tally: RestoreTally) => void = () => {},
): Promise<RestoreTally> {
  let tally = await onePass(file, opts, send, onProgress);
  for (let pass = 1; pass < MAX_PASSES && opts.write && tally.replaced > 0; pass++) {
    if (!tally.problems.some((p) => p.reason === "address_taken" || p.reason === "translation_taken")) break;
    const { created, replaced } = tally;
    const again = await onePass(file, opts, send, () => {});
    tally = { ...again, created: created + again.created, replaced: replaced + again.replaced };
    if (again.created + again.replaced === 0) break;
  }
  return tally;
}
