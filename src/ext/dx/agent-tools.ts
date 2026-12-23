import { z } from "zod";
import { enabledManifests, manifestTypes, type AgentContentType } from "./agent-types";
import { defineAgentTool, readStringArg } from "../agent-tools";
import type { AgentTool, AgentToolCtx } from "../agent-tools";
import type { Locale } from "@/lib/i18n/index";
import type { ContentEntry, ContentProvider } from "../capabilities";
import { toTypeDef } from "./runtime";
import type { DeclarativeContentType, DeclarativeField, DeclarativeManifest } from "./manifest";
import {
  EXTRA_KEY,
  checkRichtextString,
  RICHTEXT_IMAGE_HINT,
  contentDataSchema,
  describeExtraFields,
  describeFields,
} from "./agent-field-schema";
import {
  READ_NOTE,
  changePreview,
  entriesRisk,
  entrySubject,
  entryTitle,
  readEntry,
  removedLinkWarnings,
  writeResult,
  type WriteWarning,
} from "./agent-entry";
import {
  contentProviderFor,
  localizedTypeLabel,
  planCreate,
  planUpdate,
  updateLines,
  updateProblem,
  usableExtras,
} from "./agent-write";
import { FILTERS_MAX, FILTER_OPS, filterFields, findContent } from "./content-find";
import { linkOrigin } from "./richtext-fields";
import { markdownToRichtext } from "./fields/richtext-markdown";
import { displayValue } from "./views/field-utils";
import { hasUnplaceableImage, isValidRichtextDoc, toDoc } from "./fields/richtext-schema";
import {
  RICHTEXT_EDITS_MAX,
  applyRichtextEdits,
  richtextChangePreview,
  richtextOutline,
  type RichtextEdit,
  type RichtextStep,
} from "./fields/richtext-edit";
import type { JSONContent } from "@tiptap/core";
import { resolveLocalizedString } from "@/lib/i18n/localized";
import { TRASH_KEEP_DAYS } from "@/lib/trash-window";
import type { ExtraFieldDef, ExtraFieldsSetting } from "@/lib/extra-fields";
import { getExtraFieldsSetting } from "@/lib/extra-fields-server";

// docs/spec-admin-agent.md §2 最值錢的一步:每個 declarative content type 自動長出
// list/get(read)+ create/update/delete(write)tools,schema 從 manifest fields
// 衍生。manifest 本來就是完整 schema,不該再要求任何人為 AI 重寫一次 —— 裝一個
// extension = agent 自動會操作它。
//
// ── 為什麼住在 dx/ 而且是純模組 ─────────────────────────────────────────────
// 生成規則屬於「從 manifest 衍生 declarative 行為」這一層(同 crud.ts / interpret)。
// 但**不**放進 interpret.tsx:它經 views 拉進 next/navigation,在 workers pool 測試
// 環境載不起來(同 submission.ts / schedule-jobs.ts / dashboard-cards.ts 的既有決策)。
// 「submission 到底會不會長出 create/update」是本檔最重要的正確性需求,必須能被測試
// 直接斷言,不能只存在於一個測不到的檔案裡。
//
// ── 為什麼從 declarative_extensions 列讀,而不是從 Extension 讀 ────────────────
// submission 判定需要看整份 manifest 的 publicRoutes(見 submission.ts 檔頭的規則 c),
// 而 Extension 上的 publicRoutes 已被 interpret 編譯成 matcher 函式,原始 view/
// contentType 資訊不復存在。改讀原始列 = 判定與 interpret 用的是同一份輸入,
// 兩邊不可能分叉(同 type-directory.ts 選擇讀原始列的理由)。
//
// ── write tools 什麼時候執行 ───────────────────────────────────────────────
// 由 agent-loop.ts 的 runWrite 決定:預設收進核可卡,人按下核可才執行;人選了「草稿自己存」時,
// risk 算出來是 draft 的那些直接執行。所以這裡的 risk 一律讀現在的資料,不看模型怎麼說。

/** 每頁上限,對齊 CoreContentProvider 的 PER_PAGE_CAP 與 crud.ts。 */
const MAX_PER_PAGE = 100;
const DEFAULT_PER_PAGE = 20;

/**
 * content type key(`<extId>.<typeName>`)→ tool name 的中段。
 *
 * `.` 換成 `_`(gallery.item → gallery_item),照 spec §2 的例子
 * `content.gallery_item.list`:tool name 本身以 `.` 分段,type key 內層的 `.` 若
 * 原樣保留就會讓 name 從三段變成四段,解析與展示都得多一套規則。
 *
 * 連字號換成兩個底線(social-proof.sample → social__proof_sample):extension id
 * (`^[a-z][a-z0-9-]{1,30}$`)與 content type name(`^[a-z][a-z0-9-]{0,30}$`)都可以有
 * 連字號,但 tool name 不行(AGENT_TOOL_NAME_RE)—— 以前原樣放進去,裝了 id 帶連字號、
 * 又宣告了 content type 的插件,整份 registry 就組不起來,後台 AI 助理與 MCP 一起壞。
 * 兩者的字元集都沒有底線,而且 type name 一定以字母開頭,所以一段連續的底線裡,單數個
 * 的那一段恰好含一個分隔的 `_`、其餘都是連字號 —— 換完仍然一一對應,不會有兩個 type 撞名。
 * 沒有連字號的名字跟以前一模一樣。
 */
export function contentToolSlug(extId: string, typeName: string): string {
  const safe = (part: string) => part.replaceAll("-", "__");
  return `${safe(extId)}_${safe(typeName)}`;
}

/**
 * list 回傳的單列。刻意**不**帶 `data`:一頁 100 筆完整文件會把 LLM 的脈絡塞爆,
 * 而 list 的用途是「找到那一筆」,不是「讀那一筆」——讀請走同組的 get。title 由
 * 既有的 pickTitleField/displayValue 推導(與 collection view、relation picker 同
 * 一套規則),否則列表會變成一串 nanoid,模型無從挑選。
 */
export interface AgentContentSummary {
  id: string;
  title: string;
  slug: string | null;
  status: "draft" | "published";
  locale?: string;
  updatedAt: number;
  /** list 有指定 fields 時:那幾個欄位的值(長的截斷)。 */
  values?: Record<string, unknown>;
}

/** list 的 values 每一格最多幾個字。 */
const LIST_VALUE_MAX = 200;

function listValue(field: DeclarativeField, value: unknown): unknown {
  if (value === undefined || typeof value === "number" || typeof value === "boolean") return value;
  const isText = typeof value === "string" || field.type === "richtext";
  const text = isText ? displayValue(field, value) : JSON.stringify(value);
  if (text.length > LIST_VALUE_MAX) return `${text.slice(0, LIST_VALUE_MAX)}…`;
  return isText ? text : value;
}

function toSummary(
  ct: DeclarativeContentType,
  entry: ContentEntry,
  fields: readonly string[] = [],
): AgentContentSummary {
  const wanted = ct.fields.filter((field) => fields.includes(field.key));
  return {
    id: entry.id,
    title: entryTitle(ct, entry),
    slug: entry.slug,
    status: entry.status,
    locale: entry.locale,
    updatedAt: entry.updatedAt,
    ...(wanted.length > 0
      ? { values: Object.fromEntries(wanted.map((field) => [field.key, listValue(field, entry.data[field.key])])) }
      : {}),
  };
}

/** 排序鍵:宣告過的欄位 + 兩個 row 時戳。限成 enum 讓模型不必猜。 */
function sortSchema(ct: DeclarativeContentType): z.ZodType<string> {
  const keys: string[] = [
    ...ct.fields.map((f) => f.key),
    "createdAt",
    "updatedAt",
  ];
  return z.enum(keys);
}

/** 人類可讀的 type 標題(給 LLM 看的 description 用;locale-agnostic 取 en)。摘要給人看,用 localizedTypeLabel。 */
function typeLabel(ct: DeclarativeContentType): string {
  return resolveLocalizedString(ct.label, "en") ?? ct.name;
}

/**
 * update 摘要的括號段:`(id: abc;3 個欄位)`。
 *
 * id 或 data 任一缺席就整段省略 —— 摘要收到的是模型未經驗證的 input(見
 * AgentTool.summarize),半句「(id: ;0 個欄位)」比沒有括號更難讀,也更容易讓
 * admin 誤以為那是真的參數。
 */
function updateTarget(args: unknown, locale: Locale): string {
  const id = readStringArg(args, "id");
  const data =
    typeof args === "object" && args !== null
      ? (args as { data?: unknown }).data
      : undefined;
  const fieldCount =
    typeof data === "object" && data !== null && !Array.isArray(data)
      ? Object.keys(data).length
      : -1;
  if (id.length === 0 || fieldCount < 0) return "";
  return locale === "zh-Hant"
    ? `(id: ${id};${fieldCount} 個欄位)`
    : ` (id: ${id}; ${fieldCount} fields)`;
}

/** 這個型別(含 group / repeater / blocks 裡的子欄位)有沒有 media 或 gallery 欄位。 */
function hasMediaField(ct: DeclarativeContentType): boolean {
  const isImage = (field: { type: string }) => field.type === "media" || field.type === "gallery";
  return ct.fields.some(
    (field) =>
      isImage(field) ||
      (field.fields ?? []).some(isImage) ||
      (field.blocks ?? []).some((block) => block.fields.some(isImage)),
  );
}

/**
 * 1.60.0:create/update 說明裡關於圖片的那一句。只在型別真的有 media 欄位時出現 ——
 * 模型拿到網址會直接塞進欄位,這句話告訴它先上傳、再給 key。
 */
const MEDIA_NOTE =
  "Image (media) fields take a media key such as core/2026/09/abc123.jpg, not a URL: " +
  "upload the picture with core.media.upload (or find an existing one with core.media.list) and pass the `key` it returns. ";

/** edit_text 的一個區塊:一段 Markdown,或一個 Tiptap 節點。放不進去的當場退回。 */
const richtextBlockSchema = z
  .union([z.string().min(1), z.record(z.string(), z.unknown())])
  .superRefine((block, ctx) => {
    const problem =
      typeof block === "string" ? checkRichtextString(block) : hasUnplaceableImage(block) ? RICHTEXT_IMAGE_HINT : null;
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });

/** get 的 blocks:讀內文的一段。 */
export const blockRangeSchema = z
  .object({
    from: z.number().int().min(0),
    count: z.number().int().min(1).max(100).optional(),
    field: z.string().min(1).optional().describe("Needed only when the type has more than one rich text field."),
  })
  .strict();

const WRITE_RESULT_NOTE =
  "Returns id, slug, status, updatedAt, adminUrl and `warnings` (dead internal links, pictures without alt text, deleted relations) worth fixing. ";

/**
 * edit_text 的一個修改。刻意是一個扁平的物件而不是三種形狀的 union:工具參數的 JSON Schema
 * 越平,各家模型填對的機率越高;「insert / replace 要帶 blocks」用一條 refine 表達。
 */
const richtextEditSchema = z
  .object({
    op: z.enum(["insert", "replace", "remove"]),
    index: z.number().int().min(0).optional().describe("0-based position of the block this edit points at. Prefer `match`; give both to make sure the block is still the one you mean."),
    match: z
      .string()
      .min(1)
      .optional()
      .describe("A few words that appear in exactly one block (for an image: its alt text or file name)."),
    position: z
      .enum(["before", "after", "start", "end"])
      .optional()
      .describe('insert only. Default "after" the block; "start" / "end" of the field need no index or match.'),
    blocks: z
      .array(richtextBlockSchema)
      .min(1)
      .max(RICHTEXT_EDITS_MAX)
      .optional()
      .describe("insert / replace: the new blocks, each a string of Markdown (one paragraph, heading, list, picture…) or a Tiptap node."),
  })
  .strict()
  .refine((edit) => edit.op === "remove" || edit.blocks !== undefined, {
    message: "insert and replace need `blocks`",
  });

/** schema 驗過的修改 → applyRichtextEdits 吃的形狀;Markdown 在這裡變成節點。 */
function toRichtextEdit(
  edit: z.output<typeof richtextEditSchema>,
  toNodes: (block: string | JSONContent) => JSONContent[],
): RichtextEdit {
  const target = {
    ...(edit.index === undefined ? {} : { index: edit.index }),
    ...(edit.match === undefined ? {} : { match: edit.match }),
  };
  if (edit.op === "remove") return { op: "remove", ...target };
  const blocks = ((edit.blocks ?? []) as (string | JSONContent)[]).flatMap(toNodes);
  return edit.op === "replace"
    ? { op: "replace", ...target, blocks }
    : { op: "insert", ...target, blocks, ...(edit.position ? { position: edit.position } : {}) };
}

type PlannedText =
  | { ok: true; doc: JSONContent; steps: RichtextStep[]; entry: ContentEntry; warnings: WriteWarning[] }
  | { ok: false; error: string };

/** 把修改套到這一筆現在的內文上:成功回新文件,否則回一句給模型看的原因。 */
async function plannedRichtext(
  provider: ContentProvider,
  type: string,
  args: { id: string; field: string; edits: readonly z.output<typeof richtextEditSchema>[] },
): Promise<PlannedText> {
  const [entry, origin] = await Promise.all([provider.get(type, args.id), linkOrigin()]);
  if (!entry) return { ok: false, error: `not_found: ${args.id}` };
  const dropped: string[] = [];
  const edits = args.edits.map((edit) =>
    toRichtextEdit(edit, (block) => {
      if (typeof block !== "string") return [block];
      const parsed = markdownToRichtext(block, { origin });
      dropped.push(...parsed.droppedLinks);
      return parsed.doc.content ?? [];
    }),
  );
  const planned = applyRichtextEdits(toDoc(entry.data[args.field]), edits);
  if (!planned.ok) return planned;
  return isValidRichtextDoc(planned.doc)
    ? { ...planned, entry, warnings: removedLinkWarnings(dropped.map((href) => ({ field: args.field, href }))) }
    : { ok: false, error: "blocks: not a valid rich text block. See the field description for the allowed nodes." };
}

/** edit_text 摘要的括號段:`(id: abc;新增 1 處、移除 1 處)`。讀的是未經驗證的 input。 */
function editTextTarget(args: unknown, locale: Locale): string {
  const id = readStringArg(args, "id");
  const edits =
    typeof args === "object" && args !== null && Array.isArray((args as { edits?: unknown }).edits)
      ? ((args as { edits: unknown[] }).edits)
      : [];
  const count = (op: string) =>
    edits.filter((e) => typeof e === "object" && e !== null && (e as { op?: unknown }).op === op).length;
  const zh = locale === "zh-Hant";
  const parts = [
    [count("insert"), zh ? "新增" : "add"],
    [count("replace"), zh ? "改寫" : "rewrite"],
    [count("remove"), zh ? "移除" : "remove"],
  ]
    .filter(([n]) => (n as number) > 0)
    .map(([n, verb]) => (zh ? `${verb} ${n} 處` : `${verb} ${n}`));
  if (id.length === 0 || parts.length === 0) return "";
  return zh ? `(id: ${id};${parts.join("、")})` : ` (id: ${id}; ${parts.join(", ")})`;
}

/**
 * 為單一 declarative content type 產生 agent tools。
 *
 * `isSubmission`(收件匣型別)由呼叫端依整份 manifest 判定後傳入 —— 判定需要看
 * publicRoutes,本函式只拿得到單一 content type(與 buildCrudRoutes 同簽章理由)。
 * 收件匣的收窄與 crud.ts 對齊:**不生成 create 與 update**。
 *   - update:別人寄來的訊息不可變(crud.ts 已把 PUT 收窄成 403)。
 *   - create:crud.ts 保留 POST,是因為那是匿名訪客投遞表單的入口;而 agent 站在
 *     站方這一側,「代替訪客偽造一封來信」在語意上不成立,長出這個 tool 只會給
 *     模型一個製造假資料的機會。
 *   - list/get/delete 照舊 —— delete 尤其要留,既有的 schedule[] deleteOlderThan
 *     保留策略就是走同一個 provider.delete。
 *
 * `extraFields`(1.60.0):這個型別在設定頁加的額外欄位。create/update 的 data 因此多一個
 * `extra`,寫入前照 crud.ts 的規則整理(見 mergedExtra)。
 */
export function contentTypeAgentTools(
  extId: string,
  ct: DeclarativeContentType,
  isSubmission = false,
  extraFields: readonly ExtraFieldDef[] = [],
  /** 後台編輯頁的路徑(agent-types.ts adminEditPath);null = 沒有後台頁。 */
  editPath: string | null = null,
): AgentTool[] {
  const type: AgentContentType = {
    typeKey: `${extId}.${ct.name}`,
    extId,
    ct,
    isSubmission,
    extraFields,
    editPath,
  };
  const def = toTypeDef(extId, ct);
  const slug = contentToolSlug(extId, ct.name);
  const label = typeLabel(ct);
  const extras = usableExtras(type);
  const fieldKeys = ct.fields.map((f) => f.key);
  const providerFor = (ctx: AgentToolCtx) => contentProviderFor(ctx, type);
  const fieldsDoc = [describeFields(ct.fields), describeExtraFields(extras)]
    .filter((part) => part.length > 0)
    .join("; ");
  const mediaNote = hasMediaField(ct) ? MEDIA_NOTE : "";
  const noun = isSubmission ? "submission" : "entry";

  const readTools: AgentTool[] = [
    defineAgentTool({
      name: `content.${slug}.list`,
      description:
        `List or find "${label}" (${def.type}) entries, newest first by default. ` +
        `Returns a summary per ${noun} (id, title, slug, status, locale, updatedAt) plus the total count; ` +
        `\`fields\` adds the values of those fields (long ones cut short), and content.${slug}.get reads a whole ${noun}. ` +
        `\`filters\` find the ones you need in one call instead of reading each: ` +
        `[{ field: "${ct.fields.find((f) => !f.required)?.key ?? "updatedAt"}", is: "empty" }]. ` +
        `\`is\` is one of empty, not_empty, equals, contains (words in text, an id in a relation list), from, to ` +
        `(dates such as 2026-10-01, or numbers; both ends included). All filters must match. ` +
        `At most ${MAX_PER_PAGE} per call; when nextCursor is not null, pass it as \`cursor\` for the next page.`,
      kind: "read",
      schema: z
        .object({
          page: z.number().int().min(1).optional(),
          perPage: z.number().int().min(1).max(MAX_PER_PAGE).optional(),
          cursor: z.string().min(1).max(2000).optional(),
          status: z.enum(["draft", "published"]).optional(),
          locale: z.string().min(1).max(35).optional(),
          filters: z
            .array(
              z
                .object({
                  field: z.enum(filterFields(ct, extras)),
                  is: z.enum(FILTER_OPS),
                  value: z.union([z.string().max(500), z.number(), z.boolean()]).optional(),
                })
                .strict(),
            )
            .max(FILTERS_MAX)
            .optional(),
          sort: sortSchema(ct).optional(),
          dir: z.enum(["asc", "desc"]).optional(),
          fields: z.array(z.enum(fieldKeys)).max(6).optional(),
        })
        .strict(),
      run: async (_ctx, args) => {
        const { fields, perPage = DEFAULT_PER_PAGE, ...query } = args;
        const { entries, total, nextCursor } = await findContent(def.type, ct, extras, { ...query, perPage });
        return { items: entries.map((e) => toSummary(ct, e, fields)), total, nextCursor };
      },
    }),
    defineAgentTool({
      name: `content.${slug}.get`,
      description:
        `Read one "${label}" (${def.type}) ${noun} by id, including every field value. ` +
        (fieldKeys.length > 0 && ct.fields.some((f) => f.type === "richtext") ? READ_NOTE : "Give `fields` to read only some fields. ") +
        `Ids come from content.${slug}.list or core.content.search. Returns null when there is no such ${noun}. ` +
        `Fields: ${fieldsDoc}`,
      kind: "read",
      ...(ct.fields.some((f) => f.type === "richtext")
        ? {
            moreHint: `For rich text it is easier to read by paragraph: call content.${slug}.get with the same id and blocks: { from: 0 }, and continue from the \`next\` it returns.`,
          }
        : {}),
      schema: z
        .object({
          id: z.string().min(1),
          fields: z.array(z.enum(extras.length > 0 ? [...fieldKeys, EXTRA_KEY] : fieldKeys)).min(1).optional(),
          format: z.enum(["markdown", "json"]).optional(),
          blocks: blockRangeSchema.optional(),
        })
        .strict(),
      run: async (ctx, args) => {
        const provider = await providerFor(ctx);
        const entry = await provider.get(def.type, args.id);
        return entry ? readEntry(ct, entry, args) : null;
      },
    }),
  ];

  const deleteTool = defineAgentTool({
    name: `content.${slug}.delete`,
    description:
      `Move one "${label}" (${def.type}) ${noun} to the trash by id. It disappears from the site and from every tool at once. ` +
      `A person can restore it from the trash in the admin for ${TRASH_KEEP_DAYS} days (it comes back as a draft); after that it is gone for good.`,
    kind: "write",
    risk: "sensitive",
    subject: async (ctx, args) => entrySubject(ct, await (await providerFor(ctx)).get(def.type, args.id)),
    schema: z.object({ id: z.string().min(1) }).strict(),
    summarize: (args, locale) => {
      const l = localizedTypeLabel(type, locale);
      const id = readStringArg(args, "id");
      if (locale === "zh-Hant") {
        // 還原期限留在最後:確認卡只有一行,最重的那句話要在句尾被讀到。
        return id
          ? `把一筆「${l}」移到垃圾桶(id: ${id})—— ${TRASH_KEEP_DAYS} 天內可以還原`
          : `把一筆「${l}」移到垃圾桶 —— ${TRASH_KEEP_DAYS} 天內可以還原`;
      }
      return id
        ? `Move one "${l}" entry (id: ${id}) to the trash — can be restored for ${TRASH_KEEP_DAYS} days`
        : `Move one "${l}" entry to the trash — can be restored for ${TRASH_KEEP_DAYS} days`;
    },
    run: async (ctx, args) => {
      const provider = await providerFor(ctx);
      const existing = await provider.get(def.type, args.id);
      // 不存在就當場說清楚。讓 provider.delete 靜默成功會讓確認卡回報「已刪除」,
      // 而其實什麼都沒發生 —— 對確認制而言,那是最糟的一種回報。
      if (!existing) throw new Error(`not_found: ${args.id}`);
      await provider.delete(def.type, args.id);
      return { deleted: args.id, inTrashForDays: TRASH_KEEP_DAYS };
    },
  });

  if (isSubmission) return [...readTools, deleteTool];

  // 1.70.0:有 richtext 欄位的型別多一個 edit_text —— 改內文的一部分,不必整份重寫。
  const richtextKeys = ct.fields.filter((f) => f.type === "richtext").map((f) => f.key);
  const editTextSchema = z
    .object({
      id: z.string().min(1),
      field: z.enum(richtextKeys.length > 0 ? richtextKeys : [""]),
      edits: z.array(richtextEditSchema).min(1).max(RICHTEXT_EDITS_MAX),
    })
    .strict();
  const editTextTools: AgentTool[] =
    richtextKeys.length === 0
      ? []
      : [
          defineAgentTool({
            name: `content.${slug}.edit_text`,
            description:
              `Change part of a rich text field of one "${label}" (${def.type}) entry without sending the rest again: ` +
              `insert, replace or remove whole blocks (paragraphs, headings, images, lists). ` +
              `Use this instead of content.${slug}.update for any change to text that already exists, ` +
              `such as putting an image between two paragraphs or rewriting one paragraph. ` +
              `Each edit points at a block with \`match\` or \`index\`; every edit refers to the field as it is before this call. ` +
              `New blocks are Markdown strings; a picture is "![what it shows](/api/files/<media key>)". ` +
              `If a block can't be found, the error lists the blocks. Returns the new list of blocks ` +
              `(index, type, first words). Rich text fields: ${richtextKeys.join(", ")}.`,
            kind: "write",
            risk: async (ctx, args) => entriesRisk([await (await providerFor(ctx)).get(def.type, args.id)], false),
            subject: async (ctx, args) => entrySubject(ct, await (await providerFor(ctx)).get(def.type, args.id)),
            schema: editTextSchema,
            summarize: (args, locale) => {
              const l = localizedTypeLabel(type, locale);
              const target = editTextTarget(args, locale);
              return locale === "zh-Hant" ? `修改一筆「${l}」的內文${target}` : `Edit the text of one "${l}" entry${target}`;
            },
            check: async (ctx, args) => {
              const planned = await plannedRichtext(await providerFor(ctx), def.type, args);
              return planned.ok ? null : planned.error;
            },
            preview: async (ctx, args) => {
              const planned = await plannedRichtext(await providerFor(ctx), def.type, args);
              return planned.ok ? richtextChangePreview(planned.steps) : undefined;
            },
            run: async (ctx, args) => {
              const provider = await providerFor(ctx);
              const planned = await plannedRichtext(provider, def.type, args);
              if (!planned.ok) throw new Error(planned.error);
              const updated = await provider.update(def.type, args.id, { [args.field]: planned.doc }, {
                // 整個欄位會換成算好的這一份:讀到之後又被改過就不寫。
                expectedUpdatedAt: planned.entry.updatedAt,
              });
              const result = await writeResult(ct, editPath, updated);
              return {
                ...result,
                warnings: [...planned.warnings, ...result.warnings],
                field: args.field,
                // 回大綱而不是整筆:下一個修改需要的是「現在有哪些區塊」,不是整篇文章再讀一次。
                blocks: richtextOutline(toDoc(updated.data[args.field])),
              };
            },
          }),
        ];

  return [
    ...readTools,
    defineAgentTool({
      name: `content.${slug}.create`,
      description:
        `Create a new "${label}" (${def.type}) entry. Defaults to draft status. ` +
        `The slug is derived automatically unless given. ${WRITE_RESULT_NOTE}${mediaNote}Fields: ${fieldsDoc}`,
      kind: "write",
      // 只新增一筆,不動任何既有資料(外部 AI App 據此少一次警告,見 AgentTool.destructive)。
      destructive: false,
      risk: async (_ctx, args) => (args.status === "published" ? "live" : "draft"),
      subject: async (_ctx, args) => {
        const title = entryTitle(ct, { id: "", slug: args.slug ?? null, data: args.data });
        return title ? { title } : {};
      },
      schema: z
        .object({
          data: contentDataSchema(ct.fields, "create", extras),
          status: z.enum(["draft", "published"]).optional(),
          slug: z.string().min(1).optional(),
        })
        .strict(),
      summarize: (_args, locale) => {
        const l = localizedTypeLabel(type, locale);
        return locale === "zh-Hant"
          ? `建立一筆新的「${l}」`
          : `Create a new "${l}" entry`;
      },
      run: async (ctx, args) => {
        const provider = await providerFor(ctx);
        const plan = planCreate(type, args, await linkOrigin());
        return writeResult(ct, editPath, await provider.create(def.type, plan.payload), plan.dropped);
      },
    }),
    defineAgentTool({
      name: `content.${slug}.update`,
      description:
        `Update one "${label}" (${def.type}) entry by id. Only the fields given in \`data\` change; ` +
        `everything else keeps its current value, so read the entry first only when you need the old values. ` +
        WRITE_RESULT_NOTE +
        (extras.length > 0
          ? `Inside data.${EXTRA_KEY}, only the keys given change; null clears one. `
          : "") +
        `${mediaNote}Fields: ${fieldsDoc}`,
      kind: "write",
      risk: async (ctx, args) =>
        entriesRisk([await (await providerFor(ctx)).get(def.type, args.id)], args.status === "published"),
      subject: async (ctx, args) => entrySubject(ct, await (await providerFor(ctx)).get(def.type, args.id)),
      schema: z
        .object({
          id: z.string().min(1),
          data: contentDataSchema(ct.fields, "update", extras),
          status: z.enum(["draft", "published"]).optional(),
        })
        .strict(),
      summarize: (args, locale) => {
        const l = localizedTypeLabel(type, locale);
        const target = updateTarget(args, locale);
        return locale === "zh-Hant"
          ? `更新一筆「${l}」${target}`
          : `Update one "${l}" entry${target}`;
      },
      check: async (ctx, args) => {
        const entry = await (await providerFor(ctx)).get(def.type, args.id);
        if (!entry) return `not_found: ${args.id}`;
        return updateProblem(type, entry, planUpdate(type, entry, args, await linkOrigin()));
      },
      preview: async (ctx, args) => {
        const entry = await (await providerFor(ctx)).get(def.type, args.id);
        return entry ? changePreview(updateLines(type, entry, planUpdate(type, entry, args, await linkOrigin()))) : undefined;
      },
      run: async (ctx, args) => {
        const provider = await providerFor(ctx);
        const entry = await provider.get(def.type, args.id);
        if (!entry) throw new Error(`not_found: ${args.id}`);
        const plan = planUpdate(type, entry, args, await linkOrigin());
        return writeResult(ct, editPath, await provider.update(def.type, args.id, plan.payload, { expectedUpdatedAt: entry.updatedAt }), plan.dropped);
      },
    }),
    ...editTextTools,
    deleteTool,
  ];
}

/**
 * 整份 manifest → agent tools。submission 判定在此做一次,往下傳 —— 與 interpret
 * 對 admin/public/API 三個 surface 的處理方式相同(判定一次,不可能分叉)。
 */
export function manifestAgentTools(
  manifest: DeclarativeManifest,
  extraFields: ExtraFieldsSetting = {},
): AgentTool[] {
  return manifestTypes(manifest, extraFields).flatMap((type) =>
    contentTypeAgentTools(type.extId, type.ct, type.isSubmission, type.extraFields, type.editPath),
  );
}

/**
 * 所有 enabled declarative extension 的 content type tools。
 *
 * 壞掉的列(非 JSON / manifest 驗不過)一律跳過,絕不 throw:agent 面板不該因為
 * 某個 extension 的資料有問題就整個打不開(同 loader §5 的紀律)。
 *
 * 已知的一處與 loader 不一致:loader 會跳過「id 與 code extension 撞名」的
 * declarative 列(core-v2 §3.3),這裡不會 —— 判定需要 import extensions/registry,
 * 而那條 import 鏈有既有的 module-init TDZ 問題(見 dx/runtime.ts 對 lazy import
 * loader 的說明)。影響很小:撞名本身已是 loader 會記錄的錯誤狀態,而後果只是多出
 * 幾個指向孤兒 contents 列的 tool。若 Phase C 之後覺得這道縫該補,正確做法是讓
 * loader 匯出一份「被跳過的 id」清單,而不是在這裡再重算一次撞名判定。
 */
export async function listDeclarativeAgentTools(): Promise<AgentTool[]> {
  const [manifests, extraFields] = await Promise.all([
    // 2.0:只給 loader 會載入的插件(啟用且 coreApi 相容)的 tool。
    enabledManifests(),
    // 1.60.0:額外欄位的定義一次讀齊(壞值當空,見 parseExtraFieldsSetting)。
    getExtraFieldsSetting(),
  ]);
  return manifests.flatMap((manifest) => manifestAgentTools(manifest, extraFields));
}
