import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { getMessages } from "@/lib/i18n/index";
import type { Locale } from "@/lib/i18n/index";
import { contents } from "@/lib/schema";
import { agentWriteScope } from "@/lib/write-origin";
import type { AgentToolRisk, AgentToolSubject } from "../agent-tools";
import type { ContentEntry } from "../capabilities";
import {
  AGENT_PREVIEW_MAX_LABEL,
  AGENT_PREVIEW_MAX_LINES,
  previewPair,
  previewText,
  type AgentPreview,
  type AgentPreviewLine,
} from "../agent-preview";
import type { DeclarativeContentType, DeclarativeField } from "./manifest";
import { checkContent, type ContentProblem } from "./content-checks";
import { richtextChangeLines, type RichtextStep } from "./fields/richtext-edit";
import { richtextImageSrc, toDoc } from "./fields/richtext-schema";
import {
  RANGE_DEFAULT_COUNT,
  dataWithMarkdown,
  linkOrigin,
  richtextRange,
  type DroppedLink,
  type RichtextRange,
} from "./richtext-fields";
import { readTogether } from "./read-together";
import { displayValue, fieldLabel, pickTitleField } from "./views/field-utils";

// 內容工具共用的三件事:一筆內容讀出來給模型看的樣子、寫入之後回什麼、這次寫入訪客看不看得到。

/** 一筆內容給人認的名字(規則同列表頁與關聯選擇器)。 */
export function entryTitle(ct: DeclarativeContentType, entry: Pick<ContentEntry, "id" | "slug" | "data">): string {
  const field = pickTitleField(ct.fields, ct.slugField);
  return (field ? displayValue(field, entry.data[field.key]) : "").trim() || entry.slug || entry.id;
}

/** AgentTool.subject 的內容版:哪一筆、現在是哪一版。不在了就沒有版本可報。 */
export function entrySubject(ct: DeclarativeContentType, entry: ContentEntry | null | undefined): AgentToolSubject {
  return entry
    ? { title: entryTitle(ct, entry), entry: { type: entry.type, id: entry.id }, versions: { [entry.id]: entry.updatedAt } }
    : {};
}

// ── 讀 ──────────────────────────────────────────────────────────────────────

export interface EntryReadOptions {
  /** 只要這幾個欄位;省略 = 全部。 */
  fields?: readonly string[];
  format?: "markdown" | "json";
  blocks?: { field?: string; from: number; count?: number };
}

const richtextKeys = (ct: DeclarativeContentType) =>
  ct.fields.filter((f) => f.type === "richtext").map((f) => f.key);

/**
 * get 的結果。預設 richtext 是 Markdown;format "json" 是存起來的原樣(1.x 的形狀,現有的 MCP
 * 用戶端照舊)。給 blocks 就只回那一段內文,位置跟 edit_text 的 index 一樣。
 */
export function readEntry(
  ct: DeclarativeContentType,
  entry: ContentEntry,
  options: EntryReadOptions,
): ContentEntry | (Omit<ContentEntry, "data"> & { textBlocks?: Record<string, number> }) | (Pick<ContentEntry, "id" | "slug" | "status" | "updatedAt"> & RichtextRange) {
  const format = options.format ?? "markdown";
  if (options.blocks) {
    const keys = richtextKeys(ct);
    const field = options.blocks.field ?? (keys.length === 1 ? keys[0]! : undefined);
    if (!field || !keys.includes(field)) {
      throw new Error(
        keys.length === 0
          ? "blocks: this content type has no rich text field"
          : `blocks.field: say which rich text field: ${keys.join(", ")}`,
      );
    }
    const { id, slug, status, updatedAt } = entry;
    return { id, slug, status, updatedAt, ...richtextRange(field, entry.data[field], options.blocks, format) };
  }
  const { data, ...row } = entry;
  const picked = options.fields
    ? Object.fromEntries(options.fields.flatMap((key) => (Object.hasOwn(data, key) ? [[key, data[key]]] : [])))
    : data;
  if (format === "json") return { ...row, data: picked };
  const textBlocks = Object.fromEntries(
    richtextKeys(ct).flatMap((key) => (picked[key] === undefined ? [] : [[key, (toDoc(picked[key]).content ?? []).length]])),
  );
  return {
    ...row,
    ...(Object.keys(textBlocks).length > 0 ? { textBlocks } : {}),
    data: dataWithMarkdown(ct.fields, picked),
  };
}

/** get 說明裡關於內文的那幾句。 */
export const READ_NOTE =
  "Rich text comes back as Markdown; `textBlocks` says how many blocks each rich text field has. " +
  "Give `fields` to read only some fields. For a long text, read part of it: " +
  `blocks: { from: 0 } returns up to ${RANGE_DEFAULT_COUNT} blocks with their \`index\` (the one edit_text takes), and \`next\` is where to continue. ` +
  'format: "json" returns rich text as the stored Tiptap document. ';

// ── 寫完回什麼 ──────────────────────────────────────────────────────────────

export interface WriteWarning {
  kind: ContentProblem["kind"] | "link_removed";
  field: string;
  block?: number;
  message: string;
}

export interface WriteResult {
  id: string;
  slug: string | null;
  status: "draft" | "published";
  updatedAt: number;
  adminUrl: string | null;
  warnings: WriteWarning[];
  /** 這次留下的版本;版本紀錄關著就沒有。 */
  revisionId?: string;
}

/** 一次寫入最多列幾個警告(其餘用 core.site.worklist 看)。 */
const WARNINGS_MAX = 12;
/** 一次寫入最多問幾張圖的替代文字。 */
const WRITE_MAX_IMAGES = 10;

export function removedLinkWarnings(dropped: readonly DroppedLink[]): WriteWarning[] {
  return dropped.map(({ field, href }) => ({
    kind: "link_removed",
    field,
    message: `The link to "${href}" was removed and its words were kept: links must start with https://, http:// or mailto:.`,
  }));
}

/** 後台編輯頁的網址;沒設網站網址時是站內路徑。 */
export async function entryAdminUrl(editPath: string | null, id: string): Promise<string | null> {
  if (!editPath) return null;
  return `${(await linkOrigin()) ?? ""}${editPath}?id=${encodeURIComponent(id)}`;
}

/** 每一筆(同一種內容)值得處理的問題,一起查。檢查失敗絕不連累已經成立的寫入。 */
export async function contentWarnings(
  ct: DeclarativeContentType,
  entries: readonly ContentEntry[],
  maxImages: number,
): Promise<Map<string, WriteWarning[]>> {
  try {
    const problems = await checkContent(entries.map((entry) => ({ fields: ct.fields, data: entry.data })), { maxImages });
    // subject 已經寫在 message 裡,不必再給模型一次。
    const warning = ({ kind, field, block, message }: ContentProblem): WriteWarning => ({
      kind,
      field,
      ...(block === undefined ? {} : { block }),
      message,
    });
    return new Map(entries.map((entry, i) => [entry.id, (problems[i] ?? []).map(warning)]));
  } catch (error) {
    console.error("[agent-entry] content checks failed", error);
    return new Map();
  }
}

/**
 * 寫入工具的結果:不回整筆(模型剛寫過),只回它接下來用得到的,加上值得處理的問題。
 */
export async function writeResult(
  ct: DeclarativeContentType,
  editPath: string | null,
  entry: ContentEntry,
  dropped: readonly DroppedLink[] = [],
): Promise<WriteResult> {
  const [adminUrl, problems] = await Promise.all([
    entryAdminUrl(editPath, entry.id),
    contentWarnings(ct, [entry], WRITE_MAX_IMAGES),
  ]);
  // 取第一筆:provider 先留版本才派送 hook,hook 若又寫了別的內容,排在後面。
  const captured = agentWriteScope()?.revisions[0];
  return {
    id: entry.id,
    ...(captured ? { revisionId: captured.id } : {}),
    slug: entry.slug,
    status: entry.status,
    updatedAt: entry.updatedAt,
    adminUrl,
    warnings: [...removedLinkWarnings(dropped), ...(problems.get(entry.id) ?? [])].slice(0, WARNINGS_MAX),
  };
}

// ── 影響 ────────────────────────────────────────────────────────────────────

/**
 * 改這幾筆內容訪客看不看得到:現在是已發佈、這次要發佈、或排了發佈時間(時間到會自己上線,
 * 不會再問人)→ live;都不是 → draft。讀現在的資料,不看模型怎麼說。
 */
export async function entriesRisk(typeKey: string, ids: readonly string[], publishing: boolean): Promise<AgentToolRisk> {
  if (publishing) return "live";
  if (ids.length === 0) return "draft";
  return (await readTogether(`visible:${typeKey}`, ids, (all) => visibleAmong(typeKey, all))).size > 0 ? "live" : "draft";
}

/** 這幾筆裡,訪客看得到、或排了時間會自己上線的那幾筆。 */
async function visibleAmong(typeKey: string, ids: readonly string[]): Promise<Map<string, true>> {
  const rows = await db()
    .select({ id: contents.id })
    .from(contents)
    .where(
      and(
        // json_each:併起來的 id 可能超過 D1 一句 100 個參數的上限。`+type`:照 id 找,不然 SQLite 會讀完整個型別。
        sql`${contents.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
        sql`+${contents.type} = ${typeKey}`,
        or(eq(contents.status, "published"), isNotNull(contents.publishAt)),
      ),
    );
  return new Map(rows.map(({ id }) => [id, true]));
}

/**
 * 這次寫入會不會讓內容上線:status 說要發佈,或 data 裡有這兩個字。插件的欄位可以剛好叫 status 或
 * publishAt,而 provider 會拿它當發佈狀態與發佈時間。
 */
export function publishes(args: { data?: Record<string, unknown>; status?: string }): boolean {
  const { status, publishAt } = args.data ?? {};
  return args.status === "published" || status === "published" || (publishAt !== undefined && publishAt !== null);
}

// ── 預覽 ────────────────────────────────────────────────────────────────────

export const headingLine = (text: string): AgentPreviewLine => ({ change: "kept", text: previewText(text), heading: true });

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);

/** 同一段開頭與結尾不算改動,中間的才是。 */
function richtextSteps(before: unknown, after: unknown): RichtextStep[] {
  const old = toDoc(before).content ?? [];
  const next = toDoc(after).content ?? [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  let start = 0;
  while (start < old.length && start < next.length && same(old[start], next[start])) start++;
  let end = 0;
  while (end < old.length - start && end < next.length - start && same(old[old.length - 1 - end], next[next.length - 1 - end])) end++;
  return [
    ...old.slice(0, start).map((node): RichtextStep => ({ change: "kept", node })),
    ...old.slice(start, old.length - end).map((node): RichtextStep => ({ change: "removed", node })),
    ...next.slice(start, next.length - end).map((node): RichtextStep => ({ change: "added", node })),
    ...old.slice(old.length - end).map((node): RichtextStep => ({ change: "kept", node })),
  ];
}

/** 預覽的字怎麼寫。 */
export interface PreviewWords {
  locale: Locale;
  /** 關聯欄位指到的那幾筆:id → 標題。查不到的照樣顯示 id。 */
  names?: ReadonlyMap<string, string>;
}

function plainValue(field: DeclarativeField, value: unknown, { locale, names }: PreviewWords): string {
  if (field.type === "group" || field.type === "repeater" || field.type === "blocks") return JSON.stringify(value);
  if (typeof value === "boolean") return locale === "zh-Hant" ? (value ? "是" : "否") : value ? "Yes" : "No";
  if (field.type === "relation" || field.type === "relations") {
    const ids = (Array.isArray(value) ? value : [value]).map(String);
    return ids.map((id) => names?.get(id) ?? id).join(locale === "zh-Hant" ? "、" : ", ");
  }
  if (Array.isArray(value)) return value.join(", ");
  return displayValue(field, value);
}

const clipLabel = (label: string): string => previewText(label).slice(0, AGENT_PREVIEW_MAX_LABEL);

/** 一行改動,帶著它是哪個欄位。 */
export function valueLine(change: "added" | "removed", label: string, text: string) {
  return { change, label: clipLabel(label), text: previewText(text) };
}

/** 同一格的前後兩行。null = 那一邊是空的,不寫。 */
export function changedLines(label: string, before: string | null, after: string | null): AgentPreviewLine[] {
  if (before === null || after === null) {
    return [...(before === null ? [] : [valueLine("removed", label, before)]), ...(after === null ? [] : [valueLine("added", label, after)])];
  }
  const [removed, added] = previewPair(before, after);
  return [
    { change: "removed", label: clipLabel(label), text: removed },
    { change: "added", label: clipLabel(label), text: added },
  ];
}

function fieldLines(field: DeclarativeField, old: unknown, value: unknown, words: PreviewWords): AgentPreviewLine[] {
  if (field.type !== "media") {
    const text = (v: unknown) => (isEmpty(v) ? null : plainValue(field, v, words));
    return changedLines(fieldLabel(field, words.locale), text(old), text(value));
  }
  return [...(isEmpty(old) ? [] : [fieldLine("removed", field, old, words)]), ...(isEmpty(value) ? [] : [fieldLine("added", field, value, words)])];
}

function fieldLine(change: "added" | "removed", field: DeclarativeField, value: unknown, words: PreviewWords): AgentPreviewLine {
  const image = field.type === "media" ? richtextImageSrc(value) : null;
  // 圖片本身就看得到,不必再寫一次檔案的 key。
  const line = valueLine(change, fieldLabel(field, words.locale), image ? "" : plainValue(field, value, words));
  return image ? { ...line, image } : line;
}

/** 內文的改動,每一行都帶著是哪個欄位。 */
export function richtextLines(field: Pick<DeclarativeField, "key" | "label">, steps: readonly RichtextStep[], locale: Locale): AgentPreviewLine[] {
  const label = clipLabel(fieldLabel(field, locale));
  return richtextChangeLines(steps).map((line) => ("text" in line ? { ...line, label } : line));
}

/** 送來的欄位裡真的會變的,各是「拿掉舊的、放上新的」。沒變的欄位不列。 */
export function fieldChangeLines(
  fields: readonly DeclarativeField[],
  before: Record<string, unknown>,
  incoming: Record<string, unknown>,
  words: PreviewWords,
): AgentPreviewLine[] {
  const lines: AgentPreviewLine[] = [];
  for (const [key, value] of Object.entries(incoming)) {
    const field = fields.find((f) => f.key === key) ?? ({ key, type: "json" } as DeclarativeField);
    const old = before[key];
    if (field.type === "richtext") {
      const steps = richtextSteps(old, value);
      if (steps.every((step) => step.change === "kept")) continue;
      lines.push(...richtextLines(field, steps, words.locale));
      continue;
    }
    if (JSON.stringify(old ?? "") === JSON.stringify(value ?? "")) continue;
    lines.push(...fieldLines(field, old, value, words));
  }
  return lines;
}

/** 狀態會變時的那兩行。 */
export function statusLines(before: "draft" | "published" | null, after: string | undefined, locale: Locale): AgentPreviewLine[] {
  if ((after !== "draft" && after !== "published") || after === before) return [];
  const m = getMessages(locale);
  const line = (change: "added" | "removed", status: "draft" | "published") =>
    valueLine(change, m["extForm.admin.status"], m[`collection.filter.${status}`]);
  return [...(before ? [line("removed", before)] : []), line("added", after)];
}

/** 收成一份預覽。沒有改動就不給;畫不下的寫明還有幾行(全部的內容在參數裡)。 */
export function changePreview(lines: readonly AgentPreviewLine[]): AgentPreview | undefined {
  if (!lines.some((line) => line.change === "added" || line.change === "removed")) return undefined;
  if (lines.length <= AGENT_PREVIEW_MAX_LINES) return { kind: "changes", lines: [...lines] };
  const shown = lines.slice(0, AGENT_PREVIEW_MAX_LINES - 1);
  return { kind: "changes", lines: [...shown, { change: "more", count: lines.length - shown.length }] };
}
