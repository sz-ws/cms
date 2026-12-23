import { z } from "zod";
import { enabledCompatibleManifests } from "./enabled-manifests";
import { defineAgentTool, readStringArg } from "../agent-tools";
import type { AgentTool, AgentToolCtx } from "../agent-tools";
import type { Locale } from "@/lib/i18n/index";
import type { ContentEntry, ContentProvider, ContentTypeDef } from "../capabilities";
import { toTypeDef } from "./runtime";
import { parseManifest } from "./manifest";
import type { DeclarativeContentType, DeclarativeManifest } from "./manifest";
import { submissionTypeNames } from "./submission";
import {
  EXTRA_KEY,
  RICHTEXT_IMAGE_HINT,
  contentDataSchema,
  describeExtraFields,
  describeFields,
} from "./agent-field-schema";
import { displayValue, pickTitleField } from "./views/field-utils";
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
import {
  coerceExtraValues,
  readExtraValues,
  withCoercedExtra,
  type ExtraFieldDef,
  type ExtraFieldsSetting,
} from "@/lib/extra-fields";
import { getExtraFieldsSetting } from "@/lib/extra-fields-server";
import { agentWriteScope } from "@/lib/write-origin";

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
// ── write tools 在 Phase A 的地位 ──────────────────────────────────────────
// create/update/delete 都帶 kind:"write" 並實作了 execute,但**沒有任何** loop 內
// 執行 write 的路徑 —— 那條路徑不存在,而且照 spec §1.2 它永遠不該存在。write 只會
// 在 Phase C 的 /execute(人工按下確認後、重新驗 schema、重新驗 admin、記 audit)
// 被呼叫。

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

/** tool 執行時取得 content provider,並註冊 type def 供 provider 驗證(同 crud.ts)。 */
async function contentProvider(
  ctx: AgentToolCtx,
  def: ContentTypeDef,
): Promise<ContentProvider> {
  const provider = ctx.services.providers.get<ContentProvider>("content");
  await provider.ensureType(def);
  return provider;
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
}

function toSummary(
  ct: DeclarativeContentType,
  entry: ContentEntry,
): AgentContentSummary {
  const titleField = pickTitleField(ct.fields, ct.slugField);
  const raw = titleField ? entry.data[titleField.key] : undefined;
  const title =
    (titleField ? displayValue(titleField, raw) : "").trim() ||
    entry.slug ||
    entry.id;
  return {
    id: entry.id,
    title,
    slug: entry.slug,
    status: entry.status,
    locale: entry.locale,
    updatedAt: entry.updatedAt,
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

/** 人類可讀的 type 標題(給 LLM 看的 description 用;locale-agnostic 取 en)。 */
function typeLabel(ct: DeclarativeContentType): string {
  return resolveLocalizedString(ct.label, "en") ?? ct.name;
}

/**
 * 同一個標題,但解成 admin 的介面語言 —— 確認卡摘要(summarize)用。
 *
 * 與上面那支分開,是因為兩邊的讀者不同:description 給 LLM 看,固定英文才不會讓
 * prompt 的語言隨站台設定飄移;摘要給人看,一個標了 `{ "zh-Hant": "作品" }` 的
 * manifest 就該在卡片上寫「作品」,而不是它的英文名。
 */
function localizedTypeLabel(ct: DeclarativeContentType, locale: Locale): string {
  return resolveLocalizedString(ct.label, locale) ?? ct.name;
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

/**
 * 1.60.0:update 時的 data.extra —— 先把既有的 extra 合併進來,再依定義整理。
 *
 * provider 的 update 只做 top-level 淺合併,data.extra 會整包替換;直接照送的話,模型只改
 * 一個額外欄位,其他額外欄位就被清掉了。這裡讓它跟 description 那句「只有給的欄位會變」
 * 一致:沒提到的 key 保持原值,null 清掉那一格(coerceExtraValues 會丟掉 null)。
 */
async function mergedExtra(
  provider: ContentProvider,
  type: string,
  id: string,
  defs: readonly ExtraFieldDef[],
  incoming: unknown,
): Promise<Record<string, unknown>> {
  const existing = await provider.get(type, id);
  const current = readExtraValues(existing?.data[EXTRA_KEY]);
  return coerceExtraValues(defs, { ...current, ...readExtraValues(incoming) });
}

/**
 * 寫入的結果附上這次留下的版本 id(revisionId)。版本紀錄關著就不附。取第一筆:provider 先留版本
 * 才派送 hook,hook 若又寫了別的內容,排在後面。
 */
function withRevisionId<T extends object>(result: T): T & { revisionId?: string } {
  const captured = agentWriteScope()?.revisions[0];
  return captured ? { ...result, revisionId: captured.id } : result;
}

/** edit_text 的一個區塊:一段純文字,或一個 Tiptap 節點。圖片認不出來的當場退回。 */
const richtextBlockSchema = z
  .union([z.string().min(1), z.record(z.string(), z.unknown())])
  .refine((block) => typeof block === "string" || !hasUnplaceableImage(block), {
    message: RICHTEXT_IMAGE_HINT,
  });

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
      .describe("insert / replace: the new blocks, each a plain string (one paragraph) or a Tiptap node."),
  })
  .strict()
  .refine((edit) => edit.op === "remove" || edit.blocks !== undefined, {
    message: "insert and replace need `blocks`",
  });

/** schema 驗過的修改 → applyRichtextEdits 吃的形狀。 */
function toRichtextEdit(edit: z.output<typeof richtextEditSchema>): RichtextEdit {
  const target = {
    ...(edit.index === undefined ? {} : { index: edit.index }),
    ...(edit.match === undefined ? {} : { match: edit.match }),
  };
  if (edit.op === "remove") return { op: "remove", ...target };
  const blocks = (edit.blocks ?? []) as (string | JSONContent)[];
  return edit.op === "replace"
    ? { op: "replace", ...target, blocks }
    : { op: "insert", ...target, blocks, ...(edit.position ? { position: edit.position } : {}) };
}

/** 把修改套到這一筆現在的內文上:成功回新文件,否則回一句給模型看的原因。 */
async function plannedRichtext(
  provider: ContentProvider,
  type: string,
  args: { id: string; field: string; edits: readonly z.output<typeof richtextEditSchema>[] },
): Promise<{ ok: true; doc: JSONContent; steps: RichtextStep[] } | { ok: false; error: string }> {
  const entry = await provider.get(type, args.id);
  if (!entry) return { ok: false, error: `not_found: ${args.id}` };
  const planned = applyRichtextEdits(toDoc(entry.data[args.field]), args.edits.map(toRichtextEdit));
  if (!planned.ok) return planned;
  return isValidRichtextDoc(planned.doc)
    ? planned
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
): AgentTool[] {
  const def = toTypeDef(extId, ct);
  const slug = contentToolSlug(extId, ct.name);
  const label = typeLabel(ct);
  // 宣告欄位剛好叫 extra 的型別不收額外欄位(見 contentDataSchema)。
  const extras = ct.fields.some((f) => f.key === EXTRA_KEY) ? [] : extraFields;
  const fieldsDoc = [describeFields(ct.fields), describeExtraFields(extras)]
    .filter((part) => part.length > 0)
    .join("; ");
  const mediaNote = hasMediaField(ct) ? MEDIA_NOTE : "";
  const noun = isSubmission ? "submission" : "entry";

  const readTools: AgentTool[] = [
    defineAgentTool({
      name: `content.${slug}.list`,
      description:
        `List "${label}" (${def.type}) entries, newest first by default. ` +
        `Returns a summary per ${noun} (id, title, slug, status, locale, updatedAt) plus the total count — ` +
        `use content.${slug}.get for the full field values. Paginated; perPage is capped at ${MAX_PER_PAGE}.`,
      kind: "read",
      schema: z
        .object({
          page: z.number().int().min(1).optional(),
          perPage: z.number().int().min(1).max(MAX_PER_PAGE).optional(),
          status: z.enum(["draft", "published"]).optional(),
          sort: sortSchema(ct).optional(),
          dir: z.enum(["asc", "desc"]).optional(),
        })
        .strict(),
      run: async (ctx, args) => {
        const provider = await contentProvider(ctx, def);
        const { items, total } = await provider.query(def.type, {
          filter: args.status ? { status: args.status } : undefined,
          sort: args.sort
            ? { field: args.sort, dir: args.dir ?? "desc" }
            : undefined,
          page: args.page ?? 1,
          perPage: args.perPage ?? DEFAULT_PER_PAGE,
        });
        return { items: items.map((e) => toSummary(ct, e)), total };
      },
    }),
    defineAgentTool({
      name: `content.${slug}.get`,
      description:
        `Read one "${label}" (${def.type}) ${noun} by id, including every field value. ` +
        `Ids come from content.${slug}.list or core.content.search. Returns null when there is no such ${noun}. ` +
        `Fields: ${fieldsDoc}`,
      kind: "read",
      schema: z.object({ id: z.string().min(1) }).strict(),
      run: async (ctx, args) => {
        const provider = await contentProvider(ctx, def);
        return provider.get(def.type, args.id);
      },
    }),
  ];

  const deleteTool = defineAgentTool({
    name: `content.${slug}.delete`,
    description:
      `Permanently delete one "${label}" (${def.type}) ${noun} by id. This cannot be undone.`,
    kind: "write",
    schema: z.object({ id: z.string().min(1) }).strict(),
    summarize: (args, locale) => {
      const l = localizedTypeLabel(ct, locale);
      const id = readStringArg(args, "id");
      if (locale === "zh-Hant") {
        // 「無法復原」留在最後:確認卡只有一行,最重的那句話要在句尾被讀到。
        return id
          ? `永久刪除一筆「${l}」(id: ${id})—— 無法復原`
          : `永久刪除一筆「${l}」—— 無法復原`;
      }
      return id
        ? `Permanently delete one "${l}" entry (id: ${id}) — cannot be undone`
        : `Permanently delete one "${l}" entry — cannot be undone`;
    },
    run: async (ctx, args) => {
      const provider = await contentProvider(ctx, def);
      const existing = await provider.get(def.type, args.id);
      // 不存在就當場說清楚。讓 provider.delete 靜默成功會讓確認卡回報「已刪除」,
      // 而其實什麼都沒發生 —— 對確認制而言,那是最糟的一種回報。
      if (!existing) throw new Error(`not_found: ${args.id}`);
      await provider.delete(def.type, args.id);
      return { deleted: args.id };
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
              `An image block is { type: "image", attrs: { src: "/api/files/<media key>", alt: "..." } }. ` +
              `If a block can't be found, the error lists the blocks. Returns the new list of blocks ` +
              `(index, type, first words). Rich text fields: ${richtextKeys.join(", ")}.`,
            kind: "write",
            schema: editTextSchema,
            summarize: (args, locale) => {
              const l = localizedTypeLabel(ct, locale);
              const target = editTextTarget(args, locale);
              return locale === "zh-Hant" ? `修改一筆「${l}」的內文${target}` : `Edit the text of one "${l}" entry${target}`;
            },
            check: async (ctx, args) => {
              const planned = await plannedRichtext(await contentProvider(ctx, def), def.type, args);
              return planned.ok ? null : planned.error;
            },
            preview: async (ctx, args) => {
              const planned = await plannedRichtext(await contentProvider(ctx, def), def.type, args);
              return planned.ok ? richtextChangePreview(planned.steps) : undefined;
            },
            run: async (ctx, args) => {
              const provider = await contentProvider(ctx, def);
              const planned = await plannedRichtext(provider, def.type, args);
              if (!planned.ok) throw new Error(planned.error);
              const updated = await provider.update(def.type, args.id, { [args.field]: planned.doc });
              // 回大綱而不是整筆:下一個修改需要的是「現在有哪些區塊」,不是整篇文章再讀一次。
              return withRevisionId({ id: args.id, field: args.field, blocks: richtextOutline(toDoc(updated.data[args.field])) });
            },
          }),
        ];

  return [
    ...readTools,
    defineAgentTool({
      name: `content.${slug}.create`,
      description:
        `Create a new "${label}" (${def.type}) entry. Defaults to draft status. ` +
        `The slug is derived automatically unless given. ${mediaNote}Fields: ${fieldsDoc}`,
      kind: "write",
      // 只新增一筆,不動任何既有資料(外部 AI App 據此少一次警告,見 AgentTool.destructive)。
      destructive: false,
      schema: z
        .object({
          data: contentDataSchema(ct.fields, "create", extras),
          status: z.enum(["draft", "published"]).optional(),
          slug: z.string().min(1).optional(),
        })
        .strict(),
      summarize: (_args, locale) => {
        const l = localizedTypeLabel(ct, locale);
        return locale === "zh-Hant"
          ? `建立一筆新的「${l}」`
          : `Create a new "${l}" entry`;
      },
      run: async (ctx, args) => {
        const provider = await contentProvider(ctx, def);
        const created = await provider.create(def.type, {
          // 額外欄位照 crud.ts 的規則整理(沒有定義的 key 丟掉、空值丟掉)。沒有額外欄位時
          // 不碰:宣告欄位剛好叫 extra 的型別,那一格是插件自己的。
          ...(extras.length > 0 ? withCoercedExtra(extras, args.data) : args.data),
          ...(args.status ? { status: args.status } : {}),
          ...(args.slug ? { slug: args.slug } : {}),
        });
        return withRevisionId(created);
      },
    }),
    defineAgentTool({
      name: `content.${slug}.update`,
      description:
        `Update one "${label}" (${def.type}) entry by id. Only the fields given in \`data\` change; ` +
        `everything else keeps its current value, so read the entry first only when you need the old values. ` +
        (extras.length > 0
          ? `Inside data.${EXTRA_KEY}, only the keys given change; null clears one. `
          : "") +
        `${mediaNote}Fields: ${fieldsDoc}`,
      kind: "write",
      schema: z
        .object({
          id: z.string().min(1),
          data: contentDataSchema(ct.fields, "update", extras),
          status: z.enum(["draft", "published"]).optional(),
        })
        .strict(),
      summarize: (args, locale) => {
        const l = localizedTypeLabel(ct, locale);
        const target = updateTarget(args, locale);
        return locale === "zh-Hant"
          ? `更新一筆「${l}」${target}`
          : `Update one "${l}" entry${target}`;
      },
      run: async (ctx, args) => {
        const provider = await contentProvider(ctx, def);
        const data = Object.prototype.hasOwnProperty.call(args.data, EXTRA_KEY) && extras.length > 0
          ? {
              ...args.data,
              [EXTRA_KEY]: await mergedExtra(provider, def.type, args.id, extras, args.data[EXTRA_KEY]),
            }
          : args.data;
        const updated = await provider.update(def.type, args.id, {
          ...data,
          ...(args.status ? { status: args.status } : {}),
        });
        return withRevisionId(updated);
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
  const submissions = submissionTypeNames(manifest);
  return (manifest.contentTypes ?? []).flatMap((ct) => {
    const typeKey = `${manifest.id}.${ct.name}`;
    // 只認自己的 key(同 getExtraFieldDefs:型別名不能摸到原型鏈上)。
    const defs = Object.prototype.hasOwnProperty.call(extraFields, typeKey) ? extraFields[typeKey] : [];
    return contentTypeAgentTools(manifest.id, ct, submissions.has(ct.name), defs);
  });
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
  const [rows, extraFields] = await Promise.all([
    // 2.0:只給 loader 會載入的插件(啟用且 coreApi 相容)的 tool。
    enabledCompatibleManifests(),
    // 1.60.0:額外欄位的定義一次讀齊(壞值當空,見 parseExtraFieldsSetting)。
    getExtraFieldsSetting(),
  ]);

  const tools: AgentTool[] = [];
  for (const row of rows) {
    let json: unknown;
    try {
      json = JSON.parse(row.manifest);
    } catch {
      continue; // 壞列:loader 已在別處記錄。
    }
    const parsed = parseManifest(json);
    if (!parsed.ok || !parsed.manifest) continue;
    tools.push(...manifestAgentTools(parsed.manifest, extraFields));
  }
  return tools;
}
