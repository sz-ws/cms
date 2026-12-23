import { eq, like } from "drizzle-orm";
import { z } from "zod";
import { isFullAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import type { Locale } from "@/lib/i18n";
import { resolveLocalizedString } from "@/lib/i18n/localized";
import { getLocale } from "@/lib/i18n/server";
import { contents, declarativeExtensions as dxTable, extensions as extTable } from "@/lib/schema";
import type { AgentPreview } from "./agent-preview";
import { defineAgentTool } from "./agent-tools";
import type { AgentTool, AgentToolCtx, AgentToolSubject } from "./agent-tools";
import { isBuiltinDeclarative } from "./builtin-declaratives";
import { commitDeclarativeInstall, type InstalledDeclarativeRow } from "./dx/install-commit";
import { parseManifest } from "./dx/manifest";
import {
  addressConflicts,
  parseSiteSection,
  sameSection,
  sectionLosses,
  sectionManifest,
  sectionOfManifest,
  sectionPreview,
  siteSectionSchema,
  type AddressConflict,
  type SiteSection,
  type TakenAddress,
} from "./dx/site-section";
import { SITE_SOURCE } from "./plugin-ref";

// 助理替站主做區塊的四個 tool。能寫什麼、怎麼變成 manifest、預覽長怎樣都在 dx/site-section.ts;
// 這裡是跟站上的資料對照(id 有沒有人用、網址有沒有人接、更新會不會弄丟內容)與寫入。
//
//   core.section.get / draft    read,面板與 AI 連線都有。draft 只驗證,不寫任何東西。
//   core.section.install / update   write、panelOnly:一定要有人看過預覽、按下核准。
//
// 與 /api/registry/install 的關係:那條路收的是「任意 manifest」,所以正式環境不收 inline;這裡收不到
// manifest,只收 SiteSection,也從不抓網址。寫入用同一個 commitDeclarativeInstall。
//
// 核可之後執行時不會再叫 check(agent-runs.ts),所以 run 自己從頭算一次(planSection)。
//
// loader 只能 dynamic import(同 agent-tools-core.ts 檔頭)。

type SectionRow = InstalledDeclarativeRow & { id: string; enabled: number };

interface SectionPlan {
  section: SiteSection;
  before: SiteSection | null;
  version: string;
  existing: SectionRow | undefined;
  conflicts: AddressConflict[];
  preview: AgentPreview;
}
type PlanResult = { ok: true; plan: SectionPlan } | { ok: false; problems: string[] };

const refuse = (...problems: string[]): PlanResult => ({ ok: false, problems });

function requireFullAdmin(ctx: AgentToolCtx): void {
  if (!isFullAdmin(ctx.user)) throw new Error("Only a site admin can work on sections.");
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function sectionRows(): Promise<SectionRow[]> {
  return db()
    .select({
      id: dxTable.id,
      manifest: dxTable.manifest,
      version: dxTable.version,
      enabled: dxTable.enabled,
      source: dxTable.source,
      stylesheet: dxTable.stylesheet,
      scriptsApproval: dxTable.scriptsApproval,
      updatedAt: dxTable.updatedAt,
    })
    .from(dxTable);
}

/** 存著的一列 → 區塊;不是站上自製的、讀不懂的、手改過的都是 null。 */
function storedSection(row: SectionRow): SiteSection | null {
  if (row.source !== SITE_SOURCE) return null;
  const manifest = parseManifest(safeJson(row.manifest)).manifest;
  return manifest ? sectionOfManifest(manifest) : null;
}

/** 啟用中的別的插件接了哪些網址。宣告式的有 pattern;程式碼插件只能拿網址去問。 */
async function takenAddresses(ownId: string, rows: readonly SectionRow[], locale: Locale): Promise<TakenAddress[]> {
  const { getExtRuntime } = await import("./loader");
  const rt = await getExtRuntime();
  const declarative = new Map(rows.map((row) => [row.id, row]));
  const taken: TakenAddress[] = [];
  for (const ext of rt.enabled) {
    if (ext.id === ownId) continue;
    const owner = (resolveLocalizedString(ext.name, locale) ?? ext.id).slice(0, 80);
    const row = declarative.get(ext.id);
    const routes = row ? parseManifest(safeJson(row.manifest)).manifest?.publicRoutes : undefined;
    if (routes) for (const { pattern } of routes) taken.push({ owner, pattern, match: () => false });
    else for (const route of ext.publicRoutes ?? []) taken.push({ owner, match: (segments) => route.match(segments) !== null });
  }
  return taken;
}

function nextVersion(version: string): string {
  const [major, minor] = version.split(".").map(Number);
  return `${major || 1}.${(minor || 0) + 1}.0`;
}

/** 新的 id 能不能用。null = 可以。 */
async function idProblem(id: string, rows: readonly SectionRow[]): Promise<string | null> {
  const row = rows.find((item) => item.id === id);
  if (row?.source === SITE_SOURCE) {
    return `id: this site already has a section "${id}". Read it with core.section.get and change it with core.section.update, or pick another id`;
  }
  const taken = `id: "${id}" is already used by a plugin; pick another id`;
  if (row || isBuiltinDeclarative(id)) return taken;
  const { getExtRuntime } = await import("./loader");
  const rt = await getExtRuntime();
  if (rt.all.some((ext) => ext.id === id)) return taken;
  if ((await db().select({ id: extTable.id }).from(extTable).where(eq(extTable.id, id)).limit(1)).length > 0) return taken;
  // 以前那個插件留下的內容會直接接上新的區塊 —— 可能是別人寄來的私人訊息。
  const left = await db().select({ id: contents.id }).from(contents).where(like(contents.type, `${id}.%`)).limit(1);
  return left.length > 0 ? `id: content from a removed plugin or section is still stored under "${id}"; pick another id` : null;
}

/** 驗證 + 對照站上的資料。baseVersion = undefined 是新的區塊,有值是更新。 */
async function planSection(input: unknown, baseVersion: string | undefined, locale: Locale): Promise<PlanResult> {
  const parsed = parseSiteSection(input);
  if (!parsed.ok) return refuse(...parsed.problems);
  const { section } = parsed;
  const rows = await sectionRows();
  const existing = rows.find((row) => row.id === section.id);

  let before: SiteSection | null = null;
  if (baseVersion === undefined) {
    const problem = await idProblem(section.id, rows);
    if (problem) return refuse(problem);
  } else {
    if (!existing) return refuse(`id: there is no section "${section.id}" to update; use core.section.install for a new one`);
    if (existing.source !== SITE_SOURCE) return refuse(`id: "${section.id}" is an installed plugin, not a section made on this site, and cannot be changed here`);
    before = storedSection(existing);
    if (!before) return refuse(`"${section.id}" was changed outside the assistant and cannot be updated here`);
    if (existing.version !== baseVersion) {
      return refuse(`baseVersion: the section is now at version ${existing.version}; read it again with core.section.get and redo the change`);
    }
    // 寫入會把插件設成啟用(同安裝):停用中的要站主自己先打開,不能藉著改一個欄位上線。
    if (existing.enabled !== 1) return refuse(`"${section.id}" is turned off; the owner has to turn it on under Extensions first`);
    if (sameSection(before, section)) return refuse("section: nothing changes compared with the installed version");
    const losses = sectionLosses(before, section);
    if (losses.length > 0) return refuse(...losses);
  }

  const conflicts = addressConflicts(section, await takenAddresses(section.id, rows, locale));
  const preview = sectionPreview(before, section, conflicts, locale);
  if (!preview) return refuse("section: too large to show for approval in one go; use fewer fields and addresses, or split it");
  return {
    ok: true,
    plan: { section, before, version: existing ? nextVersion(existing.version) : "1.0.0", existing, conflicts, preview },
  };
}

function conflictNotes(conflicts: readonly AddressConflict[]): string[] {
  return conflicts.map(({ pattern, owner }) => `${pattern} is already used by "${owner}", so visitors may keep seeing that page; a different address is safer`);
}

function pagesOf(section: SiteSection) {
  return {
    adminPages: (section.adminPages ?? []).map((page) => `/admin/ext/${section.id}${page.slug ? `/${page.slug}` : ""}`),
    publicAddresses: (section.publicRoutes ?? []).map((route) => route.pattern),
  };
}

async function writeSection(ctx: AgentToolCtx, input: unknown, baseVersion: string | undefined) {
  requireFullAdmin(ctx);
  const result = await planSection(input, baseVersion, await getLocale());
  if (!result.ok) throw new Error(result.problems.join("; "));
  const { section, version, existing, conflicts } = result.plan;
  const committed = await commitDeclarativeInstall({
    id: section.id,
    manifest: sectionManifest(section, version),
    source: SITE_SOURCE,
    stylesheet: null,
    scriptsApproval: null,
    promptedValues: {},
    existing,
  });
  if (!committed.ok) {
    throw new Error(
      committed.error === "stale_install_conflict"
        ? "The section was changed at the same moment. Nothing was saved; read it again and retry."
        : "The section could not be saved. Nothing was changed.",
    );
  }
  return {
    id: section.id,
    version,
    ...pagesOf(section),
    ...(conflicts.length > 0 ? { warnings: conflictNotes(conflicts) } : {}),
    note: "Tools to read and write this section's entries are available from the next message. The owner can turn the section off or remove it under Extensions.",
  };
}

/** 提案前的檢查。查不下去也算有問題:loop 把丟錯的 check 當成通過,那樣會出一張沒有預覽的確認卡。 */
async function checkSection(ctx: AgentToolCtx, input: unknown, baseVersion: string | undefined): Promise<string | null> {
  try {
    requireFullAdmin(ctx);
    const result = await planSection(input, baseVersion, await getLocale());
    return result.ok ? null : result.problems.join("\n");
  } catch (e) {
    console.error("[agent-tools-sections] check failed", e);
    return e instanceof Error && !isFullAdmin(ctx.user) ? e.message : "The section could not be checked just now. Try again.";
  }
}

/** 卡片發出時寫在上面的事:現在是哪一版、哪些網址已經有人用。核可前變了就不做。 */
async function sectionSubject(input: unknown, baseVersion: string | undefined): Promise<AgentToolSubject> {
  const result = await planSection(input, baseVersion, await getLocale());
  return { versions: result.ok ? { section: result.plan.existing?.version ?? "", taken: JSON.stringify(result.plan.conflicts) } : { section: "refused" } };
}

const SECTION_ARG = "The whole section, exactly as core.section.draft accepted it";

/** 摘要拿到的是沒驗過的參數:讀不到名字就用 id,再讀不到就不寫。 */
function sectionLabel(args: unknown, locale: Locale): string {
  const section = (args as { section?: unknown } | null)?.section as { name?: unknown; id?: unknown } | null | undefined;
  const name = section?.name;
  const text =
    typeof name === "string"
      ? name
      : name !== null && typeof name === "object"
        ? resolveLocalizedString(name as { en?: string; "zh-Hant"?: string }, locale)
        : undefined;
  const found = typeof text === "string" && text ? text : section?.id;
  return typeof found === "string" ? found.slice(0, 60) : "";
}

export function sectionAgentTools(): AgentTool[] {
  return [
    defineAgentTool({
      name: "core.section.get",
      label: { en: "Look at a section of the site", "zh-Hant": "查看網站的一個區塊" },
      description:
        "Read the sections the owner made on this site (not plugins from the store). Without an id it lists them; " +
        "with an id it returns the whole section and its version. Read a section before changing it with core.section.update.",
      kind: "read",
      schema: z.object({ id: z.string().min(1).max(40).optional() }).strict(),
      run: async (ctx, args) => {
        requireFullAdmin(ctx);
        const locale = await getLocale();
        const rows = (await sectionRows()).filter((row) => row.source === SITE_SOURCE);
        if (args.id === undefined) {
          return {
            sections: rows.map((row) => {
              const section = storedSection(row);
              return {
                id: row.id,
                name: section ? resolveLocalizedString(section.name, locale) : row.id,
                version: row.version,
                enabled: row.enabled === 1,
                editable: section !== null,
                ...(section ? pagesOf(section) : {}),
              };
            }),
          };
        }
        const row = rows.find((item) => item.id === args.id);
        if (!row) throw new Error(`This site has no self-made section "${args.id}".`);
        const section = storedSection(row);
        if (!section) throw new Error(`"${args.id}" was changed outside the assistant and cannot be updated here.`);
        return { version: row.version, enabled: row.enabled === 1, section };
      },
    }),
    defineAgentTool({
      name: "core.section.draft",
      label: { en: "Check a section before adding it", "zh-Hant": "檢查區塊的設計" },
      description:
        "Check a new section for this site before proposing it, or a change to one the owner made earlier: its content types and fields, " +
        "admin pages, public addresses and dashboard cards. For example an events page is a content type \"event\" (title, date, place) with a list " +
        'at "/events" and a detail at "/events/:slug", plus a "submission" type for the sign-up form at "/events/sign-up". ' +
        "A form is one page for the whole site and does not know which entry the visitor came from, so give it a required field that asks (which event). " +
        "Nothing is saved. Returns ok, or every problem with where it is and how to fix it: fix them all and draft again. " +
        "When it is ok, propose the same section with core.section.install, or core.section.update when it exists already. " +
        "For a change, send the whole section from core.section.get with your additions, and its version as baseVersion. " +
        "A section cannot carry code, styles, web hooks, sign-in or settings.",
      kind: "read",
      schema: z
        .object({
          section: siteSectionSchema(),
          baseVersion: z.string().max(20).optional().describe("Only for a change: the version core.section.get returned"),
        })
        .strict(),
      run: async (ctx, args) => {
        requireFullAdmin(ctx);
        const result = await planSection(args.section, args.baseVersion, await getLocale());
        if (!result.ok) return { ok: false, problems: result.problems };
        const { section, conflicts } = result.plan;
        return {
          ok: true,
          next: args.baseVersion === undefined ? "core.section.install" : "core.section.update",
          section,
          ...(conflicts.length > 0 ? { warnings: conflictNotes(conflicts) } : {}),
        };
      },
    }),
    defineAgentTool({
      name: "core.section.install",
      description:
        "Add a new section to the site: its admin pages, public addresses and forms go live once the user approves the preview. " +
        "Draft it with core.section.draft first and send the section it returned.",
      kind: "write",
      destructive: false,
      risk: "live",
      panelOnly: true,
      schema: z.object({ section: z.record(z.string(), z.unknown()).describe(SECTION_ARG) }).strict(),
      summarize: (args, locale) => {
        const name = sectionLabel(args, locale);
        return locale === "zh-Hant" ? `在網站加上新的區塊「${name}」` : `Add a new section "${name}" to the site`;
      },
      check: (ctx, args) => checkSection(ctx, args.section, undefined),
      subject: (_ctx, args) => sectionSubject(args.section, undefined),
      preview: async (_ctx, args) => {
        const result = await planSection(args.section, undefined, await getLocale());
        return result.ok ? result.plan.preview : undefined;
      },
      run: (ctx, args) => writeSection(ctx, args.section, undefined),
    }),
    defineAgentTool({
      name: "core.section.update",
      description:
        "Change a section the owner made on this site: add fields, content types, pages or addresses, or reword labels. " +
        "Existing content types and fields must stay, so nothing already written is lost, and new fields of existing content must be optional. " +
        "Send the whole section with your changes and the version core.section.get returned. Draft it with core.section.draft first.",
      kind: "write",
      risk: "live",
      panelOnly: true,
      schema: z
        .object({
          section: z.record(z.string(), z.unknown()).describe(SECTION_ARG),
          baseVersion: z.string().min(1).max(20),
        })
        .strict(),
      summarize: (args, locale) => {
        const name = sectionLabel(args, locale);
        return locale === "zh-Hant" ? `更改區塊「${name}」` : `Change the section "${name}"`;
      },
      check: (ctx, args) => checkSection(ctx, args.section, args.baseVersion),
      subject: (_ctx, args) => sectionSubject(args.section, args.baseVersion),
      preview: async (_ctx, args) => {
        const result = await planSection(args.section, args.baseVersion, await getLocale());
        return result.ok ? result.plan.preview : undefined;
      },
      run: (ctx, args) => writeSection(ctx, args.section, args.baseVersion),
    }),
  ];
}
