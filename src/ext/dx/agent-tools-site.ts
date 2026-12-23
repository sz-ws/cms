import { and, asc, eq, gt, lte, or } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import type { Locale } from "@/lib/i18n/index";
import { contents } from "@/lib/schema";
import { defineAgentTool, readStringArg } from "../agent-tools";
import type { AgentTool, AgentToolCtx } from "../agent-tools";
import type { ContentEntry } from "../capabilities";
import { changePreview, entriesRisk, entryTitle, writeResult } from "./agent-entry";
import { contentDataSchema } from "./agent-field-schema";
import { listAgentTypes, type AgentContentType } from "./agent-types";
import { contentProviderFor, editableType, updateProblem, writeLines } from "./agent-write";
import { checkContent, collectRefs, type ContentProblemKind } from "./content-checks";
import { entryFromRow } from "./content-find";
import { isEmptyDoc, toDoc } from "./fields/richtext-schema";
import { linkOrigin } from "./richtext-fields";
import {
  CONTENT_LOCALES,
  hasPending,
  hashSource,
  isFinished,
  loadPair,
  pendingText,
  planTranslation,
  saveRecord,
  siblingsOf,
  translationCandidates,
  type ContentLocale,
  type PendingText,
  type TranslationPair,
  type TranslationPlan,
} from "./translation";

// 整站的內容工作:哪裡需要處理(core.site.worklist),以及一篇內容的另一種語言(core.translation.*)。
//
// 兩者都不碰收件匣:別人寄來的訊息不是站上的內容,不該被檢查、翻譯,也不該出現在待辦裡。

// ── core.site.worklist ──────────────────────────────────────────────────────

const PROBLEM_KINDS = [
  "broken_link",
  "unpublished_link",
  "hidden_link",
  "missing_alt",
  "deleted_relation",
] as const satisfies readonly ContentProblemKind[];

const WORK_KINDS = [...PROBLEM_KINDS, "empty_field", "stale_draft", "outdated_translation", "missing_translation"] as const;
type WorkKind = (typeof WORK_KINDS)[number];

/** missing_translation 不在預設裡:只用一種語言的站,每一篇都會是「沒翻譯」。 */
const DEFAULT_KINDS: readonly WorkKind[] = WORK_KINDS.filter((kind) => kind !== "missing_translation");

/** 一次看幾筆內容、問幾張圖。成本的上限在這裡,不在網站有多大。 */
const SCAN_ENTRIES = 40;
const SCAN_IMAGES = 25;
const WORK_DEFAULT_LIMIT = 12;
const WORK_MAX_LIMIT = 50;
const STALE_DRAFT_DAYS = 60;
const DAY_MS = 86_400_000;

/** 訪客與搜尋結果會看到、空著就少一塊的欄位。只認這幾個常見的名字,其他欄位空著可能是故意的。 */
const EXPECTED_FIELDS = new Set(["summary", "excerpt", "description", "cover", "image", "thumbnail", "seoDescription", "metaDescription"]);

interface WorkItem {
  type: string;
  id: string;
  title: string;
  status: "draft" | "published";
  kind: WorkKind;
  field?: string;
  block?: number;
  detail: string;
}

interface WorkPosition {
  type: string;
  updatedAt: number;
  id: string;
  /** 這一次走訪開始的時間:之後才改過的不再看,所以邊修邊看也走得完。 */
  until: number;
}

const encodePosition = (p: WorkPosition): string => btoa(encodeURIComponent(JSON.stringify([p.type, p.updatedAt, p.id, p.until])));

function decodePosition(raw: string, tool: string): WorkPosition {
  try {
    const [type, updatedAt, id, until] = JSON.parse(decodeURIComponent(atob(raw))) as unknown[];
    if (typeof type === "string" && typeof updatedAt === "number" && typeof id === "string" && typeof until === "number") {
      return { type, updatedAt, id, until };
    }
  } catch {
    // 下面一起回報。
  }
  throw new Error(`invalid_cursor: pass the cursor exactly as a previous ${tool} returned it`);
}

const isBlank = (type: AgentContentType, key: string, value: unknown): boolean => {
  if (value === undefined || value === null) return true;
  if (type.ct.fields.find((f) => f.key === key)?.type === "richtext") return isEmptyDoc(toDoc(value));
  return typeof value === "string" ? value.trim() === "" : Array.isArray(value) && value.length === 0;
};

function ownFindings(type: AgentContentType, entry: ContentEntry, kinds: ReadonlySet<WorkKind>, now: number) {
  const out: Pick<WorkItem, "kind" | "field" | "detail">[] = [];
  if (kinds.has("empty_field")) {
    for (const field of type.ct.fields) {
      if (EXPECTED_FIELDS.has(field.key) && isBlank(type, field.key, entry.data[field.key])) {
        out.push({ kind: "empty_field", field: field.key, detail: `${field.key} is empty.` });
      }
    }
  }
  if (kinds.has("stale_draft") && entry.status === "draft" && now - entry.updatedAt > STALE_DRAFT_DAYS * DAY_MS) {
    out.push({ kind: "stale_draft", detail: `A draft nobody has changed for ${Math.floor((now - entry.updatedAt) / DAY_MS)} days.` });
  }
  return out;
}

const worklistSchema = z
  .object({
    kinds: z.array(z.enum(WORK_KINDS)).min(1).optional(),
    type: z.string().min(1).optional().describe('Only this content type, e.g. "blog.post".'),
    status: z.enum(["draft", "published"]).optional(),
    limit: z.number().int().min(1).max(WORK_MAX_LIMIT).optional(),
    cursor: z.string().min(1).max(1000).optional(),
  })
  .strict();

async function worklist(args: z.output<typeof worklistSchema>) {
  const kinds = new Set<WorkKind>(args.kinds ?? DEFAULT_KINDS);
  const limit = args.limit ?? WORK_DEFAULT_LIMIT;
  const now = Date.now();
  const position = args.cursor ? decodePosition(args.cursor, "core.site.worklist") : null;
  const until = position?.until ?? now;
  const all = (await listAgentTypes()).filter((type) => !type.isSubmission);
  if (args.type && !all.some((type) => type.typeKey === args.type)) {
    throw new Error(`unknown content type "${args.type}", or one that only holds messages people sent in`);
  }
  const types = all.filter((type) => (!args.type || type.typeKey === args.type) && (!position || type.typeKey >= position.type));

  // 一次只看固定的幾筆,可能跨好幾種內容;每種內容一條查詢,最多看 6 種,其餘下一頁。
  const scanned: { type: AgentContentType; entry: ContentEntry }[] = [];
  let next: WorkPosition | null = null;
  let queries = 0;
  for (const type of types) {
    if (scanned.length >= SCAN_ENTRIES || queries >= 6) {
      next = { type: type.typeKey, updatedAt: -1, id: "", until };
      break;
    }
    queries++;
    const from = position?.type === type.typeKey ? position : null;
    const room = SCAN_ENTRIES - scanned.length;
    const rows = await db()
      .select()
      .from(contents)
      .where(
        and(
          eq(contents.type, type.typeKey),
          lte(contents.updatedAt, until),
          ...(args.status ? [eq(contents.status, args.status)] : []),
          ...(from ? [or(gt(contents.updatedAt, from.updatedAt), and(eq(contents.updatedAt, from.updatedAt), gt(contents.id, from.id)))!] : []),
        ),
      )
      .orderBy(asc(contents.updatedAt), asc(contents.id))
      .limit(room + 1);
    scanned.push(...rows.slice(0, room).map((row) => ({ type, entry: entryFromRow(row) })));
    if (rows.length > room) {
      const last = rows[room - 1]!;
      next = { type: type.typeKey, updatedAt: last.updatedAt, id: last.id, until };
      break;
    }
  }

  // 圖片每張要問一次 R2:湊滿就停在那一筆前面,留給下一頁(第一筆一定看)。
  if (kinds.has("missing_alt")) {
    const images = new Set<string>();
    const stop = scanned.findIndex(({ type, entry }, i) => {
      for (const image of collectRefs(type.ct.fields, entry.data).images) images.add(image.key);
      return i > 0 && images.size > SCAN_IMAGES;
    });
    if (stop > 0) {
      scanned.length = stop;
      next = positionOf(scanned[stop - 1]!, until);
    }
  }

  const wantsChecks = PROBLEM_KINDS.some((kind) => kinds.has(kind));
  const [problems, translations] = await Promise.all([
    wantsChecks
      ? checkContent(
          scanned.map(({ type, entry }) => ({ fields: type.ct.fields, data: entry.data })),
          { maxImages: kinds.has("missing_alt") ? SCAN_IMAGES : 0 },
        )
      : [],
    translationFindings(scanned, kinds),
  ]);

  const items: WorkItem[] = [];
  let checked = 0;
  for (const [i, at] of scanned.entries()) {
    const { type, entry } = at;
    const base = { type: type.typeKey, id: entry.id, title: entryTitle(type.ct, entry), status: entry.status };
    const found: WorkItem[] = [
      ...(problems[i] ?? []).flatMap((p) =>
        kinds.has(p.kind) ? [{ ...base, kind: p.kind, field: p.field, ...(p.block === undefined ? {} : { block: p.block }), detail: p.message }] : [],
      ),
      ...ownFindings(type, entry, kinds, now).map((f) => ({ ...base, ...f })),
      ...(translations.get(entry.id) ?? []).map((f) => ({ ...base, ...f })),
    ];
    // 一筆的問題不拆成兩頁。
    if (items.length > 0 && items.length + found.length > limit) {
      next = positionOf(scanned[i - 1]!, until);
      break;
    }
    items.push(...found);
    checked++;
  }
  return { items, checked, nextCursor: next ? encodePosition(next) : null };
}

const positionOf = ({ type, entry }: { type: AgentContentType; entry: ContentEntry }, until: number): WorkPosition => ({
  type: type.typeKey,
  updatedAt: entry.updatedAt,
  id: entry.id,
  until,
});

/** 看過的這幾筆,另一種語言缺了或過期了。原文這一邊才列。 */
async function translationFindings(
  scanned: readonly { type: AgentContentType; entry: ContentEntry }[],
  kinds: ReadonlySet<WorkKind>,
): Promise<Map<string, Pick<WorkItem, "kind" | "detail">[]>> {
  const out = new Map<string, Pick<WorkItem, "kind" | "detail">[]>();
  const wanted = (["outdated", "missing"] as const).filter((state) => kinds.has(`${state}_translation`));
  if (wanted.length === 0 || scanned.length === 0) return out;
  const byId = new Map(scanned.map(({ type, entry }) => [entry.id, type]));
  try {
    for (const to of CONTENT_LOCALES) {
      for (const state of wanted) {
        const rows = await translationCandidates({ ids: [...byId.keys()], to, state, limit: scanned.length });
        for (const row of rows) {
          const type = byId.get(row.source.id);
          if (!type) continue;
          if (state === "outdated" && !hasPending(pendingText(type, { ...row, siblingPublishAt: null }))) continue;
          const detail =
            state === "missing"
              ? `No ${to} version yet.`
              : `The ${to} version (${row.sibling?.id}) no longer matches this text.`;
          out.set(row.source.id, [...(out.get(row.source.id) ?? []), { kind: `${state}_translation`, detail }]);
        }
      }
    }
  } catch (error) {
    // 資料表還沒建好(遷移沒跑):這一項當作不知道,其他的照回。
    console.error("[worklist] translations could not be checked", error);
  }
  return out;
}

function worklistTool(): AgentTool {
  return defineAgentTool({
    name: "core.site.worklist",
    label: { en: "Check what needs attention", "zh-Hant": "檢查網站哪裡需要處理" },
    description:
      "What on this site needs attention, found by checking the saved content (no guessing): links to pages that don't exist or are still drafts, " +
      "pictures without alt text, relations to deleted entries, empty summaries and covers, drafts nobody has touched for " +
      `${STALE_DRAFT_DAYS} days, and translations that fell behind. Use it when asked what to improve or fix. ` +
      `\`kinds\` narrows it (${WORK_KINDS.join(", ")}); missing_translation is only checked when you ask for it. ` +
      `Each call checks up to ${SCAN_ENTRIES} entries, oldest change first; when nextCursor is not null there is more, even if this page is empty. ` +
      "To fix: links, relations and empty fields with that type's update or edit_text tool, or core.content.update_many for several entries; " +
      "missing_alt with core.media.set_alt; translations with core.translation.start.",
    kind: "read",
    schema: worklistSchema,
    run: (_ctx, args) => worklist(args),
  });
}

// ── core.translation.* ──────────────────────────────────────────────────────

const LIST_LIMIT = 20;
/** start 一次最多回幾個字的原文:後台助理的工具結果有長度上限。 */
const START_MAX_CHARS = 3_000;

const targetLocale = z.enum(CONTENT_LOCALES).describe("The language to translate into.");

const listSchema = z
  .object({
    to: targetLocale,
    state: z.enum(["missing", "outdated"]),
    type: z.string().min(1).optional().describe('Only this content type, e.g. "blog.post".'),
    status: z.enum(["draft", "published"]).optional().describe("Status of the original."),
    limit: z.number().int().min(1).max(50).optional(),
    cursor: z.string().min(1).max(1000).optional(),
  })
  .strict();

async function listTranslations(args: z.output<typeof listSchema>) {
  const limit = args.limit ?? LIST_LIMIT;
  const types = new Map((await listAgentTypes()).filter((t) => !t.isSubmission).map((t) => [t.typeKey, t]));
  if (args.type && !types.has(args.type)) throw new Error(`unknown content type "${args.type}", or one that only holds messages people sent in`);
  const after = args.cursor ? decodePosition(args.cursor, "core.translation.list") : null;
  const rows = await translationCandidates({
    types: args.type ? [args.type] : [...types.keys()],
    to: args.to,
    state: args.state,
    status: args.status,
    limit: limit + 1,
    ...(after ? { after } : {}),
  });
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.flatMap((row) => {
      const type = types.get(row.source.type);
      if (!type) return [];
      const pending = pendingText(type, { ...row, siblingPublishAt: null });
      // 原文又存過、但字沒有變:沒有過期。
      if (args.state === "outdated" && !hasPending(pending)) return [];
      return [
        {
          type: row.source.type,
          id: row.source.id,
          title: entryTitle(type.ct, row.source),
          locale: row.source.locale,
          status: row.source.status,
          ...(row.sibling ? { translation: { id: row.sibling.id, status: row.sibling.status }, changed: changedKeys(pending) } : {}),
        },
      ];
    }),
    nextCursor:
      rows.length > limit && last ? encodePosition({ type: last.source.type, updatedAt: last.source.updatedAt, id: last.source.id, until: 0 }) : null,
  };
}

const changedKeys = (pending: PendingText): string[] => [...pending.fields.map((f) => f.field), ...Object.keys(pending.blocks)];

const startSchema = z
  .object({
    type: z.string().min(1).describe('Content type key, e.g. "blog.post".'),
    id: z.string().min(1).describe("Id of the original, not of the translation."),
    to: targetLocale,
  })
  .strict();

const stateOf = (pair: TranslationPair) =>
  pair.sibling ? { translation: { id: pair.sibling.id, status: pair.sibling.status } } : { translation: null };

async function startTranslation(args: z.output<typeof startSchema>) {
  const type = await editableType(args.type);
  const pair = await loadPair(type, args.id, args.to);
  const pending = pendingText(type, pair);
  let room = START_MAX_CHARS;
  let more = false;
  /** 至少給一個,之後放得下才給。 */
  const take = <T>(items: readonly T[]): T[] =>
    items.filter((item) => {
      const size = JSON.stringify(item).length;
      if (more || (size > room && room < START_MAX_CHARS)) {
        more = true;
        return false;
      }
      room -= size;
      return true;
    });
  const fields = take(pending.fields);
  const blocks = Object.fromEntries(
    Object.entries(pending.blocks).flatMap(([key, list]) => {
      const part = take(list);
      return part.length > 0 ? [[key, part]] : [];
    }),
  );
  return {
    id: pair.source.id,
    from: pair.source.locale,
    to: args.to,
    title: entryTitle(type.ct, pair.source),
    ...stateOf(pair),
    upToDate: !hasPending(pending),
    fields,
    blocks,
    more,
    ...(pending.wholeOnly.length > 0 ? { replaceWhole: pending.wholeOnly } : {}),
  };
}

const saveSchema = z
  .object({
    type: z.string().min(1).describe('Content type key, e.g. "blog.post".'),
    id: z.string().min(1).describe("Id of the original, not of the translation."),
    to: targetLocale,
    data: z.record(z.string(), z.unknown()).optional().describe("Translated fields, whole (rich text as Markdown)."),
    blocks: z
      .record(z.string(), z.array(z.object({ index: z.number().int().min(0), markdown: z.string().min(1) }).strict()).max(200))
      .optional()
      .describe("Translated blocks of a rich text field: { body: [{ index, markdown }] }, with the index from core.translation.start."),
    slug: z.string().min(1).max(200).optional().describe("Only when creating it. Left out, it comes from the translated title."),
    markOnly: z.boolean().optional().describe("Write nothing; only record that the existing translation is up to date with the original."),
  })
  .strict()
  .refine((args) => args.markOnly || Object.keys(args.data ?? {}).length > 0 || Object.keys(args.blocks ?? {}).length > 0, {
    message: "give data, blocks or both (or markOnly)",
  })
  .refine((args) => !args.markOnly || (args.data === undefined && args.blocks === undefined && args.slug === undefined), {
    message: "markOnly writes nothing: leave data, blocks and slug out",
  });

type SaveArgs = z.output<typeof saveSchema>;

/** 這次要寫的(不寫只記錄時 plan 是 null)。不能寫時丟一句該怎麼做的話。 */
async function planSave(args: SaveArgs): Promise<{ type: AgentContentType; pair: TranslationPair; plan: TranslationPlan | null }> {
  const type = await editableType(args.type);
  const pair = await loadPair(type, args.id, args.to);
  if (args.markOnly) {
    if (!pair.sibling) throw new Error(`there is no ${args.to} version yet, so nothing can be marked up to date`);
    return { type, pair, plan: null };
  }
  if (pair.sibling?.status === "published") {
    throw new Error(
      `the ${args.to} version (${pair.sibling.id}) is published and this tool only writes drafts. ` +
        "Change it with that type's update or edit_text tool, then call this again with markOnly: true.",
    );
  }
  const parsed = contentDataSchema(type.ct.fields, "update", []).safeParse(args.data ?? {});
  if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `data.${i.path.join(".")}: ${i.message}`).join("; "));
  const ids = type.ct.fields.flatMap((field) => {
    const value = pair.source.data[field.key];
    if (field.type !== "relation" && field.type !== "relations") return [];
    return (Array.isArray(value) ? value : [value]).filter((id): id is string => typeof id === "string" && id !== "");
  });
  const [siblings, origin] = await Promise.all([siblingsOf(ids, args.to), linkOrigin()]);
  const plan = planTranslation(type, pair, { data: parsed.data, blocks: args.blocks ?? {}, slug: args.slug }, siblings, origin);
  const problem = updateProblem(type, pair.sibling ?? { ...pair.source, data: {} }, { payload: plan.payload, dropped: [] });
  if (problem) throw new Error(problem);
  return { type, pair, plan };
}

async function saveTranslation(ctx: AgentToolCtx, args: SaveArgs) {
  const { type, pair, plan } = await planSave(args);
  if (!plan) {
    const sibling = pair.sibling!;
    await saveRecord(sibling.id, pair.source, hashSource(type, pair.source.data), true);
    return { id: sibling.id, status: sibling.status, upToDate: true };
  }
  const provider = await contentProviderFor(ctx, type);
  const saved = pair.sibling
    ? await provider.update(type.typeKey, pair.sibling.id, plan.payload, { expectedUpdatedAt: pair.sibling.updatedAt })
    : await provider.create(type.typeKey, { ...plan.payload, locale: args.to, translationGroup: pair.source.translationGroup });
  const finished = isFinished(plan.remaining);
  await saveRecord(saved.id, pair.source, plan.hashes, finished);
  return {
    ...(await writeResult(type.ct, type.editPath, saved, plan.dropped)),
    created: pair.sibling === null,
    upToDate: finished,
    ...(finished ? {} : { remaining: plan.remaining }),
    ...(plan.synced.length > 0 ? { alsoUpdated: plan.synced } : {}),
  };
}

const LANGUAGE: Record<ContentLocale, Record<Locale, string>> = {
  en: { en: "English", "zh-Hant": "英文" },
  "zh-Hant": { en: "Traditional Chinese", "zh-Hant": "繁體中文" },
};

function translationTools(): AgentTool[] {
  return [
    defineAgentTool({
      name: "core.translation.list",
      label: { en: "Look for missing translations", "zh-Hant": "找還沒翻譯的內容" },
      description:
        "Entries whose version in another language is missing or outdated, newest original first. " +
        'state "missing": there is no version in `to`; "outdated": text in the original changed after it was translated, or part was never translated (`changed` names the fields). ' +
        "Then translate each with core.translation.start.",
      kind: "read",
      schema: listSchema,
      run: (_ctx, args) => listTranslations(args),
    }),
    defineAgentTool({
      name: "core.translation.start",
      label: { en: "Read a text to translate", "zh-Hant": "讀取要翻譯的內容" },
      description:
        "Get the text of one entry that still needs translating: everything the first time, later only the fields and rich text blocks whose original changed " +
        "(`current` is what the translation says now). Translate it yourself, then save it with core.translation.save. " +
        "When `more` is true, save these first and call this again for the rest. " +
        "Fields in `replaceWhole` no longer line up with the original paragraph by paragraph: save all their blocks in one call, reading the original with core.content.get.",
      kind: "read",
      schema: startSchema,
      run: (_ctx, args) => startTranslation(args),
    }),
    defineAgentTool({
      name: "core.translation.save",
      description:
        "Save a translation as a draft linked to its original: creates the entry in the other language, or updates it. Never publishes. " +
        "Pictures, dates and other non-text fields are copied from the original, and relations point to the translated entries where those exist. " +
        "Translate one block into exactly one block and keep links and pictures. What you leave out keeps its old translation (or the original's words) and is listed in `remaining`. " +
        'Example: { type: "blog.post", id: "a1", to: "zh-Hant", data: { title: "…" }, blocks: { body: [{ index: 0, markdown: "…" }] } }',
      kind: "write",
      schema: saveSchema,
      summarize: (args, locale) => {
        const to = readStringArg(args, "to");
        const language = Object.hasOwn(LANGUAGE, to) ? LANGUAGE[to as ContentLocale][locale] : to;
        const markOnly = typeof args === "object" && args !== null && (args as { markOnly?: unknown }).markOnly === true;
        if (locale === "zh-Hant") return markOnly ? `把${language}版標成已跟上原文` : `儲存${language}翻譯草稿`;
        return markOnly ? `Mark the ${language} version as up to date` : `Save a ${language} translation as a draft`;
      },
      risk: async (_ctx, args) => {
        if (args.markOnly) return "draft";
        const { sibling } = await loadPair(await editableType(args.type), args.id, args.to);
        return entriesRisk([sibling], false);
      },
      subject: async (_ctx, args) => {
        const type = await editableType(args.type);
        const { source, sibling } = await loadPair(type, args.id, args.to);
        return {
          title: entryTitle(type.ct, source),
          ...(sibling ? { entry: { type: args.type, id: sibling.id } } : {}),
          // 還沒有譯文時也要記:等核可的時候別人先建了一份,就不是原來那件事了。
          versions: { [`${args.id}:${args.to}`]: sibling ? sibling.updatedAt : 0 },
        };
      },
      check: async (_ctx, args) => {
        try {
          await planSave(args);
          return null;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
      preview: async (_ctx, args) => {
        const { type, pair, plan } = await planSave(args);
        if (!plan) return undefined;
        return changePreview(await writeLines(type, pair.sibling, plan.payload));
      },
      run: (ctx, args) => saveTranslation(ctx, args),
    }),
  ];
}

export function siteAgentTools(): AgentTool[] {
  return [worklistTool(), ...translationTools()];
}
