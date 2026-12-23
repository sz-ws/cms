import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import type { Locale } from "@/lib/i18n/index";
import { resolveLocalizedString } from "@/lib/i18n/localized";
import { coerceExtraValues, readExtraValues, withCoercedExtra } from "@/lib/extra-fields";
import { contents } from "@/lib/schema";
import { defineAgentTool, readStringArg } from "../agent-tools";
import type { AgentTool, AgentToolCtx } from "../agent-tools";
import type { AgentPreview, AgentPreviewLine } from "../agent-preview";
import { AGENT_PREVIEW_MAX_LINES } from "../agent-preview";
import type { ContentEntry, ContentProvider } from "../capabilities";
import {
  changePreview,
  contentWarnings,
  entriesRisk,
  entryAdminUrl,
  entrySubject,
  entryTitle,
  fieldChangeLines,
  headingLine,
  removedLinkWarnings,
  statusLines,
  type WriteResult,
} from "./agent-entry";
import { EXTRA_KEY, contentDataSchema } from "./agent-field-schema";
import { findAgentType, type AgentContentType } from "./agent-types";
import { entryFromRow } from "./content-find";
import { validateFieldSet } from "./content-provider";
import { dataFromMarkdown, linkOrigin, type DroppedLink } from "./richtext-fields";
import { toTypeDef } from "./runtime";

// 內容的寫入:單筆的 update(agent-tools.ts)與一次多筆的 core.content.update_many 走同一套整理、
// 驗證與預覽,所以同一份修改不會一邊收、一邊退。真正寫入的還是 ContentProvider.update(版本、搜尋索引、
// hook、前台快取都在那裡)。

export type EntryStatus = "draft" | "published";

/** tool 執行時取得 content provider,並註冊 type def 供 provider 驗證(同 crud.ts)。 */
export async function contentProviderFor(ctx: AgentToolCtx, type: AgentContentType): Promise<ContentProvider> {
  const provider = ctx.services.providers.get<ContentProvider>("content");
  await provider.ensureType(toTypeDef(type.extId, type.ct));
  return provider;
}

export interface WritePlan {
  /** 交給 provider 的 data(richtext 已經是文件;status 也在裡面)。 */
  payload: Record<string, unknown>;
  dropped: DroppedLink[];
}

/** 宣告欄位剛好叫 extra 的型別不收額外欄位(見 contentDataSchema)。 */
export function usableExtras(type: AgentContentType) {
  return type.ct.fields.some((f) => f.key === EXTRA_KEY) ? [] : type.extraFields;
}

export function planCreate(
  type: AgentContentType,
  args: { data: Record<string, unknown>; status?: EntryStatus; slug?: string },
  origin: string | null,
): WritePlan {
  const extras = usableExtras(type);
  const { data, droppedLinks } = dataFromMarkdown(type.ct.fields, args.data, origin);
  return {
    payload: {
      // 額外欄位照 crud.ts 的規則整理(沒有定義的 key 丟掉、空值丟掉)。沒有額外欄位時
      // 不碰:宣告欄位剛好叫 extra 的型別,那一格是插件自己的。
      ...(extras.length > 0 ? withCoercedExtra(extras, data) : data),
      ...(args.status ? { status: args.status } : {}),
      ...(args.slug ? { slug: args.slug } : {}),
    },
    dropped: droppedLinks,
  };
}

/**
 * 1.60.0:update 時的 data.extra 先把既有的 extra 合併進來,再依定義整理。provider 的 update 只做
 * top-level 淺合併,data.extra 會整包替換;直接照送的話,模型只改一個額外欄位,其他的就被清掉了。
 * 沒提到的 key 保持原值,null 清掉那一格(coerceExtraValues 會丟掉 null)。
 */
export function planUpdate(
  type: AgentContentType,
  entry: ContentEntry,
  args: { data: Record<string, unknown>; status?: EntryStatus },
  origin: string | null,
): WritePlan {
  const extras = usableExtras(type);
  const { data, droppedLinks } = dataFromMarkdown(type.ct.fields, args.data, origin);
  return {
    payload: {
      ...data,
      ...(extras.length > 0 && Object.hasOwn(data, EXTRA_KEY)
        ? {
            [EXTRA_KEY]: coerceExtraValues(extras, {
              ...readExtraValues(entry.data[EXTRA_KEY]),
              ...readExtraValues(data[EXTRA_KEY]),
            }),
          }
        : {}),
      ...(args.status ? { status: args.status } : {}),
    },
    dropped: droppedLinks,
  };
}

/** 這份修改 provider 會不會收;不會就回那句原因。跟 provider 同一支驗證,在寫入之前先問。 */
export function updateProblem(type: AgentContentType, entry: ContentEntry, plan: WritePlan): string | null {
  try {
    validateFieldSet(toTypeDef(type.extId, type.ct).fields, { ...entry.data, ...plan.payload }, "");
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** 一筆修改的預覽:真的會變的欄位與狀態。 */
export function updateLines(type: AgentContentType, entry: ContentEntry, plan: WritePlan): AgentPreviewLine[] {
  const { status, ...fields } = plan.payload;
  return [
    ...fieldChangeLines(type.ct.fields, entry.data, fields),
    ...statusLines(entry.status, typeof status === "string" ? status : undefined),
  ];
}

// ── core.content.update_many ────────────────────────────────────────────────

export const UPDATE_MANY_MAX = 25;

const itemSchema = z
  .object({
    id: z.string().min(1),
    data: z.record(z.string(), z.unknown()).optional().describe("Only the fields to change, exactly as in that type's update tool."),
    status: z.enum(["draft", "published"]).optional(),
  })
  .strict()
  .refine((item) => item.status !== undefined || Object.keys(item.data ?? {}).length > 0, {
    message: "nothing to change: give data, status or both",
  });

const updateManySchema = z
  .object({
    type: z.string().min(1).describe('Content type key "<extensionId>.<typeName>", e.g. "blog.post".'),
    items: z.array(itemSchema).min(1).max(UPDATE_MANY_MAX),
  })
  .strict();

type UpdateManyArgs = z.output<typeof updateManySchema>;

type PlannedItem =
  | { index: number; id: string; ok: true; entry: ContentEntry; plan: WritePlan }
  | { index: number; id: string; ok: false; error: string };

/** 一次讀多筆(同一種內容)。 */
export async function readEntries(typeKey: string, ids: readonly string[]): Promise<Map<string, ContentEntry>> {
  const rows = await db()
    .select()
    .from(contents)
    .where(and(eq(contents.type, typeKey), inArray(contents.id, [...new Set(ids)])));
  return new Map(rows.map((row) => [row.id, entryFromRow(row)]));
}

/** 工具可以改的型別;不是的話丟一句說得清楚的錯。 */
export async function editableType(typeKey: string): Promise<AgentContentType> {
  const type = await findAgentType(typeKey);
  if (!type) throw new Error(`unknown content type "${typeKey}". Type keys look like "blog.post"; core.extensions.list shows them.`);
  if (type.isSubmission) throw new Error(`"${typeKey}" holds messages people sent in; they can't be changed`);
  return type;
}

/** 每一筆各自驗過:欄位、是不是還在、改完還合不合規則。一筆不行不影響其他筆。 */
async function planMany(type: AgentContentType, args: UpdateManyArgs): Promise<PlannedItem[]> {
  const [entries, origin] = await Promise.all([
    readEntries(type.typeKey, args.items.map((item) => item.id)),
    linkOrigin(),
  ]);
  const schema = contentDataSchema(type.ct.fields, "update", usableExtras(type));
  const seen = new Set<string>();
  return args.items.map((item, index): PlannedItem => {
    const refuse = (error: string): PlannedItem => ({ index, id: item.id, ok: false, error });
    if (seen.has(item.id)) return refuse("this id is already in the list; put all its changes in one item");
    seen.add(item.id);
    const entry = entries.get(item.id);
    if (!entry) return refuse("not_found");
    const parsed = schema.safeParse(item.data ?? {});
    if (!parsed.success) {
      return refuse(parsed.error.issues.map((i) => `data.${i.path.join(".")}: ${i.message}`).join("; "));
    }
    const plan = planUpdate(type, entry, { data: parsed.data, status: item.status }, origin);
    const problem = updateProblem(type, entry, plan);
    return problem ? refuse(problem) : { index, id: item.id, ok: true, entry, plan };
  });
}

/** 每一筆一個標題、下面是它的改動。畫不下時每一筆收成一行。 */
function manyPreview(type: AgentContentType, items: readonly PlannedItem[]): AgentPreview | undefined {
  const parts = items.flatMap((item) =>
    item.ok ? [{ title: entryTitle(type.ct, item.entry), lines: updateLines(type, item.entry, item.plan) }] : [],
  );
  const full = parts.flatMap(({ title, lines }) => [
    headingLine(title),
    ...(lines.length > 0 ? lines : [{ change: "kept" as const, text: "—" }]),
  ]);
  if (full.length <= AGENT_PREVIEW_MAX_LINES) return changePreview(full);
  return changePreview(
    parts.flatMap(({ title, lines }) => [
      headingLine(title),
      {
        change: "added" as const,
        text: lines.flatMap((l) => (l.change === "added" && l.text ? [l.text.slice(0, 120)] : [])).join(" · ").slice(0, 380) || "—",
      },
    ]),
  );
}

/** 每一筆最多列幾個警告;整批一起檢查,查詢數不隨筆數增加。 */
const ITEM_WARNINGS_MAX = 3;
const MANY_MAX_IMAGES = 20;

type ManyItemResult =
  | ({ index: number; ok: true } & Omit<WriteResult, "adminUrl">)
  | { index: number; id: string; ok: false; error: string };

export function updateManyTool(): AgentTool {
  return defineAgentTool({
    name: "core.content.update_many",
    description:
      `Change up to ${UPDATE_MANY_MAX} entries of one content type in a single call, for example to write a missing summary for each of them. ` +
      "Each item gives an id and only the fields to change (rich text as Markdown), as in that type's own update tool. " +
      "Every item is checked and saved on its own: the result lists each one by `index`, and when some fail the others are still saved, " +
      "so send only the failed ones again. Find the entries first with that type's list tool and its `filters`. " +
      'Example: { type: "blog.post", items: [{ id: "a1", data: { summary: "…" } }, { id: "b2", data: { summary: "…" } }] }',
    kind: "write",
    schema: updateManySchema,
    summarize: (args, locale: Locale) => {
      const items = typeof args === "object" && args !== null ? (args as { items?: unknown }).items : undefined;
      const count = Array.isArray(items) ? items.length : 0;
      const type = readStringArg(args, "type");
      return locale === "zh-Hant"
        ? `更新 ${count} 筆內容${type ? `(${type})` : ""}`
        : `Update ${count} ${count === 1 ? "entry" : "entries"}${type ? ` (${type})` : ""}`;
    },
    risk: async (_ctx, args) => {
      const entries = await readEntries(args.type, args.items.map((item) => item.id));
      return entriesRisk([...entries.values()], args.items.some((item) => item.status === "published"));
    },
    split: (args) => args.items.map((item) => ({ type: args.type, items: [item] })),
    subject: async (_ctx, args) => {
      const type = await editableType(args.type);
      const entries = await readEntries(args.type, args.items.map((item) => item.id));
      const subjects = [...entries.values()].map((entry) => entrySubject(type.ct, entry));
      return {
        ...(subjects.length === 1 ? { title: subjects[0]!.title } : {}),
        versions: Object.assign({}, ...subjects.map((subject) => subject.versions)) as Record<string, number>,
      };
    },
    check: async (_ctx, args) => {
      let type: AgentContentType;
      try {
        type = await editableType(args.type);
      } catch (error) {
        return (error as Error).message;
      }
      const failed = (await planMany(type, args)).flatMap((item) => (item.ok ? [] : [`items[${item.index}] (${item.id}): ${item.error}`]));
      return failed.length > 0 ? failed.join(" | ") : null;
    },
    preview: async (_ctx, args) => {
      const type = await editableType(args.type);
      return manyPreview(type, await planMany(type, args));
    },
    run: async (ctx, args) => {
      const type = await editableType(args.type);
      const provider = await contentProviderFor(ctx, type);
      const results: ManyItemResult[] = [];
      const saved: ContentEntry[] = [];
      for (const item of await planMany(type, args)) {
        if (!item.ok) {
          results.push(item);
          continue;
        }
        try {
          // 計畫是照剛讀到的那一版算的;寫入前又被改過就退回這一筆,不蓋掉。
          const updated = await provider.update(type.typeKey, item.id, item.plan.payload, {
            expectedUpdatedAt: item.entry.updatedAt,
          });
          saved.push(updated);
          results.push({
            index: item.index,
            ok: true,
            id: updated.id,
            slug: updated.slug,
            status: updated.status,
            updatedAt: updated.updatedAt,
            warnings: removedLinkWarnings(item.plan.dropped),
          });
        } catch (error) {
          results.push({ index: item.index, id: item.id, ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
      // 只有一筆(面板逐筆執行時都是)而且沒寫成:整次呼叫就是失敗,不能回一個「成功,失敗 1 筆」。
      const [only] = results;
      if (only && results.length === 1 && !only.ok) throw new Error(only.error);
      const problems = await contentWarnings(type.ct, saved, MANY_MAX_IMAGES);
      return {
        ...(args.items.length === 1 ? { adminUrl: await entryAdminUrl(type.editPath, args.items[0]!.id) } : {}),
        updated: saved.length,
        failed: results.length - saved.length,
        results: results.map((r) =>
          r.ok ? { ...r, warnings: [...r.warnings, ...(problems.get(r.id) ?? [])].slice(0, ITEM_WARNINGS_MAX) } : r,
        ),
      };
    },
  });
}

/** 確認卡用的型別名稱(後台語言)。 */
export function localizedTypeLabel(type: AgentContentType, locale: Locale): string {
  return resolveLocalizedString(type.ct.label, locale) ?? type.ct.name;
}
