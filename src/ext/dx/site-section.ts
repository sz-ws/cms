import { z } from "zod";
import type { Locale } from "@/lib/i18n";
import { resolveLocalizedString, type LocalizedString } from "@/lib/i18n/localized";
import { lazySchema } from "@/lib/lazy-schema";
import { AGENT_PREVIEW_MAX_LINES, type AgentPreview, type AgentPreviewLine } from "../agent-preview";
import { GALLERY_MAX } from "./media-key";
import { parseManifest, type DeclarativeContentType, type DeclarativeManifest } from "./manifest";
import { compilePattern, type PatternSegment } from "./route-matcher";

// 站上自製的區塊:AI 助理替站主做一個小插件(「加一個活動頁,有日期、地點和報名表單」),站主看過
// 預覽、核准之後才裝上。裝的是宣告式 manifest,但助理寫的不是 manifest,是這裡的 SiteSection:
// 只有內容類型、後台頁、公開網址、儀表板卡片四樣。
//
// **白名單,不是黑名單**:每一層物件都是 strictObject,只列得出來的 key 才收;manifest 由
// sectionManifest() 一個欄位一個欄位組出來,不是把輸入抄過去。manifest 以後多一個功能(script、
// webhook、登入……),這裡不會跟著多。
//
// 本檔是純函式(不碰 D1、loader、React);讀寫站上資料的是 ../agent-tools-sections.ts。

/** declarative_extensions.source 的值:這一列是在站上做的,不是從哪個 registry 裝的。 */
export { SITE_SOURCE } from "../plugin-ref";

export const SECTION_COREAPI = ">=2.0.0";
const MAX_TYPES = 4;
const MAX_FIELDS = 24;
const MAX_NESTED_FIELDS = 8;
const MAX_OPTIONS = 20;
const MAX_OPTIONS_CHARS = 200;
const MAX_ROUTES = 8;
/** id 與類型名稱合起來要塞得進模型那邊 64 字的 tool 名(content.<id>_<type>.edit_text,"-" 算兩個字)。 */
const MAX_TOOL_CHARS = 45;

const NAME_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const FIELD_KEY_RE = /^[a-z][a-zA-Z0-9]*$/;
const LITERAL_PATTERN_RE = /^(\/[a-z0-9]+(-[a-z0-9]+)*)+$/;
const DETAIL_PATTERN_RE = /^(\/[a-z0-9]+(-[a-z0-9]+)*)+\/:slug$/;
// 換行、控制字元、零寬與改變文字方向的字元:名稱會出現在核准的預覽裡,看到的要就是實際的字。
const HIDDEN_CHARS_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** 這些 key 在內容 API 有別的意思(文章的狀態、網址、時間、額外欄位)。 */
const RESERVED_FIELD_KEYS = new Set([
  "id", "type", "data", "status", "slug", "locale", "extra", "publishAt", "createdAt", "updatedAt", "constructor", "prototype",
]);
/** 網站自己用的 id:tool 與設定的前綴、後台的網址。 */
const RESERVED_IDS = new Set(["core", "content", "site", "admin", "api", "system"]);
/** 網站自己的網址(app/ 底下的 route 與 public/ 的資料夾),插件的公開頁接不到。 */
const RESERVED_ADDRESSES = new Set([
  "admin", "api", "login", "oauth", "setup", "sitemap", "robots", "brand", "fonts", "login-media",
]);

/** 側欄圖示:adminNavIcons.tsx 認得的名稱裡適合內容的那些(那個檔是 React,這裡不能載入)。 */
export const SECTION_ICONS = [
  "clock", "image", "images", "file", "file-text", "layout", "mail", "message", "package", "store", "users",
  "archive", "chart", "clipboard", "folder", "gift", "landmark", "megaphone", "tag", "truck",
] as const;

const LEAF_TYPES = ["text", "richtext", "number", "boolean", "date", "media", "gallery", "select", "relation", "relations"] as const;
const FIELD_TYPES = [...LEAF_TYPES, "group", "repeater"] as const;
/** 公開表單畫得出來的欄位(views/FormView.tsx PUBLIC_FIELD_TYPES)。 */
const FORM_FIELD_TYPES: ReadonlySet<string> = new Set(["text", "number", "boolean", "date", "select"]);

// ---------------------------------------------------------------------------
// 形狀
// ---------------------------------------------------------------------------

/** 只收列出來的 key。多出來的 key 說得出是哪一個、這裡可以寫什麼 —— 模型照著改得掉。 */
function strict<S extends z.ZodRawShape>(where: string, shape: S) {
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      const keys = (issue.keys as string[]).map((key) => `"${key.slice(0, 40)}"`).join(", ");
      return `${keys} is not available in ${where} of a site-made section; leave it out. Allowed here: ${Object.keys(shape).join(", ")}`;
    },
  });
}

const line = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((text) => text.trim() === text && text.length > 0, { error: "must not be blank or start or end with a space" })
    .refine((text) => !HIDDEN_CHARS_RE.test(text), { error: "must be one line of plain text without hidden characters" });

const label = (max: number) =>
  z.union([
    line(max),
    strict("a text", { en: line(max).optional(), "zh-Hant": line(max).optional() }).refine(
      (value) => value.en !== undefined || value["zh-Hant"] !== undefined,
      { error: 'give "en", "zh-Hant" or both' },
    ),
  ], { error: `must be plain text of 1 to ${max} characters, or { "en": …, "zh-Hant": … }` });

const typeName = z.string().max(20).regex(NAME_RE, { error: 'must be lowercase letters, digits and single dashes, e.g. "event"' });
const layout = z.enum(["table", "grid", "stacked"]);

const nestedFieldShape = {
  key: z
    .string()
    .max(40)
    .regex(FIELD_KEY_RE, { error: 'must start with a lowercase letter and hold only letters and digits, e.g. "startDate"' })
    .refine((key) => !RESERVED_FIELD_KEYS.has(key), {
      error: `is a name the site uses itself (${[...RESERVED_FIELD_KEYS].join(", ")}); pick another`,
    }),
  label: label(60),
  required: z.boolean().optional(),
  multiline: z.boolean().optional().describe("text only: a larger box for several lines"),
  options: z.array(line(40)).min(1).max(MAX_OPTIONS).optional().describe("select only: the choices"),
  to: z.string().max(60).optional().describe('relation and relations only: "<section id>.<content type name>" of this section'),
  max: z.number().int().min(1).max(100).optional().describe("gallery and repeater only: how many at most"),
};

const nestedFieldSchema = lazySchema(() =>
  strict("a field inside a group or repeater", { ...nestedFieldShape, type: z.enum(LEAF_TYPES) }),
);

const fieldSchema = lazySchema(() =>
  strict("a field", {
    ...nestedFieldShape,
    type: z.enum(FIELD_TYPES),
    fields: z.array(nestedFieldSchema()).min(1).max(MAX_NESTED_FIELDS).optional().describe("group and repeater only: the fields inside"),
  }),
);

const contentTypeSchema = lazySchema(() =>
  strict("a content type", {
    name: typeName,
    label: label(60),
    kind: z
      .enum(["content", "submission"])
      .describe("content = entries the owner writes; submission = a private inbox filled by a public form"),
    slugField: z.string().max(40).optional().describe("the text field an entry's web address is made from, usually the title"),
    fields: z.array(fieldSchema()).min(1).max(MAX_FIELDS),
  }),
);

const adminPageSchema = lazySchema(() =>
  strict("an admin page", {
    slug: z.union([z.literal(""), typeName]).describe('"" is the main page of the section'),
    title: label(60),
    contentType: typeName,
    layout: layout.optional(),
  }),
);

const publicRouteSchema = lazySchema(() =>
  strict("a public address", {
    pattern: z.string().max(80).describe('list and form: "/events"; detail: "/events/:slug"'),
    view: z.enum(["list", "detail", "form"]),
    contentType: typeName,
    layout: layout.optional().describe("list only"),
    success: strict("success", { message: label(200) }).optional().describe("form only: shown after sending"),
    stepped: z.boolean().optional().describe("form only: a few questions at a time"),
  }),
);

const dashboardCardSchema = lazySchema(() =>
  strict("a dashboard card", {
    kind: z.enum(["stat", "recent"]),
    contentType: typeName,
    title: label(60).optional(),
    status: z.enum(["draft", "published"]).optional().describe("stat only"),
    limit: z.number().int().min(1).max(10).optional().describe("recent only"),
  }),
);

export const siteSectionSchema = lazySchema(() =>
  strict("the top level", {
    id: z
      .string()
      .min(2)
      .max(20)
      .regex(NAME_RE, { error: 'must be lowercase letters, digits and single dashes, e.g. "events"' })
      .refine((id) => !RESERVED_IDS.has(id), { error: "is a name the site uses itself; pick another" }),
    name: label(60),
    description: label(200).optional(),
    icon: z.enum(SECTION_ICONS).optional(),
    contentTypes: z.array(contentTypeSchema()).min(1).max(MAX_TYPES),
    adminPages: z
      .array(adminPageSchema())
      .max(MAX_TYPES)
      .optional()
      .describe("leave out to get one page per content type"),
    publicRoutes: z.array(publicRouteSchema()).max(MAX_ROUTES).optional(),
    dashboardCards: z.array(dashboardCardSchema()).max(4).optional(),
  }),
);

export type SiteSection = z.output<ReturnType<typeof siteSectionSchema>>;
type SectionType = SiteSection["contentTypes"][number];
type SectionField = SectionType["fields"][number];
type SectionRoute = NonNullable<SiteSection["publicRoutes"]>[number];

export type SectionResult = { ok: true; section: SiteSection } | { ok: false; problems: string[] };

/** 模型給的東西 → 可以裝的區塊,或每一個問題各一句(哪裡、怎麼改)。 */
export function parseSiteSection(input: unknown): SectionResult {
  const parsed = siteSectionSchema().safeParse(input);
  if (!parsed.success) {
    return { ok: false, problems: parsed.error.issues.map((issue) => `${pathText(issue.path)}: ${issue.message}`) };
  }
  const section = withAdminPages(parsed.data);
  const problems = ruleProblems(section);
  if (problems.length > 0) return { ok: false, problems };
  // 最後一定過 manifest 自己的驗證:安裝、loader 認的都是那一份。
  const manifest = parseManifest(sectionManifest(section, "1.0.0"));
  if (!manifest.ok) return { ok: false, problems: [manifest.error ?? "the section is not valid"] };
  return { ok: true, section };
}

function pathText(path: readonly PropertyKey[]): string {
  if (path.length === 0) return "section";
  return path.reduce<string>(
    (text, part) => (typeof part === "number" ? `${text}[${part}]` : text ? `${text}.${String(part)}` : String(part)),
    "",
  );
}

/** 每個內容類型都要有後台頁,不然裡面的東西沒有人看得到。沒寫的補上;第一個用主頁。 */
function withAdminPages(section: SiteSection): SiteSection {
  const pages = [...(section.adminPages ?? [])];
  for (const type of section.contentTypes) {
    if (pages.some((page) => page.contentType === type.name)) continue;
    const slug = pages.some((page) => page.slug === "") ? type.name : "";
    pages.push({ slug, title: type.label, contentType: type.name });
  }
  return { ...section, adminPages: pages };
}

// ---------------------------------------------------------------------------
// 規則
// ---------------------------------------------------------------------------

function ruleProblems(section: SiteSection): string[] {
  const problems: string[] = [];
  const types = new Map(section.contentTypes.map((type) => [type.name, type]));
  const twice = (values: readonly string[], where: string) => {
    for (const value of new Set(values.filter((v, i) => values.indexOf(v) !== i)))
      problems.push(`${where}: "${value}" is used twice`);
  };
  const pages = section.adminPages ?? [];
  const routes = section.publicRoutes ?? [];
  twice(section.contentTypes.map((type) => type.name), "contentTypes");
  twice(pages.map((page) => page.slug), "adminPages");
  twice(routes.map((route) => route.pattern), "publicRoutes");

  section.contentTypes.forEach((type, t) => {
    const at = `contentTypes[${t}]`;
    const toolChars = [...`${section.id}${type.name}`].reduce((sum, char) => sum + (char === "-" ? 2 : 1), 0);
    if (toolChars > MAX_TOOL_CHARS) problems.push(`${at}.name: the section id and this name are too long together; shorten one`);
    twice(type.fields.map((field) => field.key), `${at}.fields`);
    type.fields.forEach((field, f) => {
      fieldProblems(field, `${at}.fields[${f}]`, section, types, problems);
      if (type.kind === "submission" && !FORM_FIELD_TYPES.has(field.type)) {
        problems.push(`${at}.fields[${f}].type: a form can only ask for ${[...FORM_FIELD_TYPES].join(", ")}, not ${field.type}`);
      }
    });
    if (type.slugField !== undefined && type.fields.find((field) => field.key === type.slugField)?.type !== "text") {
      problems.push(`${at}.slugField: "${type.slugField}" must be the key of a text field of this content type`);
    }
  });

  pages.forEach((page, p) => {
    if (!types.has(page.contentType)) problems.push(`adminPages[${p}].contentType: there is no content type "${page.contentType}"`);
    // <slug>/edit 是編輯頁的網址。
    if (page.slug === "edit") problems.push(`adminPages[${p}].slug: "edit" is taken by the edit page; pick another`);
  });

  routes.forEach((route, r) => routeProblems(route, `publicRoutes[${r}]`, types, problems));
  for (const [name] of types) {
    if (routes.filter((route) => route.view === "detail" && route.contentType === name).length > 1) {
      problems.push(`publicRoutes: "${name}" has more than one detail address; keep one`);
    }
  }

  (section.dashboardCards ?? []).forEach((card, c) => {
    const at = `dashboardCards[${c}]`;
    if (!types.has(card.contentType)) problems.push(`${at}.contentType: there is no content type "${card.contentType}"`);
    if (card.kind !== "stat" && card.status !== undefined) problems.push(`${at}.status: only for kind "stat"`);
    if (card.kind !== "recent" && card.limit !== undefined) problems.push(`${at}.limit: only for kind "recent"`);
  });
  return problems;
}

function fieldProblems(
  field: SectionField,
  at: string,
  section: SiteSection,
  types: ReadonlyMap<string, SectionType>,
  problems: string[],
): void {
  const only = (key: "multiline" | "options" | "to" | "max" | "fields", allowed: readonly string[], needed: boolean) => {
    const present = field[key] !== undefined;
    const fits = allowed.includes(field.type);
    if (present && !fits) problems.push(`${at}.${key}: only for ${allowed.join(" and ")} fields; leave it out`);
    if (!present && fits && needed) problems.push(`${at}.${key}: a ${field.type} field needs it`);
  };
  only("multiline", ["text"], false);
  only("options", ["select"], true);
  only("to", ["relation", "relations"], true);
  only("max", ["gallery", "repeater"], false);
  only("fields", ["group", "repeater"], true);

  if (field.options) {
    if (new Set(field.options).size !== field.options.length) problems.push(`${at}.options: the same choice is listed twice`);
    if (field.options.join("").length > MAX_OPTIONS_CHARS) {
      problems.push(`${at}.options: all choices together must stay within ${MAX_OPTIONS_CHARS} characters`);
    }
  }
  if (field.type === "gallery" && (field.max ?? 1) > GALLERY_MAX) problems.push(`${at}.max: a gallery holds at most ${GALLERY_MAX}`);
  if (field.to !== undefined) {
    const [id, name, ...rest] = field.to.split(".");
    const target = id === section.id && rest.length === 0 && name ? types.get(name) : undefined;
    if (!target) problems.push(`${at}.to: "${field.to}" must be "${section.id}.<name>" of a content type of this section`);
    // 收件匣是私人的:連過去的那一筆會跟著公開頁顯示出來。
    else if (target.kind === "submission") problems.push(`${at}.to: "${field.to}" is a private inbox; entries cannot link to it`);
  }
  if (field.fields) {
    const keys = field.fields.map((nested) => nested.key);
    if (new Set(keys).size !== keys.length) problems.push(`${at}.fields: the same key is used twice`);
    field.fields.forEach((nested, n) => fieldProblems(nested as SectionField, `${at}.fields[${n}]`, section, types, problems));
  }
}

function routeProblems(route: SectionRoute, at: string, types: ReadonlyMap<string, SectionType>, problems: string[]): void {
  if (route.view === "detail") {
    if (!DETAIL_PATTERN_RE.test(route.pattern)) problems.push(`${at}.pattern: a detail address looks like "/events/:slug"`);
  } else if (!LITERAL_PATTERN_RE.test(route.pattern)) {
    problems.push(`${at}.pattern: must be a plain address in lowercase such as "/events" or "/events/sign-up"`);
  }
  const first = route.pattern.split("/")[1] ?? "";
  if (RESERVED_ADDRESSES.has(first)) problems.push(`${at}.pattern: "/${first}" belongs to the site itself; pick another address`);
  if (route.layout !== undefined && route.view !== "list") problems.push(`${at}.layout: only for view "list"`);
  if (route.success !== undefined && route.view !== "form") problems.push(`${at}.success: only for view "form"`);
  if (route.stepped !== undefined && route.view !== "form") problems.push(`${at}.stepped: only for view "form"`);

  const type = types.get(route.contentType);
  if (!type) {
    problems.push(`${at}.contentType: there is no content type "${route.contentType}"`);
  } else if (route.view === "form" && type.kind !== "submission") {
    problems.push(`${at}.view: a form needs a content type of kind "submission"; "${type.name}" is "content"`);
  } else if (route.view !== "form" && type.kind === "submission") {
    problems.push(`${at}.view: "${type.name}" holds private messages from visitors and cannot have a public ${route.view}`);
  } else if (route.view === "detail" && type.slugField === undefined) {
    problems.push(`contentTypes: "${type.name}" needs slugField, because each entry gets its own address`);
  }
}

// ---------------------------------------------------------------------------
// 區塊 ⇄ manifest
// ---------------------------------------------------------------------------

/** 有值才寫那個 key(manifest 的 strict schema 與 JSON 比對都不要 undefined)。 */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

function plainField(field: SectionField): SectionField {
  const { key, type, label: text, required, multiline, options, to, max, fields } = field;
  return defined({
    key, type, label: text, required, multiline, options, to, max,
    fields: fields?.map((nested) => plainField(nested as SectionField)) as SectionField["fields"],
  });
}

/** 區塊 → 存進資料庫的 manifest。一格一格寫出來:輸入裡沒列在這裡的東西進不了 manifest。 */
export function sectionManifest(section: SiteSection, version: string): DeclarativeManifest {
  const routes = section.publicRoutes ?? [];
  const cards = section.dashboardCards ?? [];
  const hasForm = (name: string) => routes.some((route) => route.view === "form" && route.contentType === name);
  return defined({
    kind: "declarative",
    id: section.id,
    name: section.name,
    version,
    coreApi: SECTION_COREAPI,
    description: section.description,
    icon: section.icon,
    contentTypes: section.contentTypes.map((type) =>
      defined({
        name: type.name,
        label: type.label,
        kind: type.kind,
        slugField: type.slugField,
        fields: type.fields.map(plainField),
        // 免登入送出:只有真的有公開表單的收件匣才開。模型不能自己寫。
        public: hasForm(type.name) ? true : undefined,
      }),
    ),
    adminPages: (section.adminPages ?? []).map(({ slug, title, contentType, layout: pageLayout }) =>
      defined({ slug, title, view: "collection", contentType, layout: pageLayout }),
    ),
    publicRoutes: routes.length === 0
      ? undefined
      : routes.map(({ pattern, view, contentType, layout: listLayout, success, stepped }) =>
          defined({ pattern, view, contentType, layout: listLayout, success: success && { message: success.message }, stepped }),
        ),
    dashboardCards: cards.length === 0
      ? undefined
      : cards.map(({ kind, contentType, title, status, limit }) => defined({ kind, contentType, title, status, limit })),
  }) as DeclarativeManifest;
}

/** 存著的 manifest → 區塊。不是這裡組出來的那種形狀(手改過)就是 null,助理不能改它。 */
export function sectionOfManifest(manifest: DeclarativeManifest): SiteSection | null {
  const { id, name, description, icon, contentTypes, adminPages, publicRoutes, dashboardCards, version } = manifest;
  const candidate = defined({
    id, name, description, icon,
    // DeclarativeContentType 沒有宣告 kind(manifest 的 schema 有收),所以在這裡補上。
    contentTypes: (contentTypes ?? []).map(({ name: typeKey, label: text, kind, slugField, fields }: DeclarativeContentType & { kind?: string }) =>
      defined({ name: typeKey, label: text, kind, slugField, fields }),
    ),
    adminPages: adminPages?.map(({ slug, title, contentType, layout: pageLayout }) =>
      defined({ slug, title, contentType, layout: pageLayout }),
    ),
    publicRoutes, dashboardCards,
  });
  const parsed = parseSiteSection(candidate);
  if (!parsed.ok) return null;
  // 來回一趟要一樣:manifest 裡還有別的東西(script、設定……)的話,更新會把它弄丟。
  return stable(sectionManifest(parsed.section, version)) === stable(manifest) ? parsed.section : null;
}

/** 不看 key 順序的比對字串。 */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

export function sameSection(a: SiteSection, b: SiteSection): boolean {
  return stable(sectionManifest(a, "1.0.0")) === stable(sectionManifest(b, "1.0.0"));
}

// ---------------------------------------------------------------------------
// 更新:不能弄丟內容
// ---------------------------------------------------------------------------

/** 這次更新會讓已經寫好的內容不見、讀不出來或存不回去的地方。空陣列 = 可以。 */
export function sectionLosses(before: SiteSection, after: SiteSection): string[] {
  const losses: string[] = [];
  for (const old of before.contentTypes) {
    const type = after.contentTypes.find((item) => item.name === old.name);
    if (!type) {
      losses.push(`content type "${old.name}" must stay: removing or renaming it would leave its entries behind`);
      continue;
    }
    if (type.kind !== old.kind) losses.push(`"${old.name}".kind must stay "${old.kind}"`);
    if (old.slugField !== undefined && type.slugField !== old.slugField) {
      losses.push(`"${old.name}".slugField must stay "${old.slugField}": the addresses of existing entries come from it`);
    }
    fieldLosses(old.fields, type.fields, `"${old.name}"`, type.kind === "content", losses);
  }
  return losses;
}

function fieldLosses(
  before: readonly SectionField[],
  after: readonly SectionField[],
  at: string,
  entriesAreEdited: boolean,
  losses: string[],
): void {
  for (const old of before) {
    const where = `${at} field "${old.key}"`;
    const field = after.find((item) => item.key === old.key);
    if (!field) {
      losses.push(`${where} must stay: removing or renaming it would lose what is written in it`);
      continue;
    }
    if (field.type !== old.type) {
      losses.push(`${where} must stay a ${old.type} field; add a new field instead`);
      continue;
    }
    if (field.to !== old.to) losses.push(`${where} must keep linking to "${old.to}"`);
    const gone = (old.options ?? []).filter((option) => !field.options?.includes(option));
    if (gone.length > 0) losses.push(`${where} must keep the choices ${gone.map((option) => `"${option}"`).join(", ")}`);
    if (field.max !== undefined && (old.max === undefined || field.max < old.max)) {
      losses.push(`${where} cannot hold fewer items than before; ${old.max === undefined ? "leave max out" : `keep max at ${old.max} or more`}`);
    }
    // 收件匣的舊資料不會再存一次,所以表單可以改成必填。
    if (entriesAreEdited && field.required && !old.required) losses.push(`${where} must stay optional: existing entries may not have it`);
    if (old.fields && field.fields) {
      fieldLosses(old.fields as SectionField[], field.fields as SectionField[], where, entriesAreEdited, losses);
    }
  }
  if (!entriesAreEdited) return;
  for (const field of after) {
    if (field.required && !before.some((old) => old.key === field.key)) {
      losses.push(`${at} new field "${field.key}" must be optional: existing entries do not have it yet`);
    }
  }
}

// ---------------------------------------------------------------------------
// 網址衝突
// ---------------------------------------------------------------------------

/** 別的插件接的網址:有 pattern 就比 pattern,沒有(程式碼插件)就拿實際的網址去問。 */
export interface TakenAddress {
  /** 插件的名字。 */
  owner: string;
  pattern?: string;
  match(segments: string[]): boolean;
}

export interface AddressConflict {
  pattern: string;
  owner: string;
}

const sameSegment = (a: PatternSegment, b: PatternSegment) => !("literal" in a) || !("literal" in b) || a.literal === b.literal;

export function addressConflicts(section: SiteSection, taken: readonly TakenAddress[]): AddressConflict[] {
  const conflicts: AddressConflict[] = [];
  for (const { pattern } of section.publicRoutes ?? []) {
    const mine = compilePattern(pattern);
    const sample = mine.map((segment) => ("literal" in segment ? segment.literal : "example"));
    const owners = taken.filter((other) => {
      if (other.pattern === undefined) return other.match(sample);
      const theirs = compilePattern(other.pattern);
      return theirs.length === mine.length && theirs.every((segment, i) => sameSegment(segment, mine[i]));
    });
    for (const owner of new Set(owners.map((other) => other.owner))) conflicts.push({ pattern, owner });
  }
  return conflicts;
}

// ---------------------------------------------------------------------------
// 核准前的預覽
// ---------------------------------------------------------------------------

type Words = Record<
  | "section" | "content" | "inbox" | "inboxNote" | "admin" | "adminOnly" | "publicPages" | "dashboard" | "conflicts" | "required"
  | "multiline" | "choices" | "linksTo" | "upTo" | "address" | "icon" | "none" | "list" | "detail" | "form" | "stepped" | "after"
  | "stat" | "recent" | "layout" | "order",
  string
> & { types: Record<string, string>; statuses: Record<string, string>; conflict: (c: AddressConflict) => string };

const WORDS: Record<Locale, Words> = {
  en: {
    section: "Section", content: "Content", inbox: "Private inbox",
    inboxNote: "What visitors send is only visible in the admin",
    admin: "Pages in the admin", adminOnly: "in the admin menu",
    publicPages: "Public addresses", dashboard: "Dashboard cards", conflicts: "Address already in use",
    required: "required", multiline: "several lines", choices: "choices", linksTo: "links to", upTo: "up to",
    address: "Web address made from", icon: "Icon", none: "No public pages",
    list: "a public list of published entries", detail: "a public page for each published entry",
    form: "a public form; anyone can send it without signing in", stepped: "a few questions at a time", after: "After sending",
    stat: "number of entries", recent: "latest entries", layout: "layout", order: "The order of the items changes",
    types: {
      text: "text", richtext: "formatted text", number: "number", boolean: "yes or no", date: "date", media: "image or file",
      gallery: "images", select: "choice", relation: "link to one entry", relations: "links to entries", group: "group", repeater: "repeating rows",
    },
    statuses: { draft: "drafts only", published: "published only" },
    conflict: (c) => `${c.pattern} is already used by "${c.owner}", so visitors may keep seeing that page instead`,
  },
  "zh-Hant": {
    section: "區塊", content: "內容", inbox: "私人收件匣",
    inboxNote: "訪客送出的資料只有後台看得到",
    admin: "後台的頁面", adminOnly: "在後台選單裡",
    publicPages: "公開網址", dashboard: "儀表板卡片", conflicts: "網址已經有人用",
    required: "必填", multiline: "多行", choices: "選項", linksTo: "連到", upTo: "最多",
    address: "網址取自", icon: "圖示", none: "沒有公開頁面",
    list: "公開列出已發布的項目", detail: "每個已發布的項目各有一頁",
    form: "公開表單,任何人不用登入就能送出", stepped: "分幾步填", after: "送出後顯示",
    stat: "項目數量", recent: "最新項目", layout: "版面", order: "項目的順序有變",
    types: {
      text: "文字", richtext: "有格式的文字", number: "數字", boolean: "是或否", date: "日期", media: "圖片或檔案",
      gallery: "多張圖片", select: "單選", relation: "連到一個項目", relations: "連到多個項目", group: "群組", repeater: "可重複的列",
    },
    statuses: { draft: "只算草稿", published: "只算已發布" },
    conflict: (c) => `${c.pattern} 已經是「${c.owner}」的網址,訪客看到的可能還是原本那一頁`,
  },
};

/** 兩種語言不一樣就都寫出來:核准的人看到的是實際會裝上去的每一個字。 */
function shown(text: LocalizedString, locale: Locale): string {
  const own = resolveLocalizedString(text, locale) ?? "";
  if (typeof text === "string") return own;
  const others = [text.en, text["zh-Hant"]].filter((value): value is string => value !== undefined && value !== own);
  return [own, ...others].join(" / ");
}

interface PreviewRow {
  key: string;
  text: string;
}
interface PreviewGroup {
  key: string;
  title: string;
  rows: PreviewRow[];
}

function previewGroups(section: SiteSection, locale: Locale): PreviewGroup[] {
  const w = WORDS[locale];
  const say = (text: LocalizedString) => shown(text, locale);
  const more = (parts: (string | false | undefined)[]) => parts.filter(Boolean).join(locale === "en" ? ", " : "、");
  const typeLabel = (name: string) => say(section.contentTypes.find((type) => type.name === name)?.label ?? name);
  const fieldText = (field: SectionField): string =>
    `${say(field.label)} — ${more([
      w.types[field.type],
      field.multiline && w.multiline,
      field.required && w.required,
      field.max !== undefined && `${w.upTo} ${field.max}`,
      field.to !== undefined && `${w.linksTo} ${typeLabel(field.to.split(".")[1] ?? "")}`,
      field.options && `${w.choices}: ${field.options.join(" / ")}`,
    ])}`;

  const groups: PreviewGroup[] = [
    {
      key: "section",
      title: `${w.section}: ${section.id}`,
      rows: [
        { key: "name", text: say(section.name) },
        ...(section.description ? [{ key: "description", text: say(section.description) }] : []),
        ...(section.icon ? [{ key: "icon", text: `${w.icon}: ${section.icon}` }] : []),
      ],
    },
  ];
  for (const type of section.contentTypes) {
    const rows: PreviewRow[] = type.kind === "submission" ? [{ key: "inbox", text: w.inboxNote }] : [];
    for (const field of type.fields) {
      rows.push({ key: `field:${field.key}`, text: fieldText(field) });
      for (const nested of field.fields ?? []) {
        rows.push({ key: `field:${field.key}.${nested.key}`, text: `↳ ${fieldText(nested as SectionField)}` });
      }
    }
    const slugFrom = type.fields.find((field) => field.key === type.slugField);
    if (slugFrom) rows.push({ key: "slug", text: `${w.address}: ${say(slugFrom.label)}` });
    groups.push({
      key: `type:${type.name}`,
      title: `${type.kind === "submission" ? w.inbox : w.content}: ${say(type.label)}`,
      rows,
    });
  }
  groups.push({
    key: "admin",
    title: w.admin,
    rows: (section.adminPages ?? []).map((page) => ({
      key: page.slug,
      text: `${say(page.title)} — /admin/ext/${section.id}${page.slug ? `/${page.slug}` : ""} (${more([
        typeLabel(page.contentType),
        page.layout && `${w.layout}: ${page.layout}`,
      ])})`,
    })),
  });
  const routes = section.publicRoutes ?? [];
  groups.push({
    key: "public",
    title: w.publicPages,
    rows: routes.length === 0
      ? [{ key: "none", text: w.none }]
      : routes.flatMap((route) => [
          {
            key: route.pattern,
            text: `${route.pattern.replace("/:slug", "/…")} — ${typeLabel(route.contentType)}: ${more([
              w[route.view],
              route.layout && `${w.layout}: ${route.layout}`,
              route.stepped && w.stepped,
            ])}`,
          },
          ...(route.success ? [{ key: `${route.pattern} success`, text: `↳ ${w.after}: ${say(route.success.message)}` }] : []),
        ]),
  });
  const cards = section.dashboardCards ?? [];
  if (cards.length > 0) {
    groups.push({
      key: "cards",
      title: w.dashboard,
      rows: cards.map((card, i) => ({
        key: String(i),
        text: `${card.title ? say(card.title) : typeLabel(card.contentType)} — ${more([
          typeLabel(card.contentType),
          card.kind === "stat" ? w.stat : `${w.recent}: ${card.limit ?? 5}`,
          card.status && w.statuses[card.status],
        ])}`,
      })),
    });
  }
  return groups;
}

/**
 * 確認卡的預覽。before = null 是新的區塊(整份都是加入);更新只把改到的標出來,沒變的收成「中間幾行」。
 * 太長、畫不下的區塊回 null,呼叫端要拒絕:沒有人看過的東西不能裝。
 */
export function sectionPreview(
  before: SiteSection | null,
  after: SiteSection,
  conflicts: readonly AddressConflict[],
  locale: Locale,
): AgentPreview | null {
  const w = WORDS[locale];
  const oldGroups = before ? previewGroups(before, locale) : [];
  const newGroups = previewGroups(after, locale);
  const lines: AgentPreviewLine[] = [];
  let changed = false;

  if (conflicts.length > 0) {
    lines.push({ change: "kept", heading: true, text: w.conflicts });
    for (const conflict of conflicts) lines.push({ change: "kept", text: w.conflict(conflict) });
  }
  for (const group of newGroups) {
    const old = oldGroups.find((item) => item.key === group.key);
    const rows: AgentPreviewLine[] = [];
    let same = 0;
    const flush = () => {
      if (same > 0) rows.push({ change: "gap", count: same });
      same = 0;
    };
    for (const row of group.rows) {
      const was = old?.rows.find((item) => item.key === row.key);
      if (was?.text === row.text) {
        same++;
        continue;
      }
      flush();
      if (was) rows.push({ change: "removed", text: was.text });
      rows.push({ change: "added", text: row.text });
    }
    flush();
    for (const was of old?.rows ?? []) {
      if (!group.rows.some((row) => row.key === was.key)) rows.push({ change: "removed", text: was.text });
    }
    const touched = rows.some((row) => row.change !== "gap") || old?.title !== group.title;
    if (!touched) continue;
    changed = true;
    if (old && old.title !== group.title) lines.push({ change: "removed", heading: true, text: old.title });
    lines.push({ change: old?.title === group.title ? "kept" : "added", heading: true, text: group.title }, ...rows);
  }
  for (const old of oldGroups) {
    if (newGroups.some((group) => group.key === old.key)) continue;
    changed = true;
    lines.push({ change: "removed", heading: true, text: old.title });
    for (const row of old.rows) lines.push({ change: "removed", text: row.text });
  }
  if (!changed) lines.push({ change: "added", text: w.order });
  return lines.length <= AGENT_PREVIEW_MAX_LINES ? { kind: "changes", lines } : null;
}
