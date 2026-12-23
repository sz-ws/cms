import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { JSONContent } from "@tiptap/core";
import { db } from "@/lib/db";
import { contentTranslations, contents } from "@/lib/schema";
import type { ContentEntry } from "../capabilities";
import type { AgentContentType } from "./agent-types";
import { entryFromRow } from "./content-find";
import type { DeclarativeField } from "./manifest";
import { richtextBlocksToMarkdown } from "./fields/richtext-markdown";
import { toDoc } from "./fields/richtext-schema";
import { dataFromMarkdown, dataWithMarkdown, type DroppedLink } from "./richtext-fields";
import { slugify } from "./slug";

// 一篇內容的另一種語言:原文哪些字要翻、譯本哪幾段過期了、把翻好的一段段放回去。
//
// 兩筆 contents 靠 translation_group 配成一對;content_translations(migrations/0030)記著翻譯當時
// 原文每個欄位、每一段的雜湊。原文改了,拿現在的雜湊比,只有變的那幾段要重翻。
//
// 規矩:
//   - 只寫草稿。譯本已經發佈(或排了時間)就不動它,由人決定。
//   - 譯本被人改過、段落對不起來時,不猜哪段對哪段:要嘛整份重翻,要嘛不動。

export const CONTENT_LOCALES = ["en", "zh-Hant"] as const;
export type ContentLocale = (typeof CONTENT_LOCALES)[number];

export interface SourceHashes {
  /** 每個欄位的雜湊;"" = 還沒翻。 */
  fields: Record<string, string>;
  /** richtext 欄位每一段的雜湊;"" = 還沒翻。 */
  blocks: Record<string, string[]>;
}

/** 53-bit 的字串雜湊(cyrb53)。只用來看「有沒有變」,不是安全用途。 */
function hash(value: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

const hashOf = (value: unknown): string => hash(JSON.stringify(value ?? null));
const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);

/** 這個欄位裡有字要翻:文字、內文,或裡面有這兩種的 group / repeater / blocks。 */
export function isTranslatable(field: DeclarativeField): boolean {
  if (field.type === "text" || field.type === "richtext") return true;
  const inner = [...(field.fields ?? []), ...(field.blocks ?? []).flatMap((block) => block.fields)];
  return inner.some((f) => f.type === "text" || f.type === "richtext");
}

/** 原文現在的樣子。 */
export function hashSource(type: AgentContentType, data: Record<string, unknown>): SourceHashes {
  const out: SourceHashes = { fields: {}, blocks: {} };
  for (const field of type.ct.fields) {
    const value = data[field.key];
    if (isEmpty(value)) continue;
    if (field.type === "richtext") out.blocks[field.key] = richtextBlocksToMarkdown(value).map(hash);
    else out.fields[field.key] = hashOf(value);
  }
  return out;
}

export function parseHashes(raw: string): SourceHashes {
  try {
    const parsed = JSON.parse(raw) as Partial<SourceHashes> | null;
    return { fields: parsed?.fields ?? {}, blocks: parsed?.blocks ?? {} };
  } catch {
    return { fields: {}, blocks: {} };
  }
}

// ── 段落對段落 ──────────────────────────────────────────────────────────────

export interface BlockMatch {
  /** 對到譯本的第幾段;沒有對到(原文新加的一段)是 null。 */
  old: number | null;
  /** 原文這一段沒變,譯本那一段還能用。 */
  current: boolean;
}

/**
 * 原文現在的每一段,對到翻譯當時的哪一段。沒變的先對起來(保持順序),兩個沒變的中間剩下的照順序
 * 配成「改過的」。段數很多時也只做一張 LCS 表。
 */
export function matchBlocks(recorded: readonly string[], now: readonly string[]): BlockMatch[] {
  const n = now.length;
  const m = recorded.length;
  const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i]![j] = now[i] === recorded[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const out: BlockMatch[] = [];
  let i = 0;
  let j = 0;
  /** 上一個對起來的之後,還沒配到的。 */
  let waiting: number[] = [];
  let spare: number[] = [];
  const pairUp = () => {
    waiting.forEach((at, k) => (out[at] = { old: spare[k] ?? null, current: false }));
    waiting = [];
    spare = [];
  };
  while (i < n || j < m) {
    if (i < n && j < m && now[i] === recorded[j]) {
      pairUp();
      out[i] = { old: j, current: true };
      i++;
      j++;
    } else if (j >= m || (i < n && table[i + 1]![j]! >= table[i]![j + 1]!)) {
      waiting.push(i++);
    } else {
      spare.push(j++);
    }
  }
  pairUp();
  return out;
}

// ── 讀 ──────────────────────────────────────────────────────────────────────

export interface TranslationRecord {
  sourceId: string;
  hashes: SourceHashes;
}

export interface TranslationPair {
  source: ContentEntry;
  /** 另一種語言的那一筆;還沒有是 null。 */
  sibling: ContentEntry | null;
  siblingPublishAt: number | null;
  /** 有記錄、而且記的就是這一份原文。 */
  record: TranslationRecord | null;
}

/** 這一筆與它在 `to` 語言的那一筆。找不到、或不能當原文時丟一句說得清楚的錯。 */
export async function loadPair(type: AgentContentType, id: string, to: string): Promise<TranslationPair> {
  const rows = await db()
    .select()
    .from(contents)
    .where(
      and(
        eq(contents.type, type.typeKey),
        inArray(
          contents.translationGroup,
          db().select({ group: contents.translationGroup }).from(contents).where(and(eq(contents.type, type.typeKey), eq(contents.id, id))),
        ),
      ),
    );
  const source = rows.find((row) => row.id === id);
  if (!source) throw new Error(`not_found: ${id}`);
  if (!source.translationGroup) throw new Error("this entry can't be paired with a translation");
  if (source.locale === to) throw new Error(`this entry is already in ${to}; give the id of the original in the other language`);
  const sibling = rows.find((row) => row.locale === to) ?? null;
  const records = await db()
    .select()
    .from(contentTranslations)
    .where(inArray(contentTranslations.contentId, sibling ? [source.id, sibling.id] : [source.id]));
  if (sibling && records.some((r) => r.contentId === source.id && r.sourceId === sibling.id)) {
    throw new Error(`"${id}" is itself the translation of "${sibling.id}"; give the id of the original`);
  }
  const record = records.find((r) => r.contentId === sibling?.id && r.sourceId === source.id);
  return {
    source: entryFromRow(source),
    sibling: sibling ? entryFromRow(sibling) : null,
    siblingPublishAt: sibling?.publishAt ?? null,
    record: record ? { sourceId: record.sourceId, hashes: parseHashes(record.sourceHashes) } : null,
  };
}

export interface PendingField {
  field: string;
  source: unknown;
  /** 譯本現在寫的(原文改過、譯本已經有字時)。 */
  current?: unknown;
}

export interface PendingBlock {
  index: number;
  source: string;
  current?: string;
}

export interface PendingText {
  fields: PendingField[];
  blocks: Record<string, PendingBlock[]>;
  /** 段落對不起來的 richtext 欄位(譯本被人改過,或沒有記錄):要換就得整份換。 */
  wholeOnly: string[];
}

interface FieldAlignment {
  source: JSONContent[];
  old: JSONContent[];
  matches: BlockMatch[];
  /** 譯本的第幾段對得上翻譯當時原文的第幾段。false:譯本的段落被人增減過,或沒有記錄。 */
  aligned: boolean;
}

function alignment(pair: TranslationPair, key: string, now: readonly string[]): FieldAlignment {
  const source = toDoc(pair.source.data[key]).content ?? [];
  const old = pair.sibling ? (toDoc(pair.sibling.data[key]).content ?? []) : [];
  const recorded = pair.record?.hashes.blocks[key] ?? [];
  const matches = matchBlocks(recorded, now).map((match, i): BlockMatch =>
    // 分隔線、空段落沒有字可翻:算翻好了。
    isWordless(source[i]) ? { ...match, current: true } : match,
  );
  return { source, old, matches, aligned: old.length === recorded.length };
}

const isWordless = (node: JSONContent | undefined): boolean =>
  node?.type === "horizontalRule" || (node?.type === "paragraph" && !JSON.stringify(node.content ?? []).includes('"text":'));

/** 還要翻的:沒翻過的,加上原文改過的。 */
export function pendingText(type: AgentContentType, pair: TranslationPair): PendingText {
  const now = hashSource(type, pair.source.data);
  const recorded = pair.record?.hashes;
  const source = dataWithMarkdown(type.ct.fields, pair.source.data);
  const translated = pair.sibling ? dataWithMarkdown(type.ct.fields, pair.sibling.data) : {};
  const out: PendingText = { fields: [], blocks: {}, wholeOnly: [] };
  for (const field of type.ct.fields) {
    const { key } = field;
    if (!isTranslatable(field) || isEmpty(pair.source.data[key])) continue;
    if (field.type !== "richtext") {
      if (recorded && recorded.fields[key] === now.fields[key]) continue;
      const current = translated[key];
      const untouched = isEmpty(current) || JSON.stringify(current) === JSON.stringify(source[key]);
      out.fields.push({ field: key, source: source[key], ...(untouched ? {} : { current }) });
      continue;
    }
    const sourceBlocks = richtextBlocksToMarkdown(pair.source.data[key]);
    const oldBlocks = pair.sibling ? richtextBlocksToMarkdown(pair.sibling.data[key]) : [];
    const { matches, aligned } = alignment(pair, key, now.blocks[key] ?? []);
    const pending = matches.flatMap((match, index): PendingBlock[] => {
      if (match.current) return [];
      const current = aligned && match.old !== null ? oldBlocks[match.old] : undefined;
      // 跟原文一樣的是還沒翻的,不算譯本寫過。
      return [{ index, source: sourceBlocks[index]!, ...(current && current !== sourceBlocks[index] ? { current } : {}) }];
    });
    if (pending.length === 0) continue;
    out.blocks[key] = pending;
    if (!aligned && oldBlocks.length > 0) out.wholeOnly.push(key);
  }
  return out;
}

export const hasPending = (pending: PendingText): boolean =>
  pending.fields.length > 0 || Object.keys(pending.blocks).length > 0;

// ── 寫 ──────────────────────────────────────────────────────────────────────

export interface TranslationInput {
  /** 翻好的欄位(richtext 是整份 Markdown)。已經過 contentDataSchema。 */
  data: Record<string, unknown>;
  /** 翻好的段落;index 是原文的第幾段。 */
  blocks: Record<string, readonly { index: number; markdown: string }[]>;
  slug?: string;
}

export interface TranslationPlan {
  /** 交給 provider 的(不含 locale / translationGroup)。 */
  payload: Record<string, unknown>;
  hashes: SourceHashes;
  remaining: { fields: string[]; blocks: Record<string, number[]> };
  /** 原文改過、譯本沒有自己改的非文字欄位:跟著換。 */
  synced: string[];
  dropped: DroppedLink[];
}

/** 關聯改指同一種語言的那一筆(有的話)。 */
export type RelationMap = ReadonlyMap<string, string>;

function mapRelations(field: DeclarativeField, value: unknown, siblings: RelationMap): unknown {
  if (field.type === "relation" && typeof value === "string") return siblings.get(value) ?? value;
  if (field.type === "relations" && Array.isArray(value)) return value.map((id) => siblings.get(String(id)) ?? id);
  return value;
}

/**
 * 把翻好的放進譯本。沒給的段落:還能用的留著,原文改過的留舊的翻譯,全新的先放原文 —— 後兩種記成
 * 「還沒翻」,下次還會列出來。
 */
export function planTranslation(
  type: AgentContentType,
  pair: TranslationPair,
  input: TranslationInput,
  siblings: RelationMap,
  origin: string | null,
): TranslationPlan {
  const now = hashSource(type, pair.source.data);
  const given = dataFromMarkdown(type.ct.fields, input.data, origin);
  const recorded = pair.record?.hashes;
  const creating = pair.sibling === null;
  const plan: TranslationPlan = {
    payload: {},
    hashes: { fields: {}, blocks: {} },
    remaining: { fields: [], blocks: {} },
    synced: [],
    dropped: [...given.droppedLinks],
  };

  for (const key of Object.keys(input.blocks)) {
    if (type.ct.fields.find((f) => f.key === key)?.type !== "richtext") throw new Error(`blocks.${key}: not a rich text field of this type`);
    if (Object.hasOwn(given.data, key)) throw new Error(`${key}: give it in data or in blocks, not both`);
  }

  for (const field of type.ct.fields) {
    const { key } = field;
    const sourceValue = pair.source.data[key];
    const own = Object.hasOwn(given.data, key);

    if (field.type === "richtext") {
      const current = now.blocks[key];
      if (own) {
        plan.payload[key] = given.data[key];
        plan.hashes.blocks[key] = [...(current ?? [])];
        continue;
      }
      if (!current) {
        if ((input.blocks[key]?.length ?? 0) > 0) throw new Error(`blocks.${key}: the original has no text there`);
        continue;
      }
      planBlocks(plan, pair, key, current, input.blocks[key] ?? [], origin);
      continue;
    }

    if (own) {
      plan.payload[key] = given.data[key];
      if (now.fields[key]) plan.hashes.fields[key] = now.fields[key]!;
      continue;
    }
    if (!now.fields[key]) continue;
    if (isTranslatable(field)) {
      const upToDate = recorded?.fields[key] === now.fields[key];
      plan.hashes.fields[key] = upToDate ? now.fields[key]! : "";
      if (!upToDate) plan.remaining.fields.push(key);
      if (creating) plan.payload[key] = sourceValue;
      continue;
    }
    // 不是文字(圖片、數字、日期、關聯…):建立時照抄;之後只在譯本沒有自己改過時跟著原文換。
    plan.hashes.fields[key] = now.fields[key]!;
    if (creating) {
      if (field.type !== "slug") plan.payload[key] = mapRelations(field, sourceValue, siblings);
    } else if (
      field.type !== "slug" &&
      recorded?.fields[key] &&
      recorded.fields[key] !== now.fields[key] &&
      hashOf(pair.sibling!.data[key]) === recorded.fields[key]
    ) {
      plan.payload[key] = mapRelations(field, sourceValue, siblings);
      plan.synced.push(key);
    }
  }

  // 有些型別把 status 也宣告成欄位,provider 會拿它當發佈狀態:翻譯絕不發佈任何東西。
  if (plan.payload.status === "published") plan.payload.status = "draft";
  delete plan.payload.publishAt;
  if (creating) {
    if (Object.hasOwn(pair.source.data, "extra") && !type.ct.fields.some((f) => f.key === "extra")) {
      plan.payload.extra = pair.source.data.extra;
    }
    const slug = translationSlug(type, pair.source, plan.payload, input.slug);
    if (slug) {
      plan.payload.slug = slug;
      for (const field of type.ct.fields) if (field.type === "slug" && plan.payload[field.key] === undefined) plan.payload[field.key] = slug;
    }
  }
  return plan;
}

function planBlocks(
  plan: TranslationPlan,
  pair: TranslationPair,
  key: string,
  now: readonly string[],
  given: readonly { index: number; markdown: string }[],
  origin: string | null,
): void {
  const { source, old, matches, aligned } = alignment(pair, key, now);
  const translated = new Map<number, JSONContent>();
  for (const { index, markdown } of given) {
    const label = `blocks.${key} (index ${index})`;
    if (index >= now.length) throw new Error(`${label}: the original has only ${now.length} blocks`);
    if (translated.has(index)) throw new Error(`${label}: given twice`);
    const parsed = dataFromMarkdown([{ key, type: "richtext" }], { [key]: markdown }, origin);
    const nodes = toDoc(parsed.data[key]).content ?? [];
    if (nodes.length !== 1) {
      throw new Error(`${label}: translate one block into exactly one block (this is ${nodes.length}); don't merge or split paragraphs`);
    }
    plan.dropped.push(...parsed.droppedLinks);
    translated.set(index, nodes[0]!);
  }
  const waiting = matches.flatMap((match, index) => (match.current ? [] : [index]));
  // 這次沒有給這個欄位的段落:譯本的內文不動,記錄也留著,過期的下次還列得出來。
  if (pair.sibling && given.length === 0) {
    plan.hashes.blocks[key] = [...(pair.record?.hashes.blocks[key] ?? [])];
    if (waiting.length > 0) plan.remaining.blocks[key] = waiting;
    return;
  }
  // 譯本有字、段落卻對不起來:要換就整份換,不然會把人改過的內容蓋掉或排錯。
  if (!aligned && old.length > 0 && translated.size < now.length) {
    throw new Error(
      `${key}: the translation's paragraphs were changed, so they no longer line up with the original. ` +
        `Send all ${now.length} blocks to replace the text, or change it with the entry's edit_text tool.`,
    );
  }
  const hashes: string[] = [];
  const content = now.map((current, index): JSONContent => {
    const match = matches[index]!;
    const node = translated.get(index);
    const done = node !== undefined || match.current;
    hashes.push(done ? current : "");
    // 舊的翻譯只有在段落對得上時才能用。
    const kept = aligned && match.old !== null ? old[match.old] : undefined;
    if (!done) (plan.remaining.blocks[key] ??= []).push(index);
    return node ?? kept ?? source[index]!;
  });
  plan.hashes.blocks[key] = hashes;
  plan.payload[key] = { type: "doc", content };
}

/**
 * 譯本的網址代稱,一定跟原文不同:內建的公開頁還不分語言,兩筆同名時訪客會拿到其中隨便一筆。
 */
function translationSlug(
  type: AgentContentType,
  source: ContentEntry,
  payload: Record<string, unknown>,
  asked: string | undefined,
): string | null {
  const from = type.ct.slugField ? payload[type.ct.slugField] : undefined;
  const wanted = slugify(asked ?? (typeof from === "string" ? from : ""));
  if (wanted && wanted !== source.slug) return wanted;
  return source.slug ? `${source.slug}-${source.locale === "en" ? "zh" : "en"}` : wanted || null;
}

export const isFinished = (remaining: TranslationPlan["remaining"]): boolean =>
  remaining.fields.length === 0 && Object.keys(remaining.blocks).length === 0;

/** 記下譯本跟到原文的哪一版。 */
export async function saveRecord(contentId: string, source: ContentEntry, hashes: SourceHashes, finished: boolean): Promise<void> {
  const row = {
    sourceId: source.id,
    sourceUpdatedAt: source.updatedAt,
    sourceHashes: JSON.stringify(hashes),
    pending: finished ? 0 : 1,
    updatedAt: Date.now(),
  };
  await db()
    .insert(contentTranslations)
    .values({ contentId, ...row })
    .onConflictDoUpdate({ target: contentTranslations.contentId, set: row });
}

/** 這些 id 在 `to` 語言的那一筆(沒有的不在 map 裡)。 */
export async function siblingsOf(ids: readonly string[], to: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 80) {
    const rows = await db().all<{ id: string; sibling: string }>(sql`
      SELECT a.id AS id, b.id AS sibling FROM ${contents} AS a
      JOIN ${contents} AS b ON b.translation_group = a.translation_group AND b.locale = ${to}
      WHERE a.translation_group <> '' AND a.id IN (${sql.join(unique.slice(i, i + 80).map((id) => sql`${id}`), sql`, `)})`);
    for (const row of rows) out.set(row.id, row.sibling);
  }
  return out;
}

// ── 找還沒翻的、過期的 ──────────────────────────────────────────────────────

export type TranslationState = "missing" | "outdated";

export interface TranslationRow {
  source: ContentEntry;
  sibling: ContentEntry | null;
  record: TranslationRecord | null;
}

interface TranslationQuery {
  /** 只看這幾種內容,或只看這幾筆。 */
  types?: readonly string[];
  ids?: readonly string[];
  to: string;
  state: TranslationState;
  status?: "draft" | "published";
  limit: number;
  /** 上一頁最後看到的那一筆原文。 */
  after?: { updatedAt: number; id: string };
}

/**
 * 候選(新的在前)。missing:沒有這個語言的那一筆。outdated:翻完之後原文又存過、或還有沒翻的;
 * 沒有記錄的一對,原文比譯本新才算。真的有沒有字要翻由呼叫端用 pendingText 確認。
 */
export async function translationCandidates(query: TranslationQuery): Promise<TranslationRow[]> {
  /** 一個參數裝得下整份清單(D1 一條查詢最多 100 個)。 */
  const oneOf = (column: typeof contents.type | typeof contents.id, values: readonly string[]) =>
    sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;
  const sibling = db().select().from(contents).where(eq(contents.locale, query.to)).as("sibling");
  const state: SQL =
    query.state === "missing"
      ? sql`${sibling.id} IS NULL`
      : sql`${sibling.id} IS NOT NULL AND (
          (${contentTranslations.sourceId} = ${contents.id} AND (${contentTranslations.pending} = 1 OR ${contentTranslations.sourceUpdatedAt} <> ${contents.updatedAt}))
          OR (${contentTranslations.contentId} IS NULL AND ${contents.updatedAt} > ${sibling.updatedAt}
            AND NOT EXISTS (SELECT 1 FROM ${contentTranslations} AS r WHERE r.content_id = "contents"."id"))
        )`;
  const rows = await db()
    .select({
      source: contents,
      siblingId: sql<string | null>`${sibling.id}`.as("sibling_id"),
      siblingStatus: sql<string | null>`${sibling.status}`.as("sibling_status"),
      siblingSlug: sql<string | null>`${sibling.slug}`.as("sibling_slug"),
      siblingData: sql<string | null>`${sibling.data}`.as("sibling_data"),
      siblingUpdatedAt: sql<number | null>`${sibling.updatedAt}`.as("sibling_updated_at"),
      sourceId: contentTranslations.sourceId,
      hashes: contentTranslations.sourceHashes,
    })
    .from(contents)
    .leftJoin(sibling, eq(sibling.translationGroup, contents.translationGroup))
    .leftJoin(contentTranslations, eq(contentTranslations.contentId, sibling.id))
    .where(
      and(
        ...(query.types ? [oneOf(contents.type, query.types)] : []),
        ...(query.ids ? [oneOf(contents.id, query.ids)] : []),
        ne(contents.locale, query.to),
        ne(contents.translationGroup, ""),
        ...(query.status ? [eq(contents.status, query.status)] : []),
        state,
        ...(query.after
          ? [sql`(${contents.updatedAt} < ${query.after.updatedAt} OR (${contents.updatedAt} = ${query.after.updatedAt} AND ${contents.id} > ${query.after.id}))`]
          : []),
      ),
    )
    .orderBy(sql`${contents.updatedAt} DESC`, contents.id)
    .limit(query.limit);
  return rows.map((row) => ({
    source: entryFromRow(row.source),
    sibling: row.siblingId
      ? entryFromRow({
          ...row.source,
          id: row.siblingId,
          locale: query.to,
          slug: row.siblingSlug,
          status: row.siblingStatus ?? "draft",
          data: row.siblingData ?? "{}",
          updatedAt: row.siblingUpdatedAt ?? 0,
        })
      : null,
    record: row.hashes && row.sourceId === row.source.id ? { sourceId: row.sourceId, hashes: parseHashes(row.hashes) } : null,
  }));
}
