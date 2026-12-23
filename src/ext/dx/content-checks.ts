import { and, eq, inArray } from "drizzle-orm";
import type { JSONContent } from "@tiptap/core";
import { db } from "@/lib/db";
import { contents } from "@/lib/schema";
import { siteOrigins, ownOrigin } from "@/lib/site-origins";
import { headFile } from "@/lib/storage";
import { overrideRegistry } from "../overrides";
import { matchPublicRoute } from "../public-pages";
import { enabledManifests, publicRoutesOf } from "./agent-types";
import type { DeclarativeField, DeclarativeManifest } from "./manifest";
import { isMediaKey } from "./media-key";
import { richtextImageSrc, toDoc } from "./fields/richtext-schema";
import { eachLeaf } from "./richtext-fields";
import { compilePattern, decodePathSegments, matchSegments } from "./route-matcher";
import { surfaceIds } from "./surfaces";

// 內容的檢查:連不到的站內連結、沒有替代文字的圖片、指到已刪除內容的關聯。
// 兩個出口用同一份:寫入工具回的 warnings(agent-entry.ts),以及整站的待辦(agent-tools-site.ts)。
//
// 規矩:**查不出來就是不知道,不知道就不報**。這個站可能有自己寫的頁面、網址可能由編進網站的插件接、
// 檔案這次可能讀不到;把這些說成「壞了」,助理就會去改一個好好的連結。所以連結只有在「確定由宣告式插件的
// 單篇頁接、那一頁是內建的 view、資料庫裡確定沒有這個 slug」時才算壞。
//
// 成本有上限:一次檢查的資料庫查詢數跟內容筆數無關(同一種內容的 id / slug 併成一條),圖片每張一次
// R2 head,張數由呼叫端給上限,超過的當作不知道。

export type ContentProblemKind =
  | "broken_link"
  | "unpublished_link"
  | "hidden_link"
  | "missing_alt"
  | "deleted_relation";

export interface ContentProblem {
  kind: ContentProblemKind;
  /** 哪個欄位(`body`、`rows[2].photo`)。 */
  field: string;
  /** richtext 的第幾塊(edit_text 的 index)。 */
  block?: number;
  message: string;
  /** 出問題的那個連結、圖片 key 或關聯 id:編輯頁用自己的話講(publish-check.ts)。 */
  subject: string;
}

interface LinkRef { field: string; block: number; href: string }
interface ImageRef { field: string; block?: number; key: string }
interface RelationRef { field: string; type: string; id: string }

export interface ContentRefs {
  links: LinkRef[];
  images: ImageRef[];
  relations: RelationRef[];
}

const mediaKeyOf = (src: unknown): string | null => {
  const path = richtextImageSrc(src);
  return path ? path.slice("/api/files/".length) : null;
};

/** 一筆內容提到的連結、還沒有替代文字的圖片、關聯。純函式。 */
export function collectRefs(
  fields: readonly DeclarativeField[],
  data: Record<string, unknown>,
): ContentRefs {
  const refs: ContentRefs = { links: [], images: [], relations: [] };
  const image = (field: string, key: unknown) => {
    if (typeof key === "string" && isMediaKey(key)) refs.images.push({ field, key });
  };
  eachLeaf(fields, data, (field, value, path) => {
    switch (field.type) {
      case "media":
        image(path, value);
        break;
      case "gallery":
        if (Array.isArray(value)) value.forEach((key, i) => image(`${path}[${i}]`, key));
        break;
      case "relation":
      case "relations": {
        const to = (field as DeclarativeField).to;
        if (!to) break;
        for (const id of Array.isArray(value) ? value : [value]) {
          if (typeof id === "string" && id.length > 0) refs.relations.push({ field: path, type: to, id });
        }
        break;
      }
      case "richtext":
        (toDoc(value).content ?? []).forEach((node, block) => collectRichtext(node, path, block, refs));
        break;
      default:
        break;
    }
  });
  return refs;
}

function collectRichtext(node: JSONContent, field: string, block: number, refs: ContentRefs): void {
  if (node.type === "image") {
    const key = mediaKeyOf(node.attrs?.src);
    // 圖片自己寫了替代文字就好;沒有才去看媒體庫。
    if (key && String(node.attrs?.alt ?? "").trim() === "") refs.images.push({ field, block, key });
    return;
  }
  if (node.type === "text") {
    const href = node.marks?.find((mark) => mark.type === "link")?.attrs?.href;
    if (typeof href === "string" && !refs.links.some((l) => l.field === field && l.block === block && l.href === href)) {
      refs.links.push({ field, block, href });
    }
    return;
  }
  for (const child of node.content ?? []) collectRichtext(child, field, block, refs);
}

// ── 站內連結由誰接 ──────────────────────────────────────────────────────────

/** 連結指到哪一種內容的哪一個 slug;不是站內、或不確定由誰接 → null。 */
type LinkResolver = (href: string) => { type: string; slug: string } | null;

async function linkResolver(manifests: readonly DeclarativeManifest[]): Promise<LinkResolver> {
  try {
    const [origins, runtime] = await Promise.all([
      siteOrigins(),
      // loader 只能動態載入(同 agent-tools-core.ts 檔頭)。
      import("@/ext/loader").then(({ getExtRuntime }) => getExtRuntime()),
    ]);
    const byId = new Map(manifests.map((manifest) => [manifest.id, manifest]));
    const compiled = new Set(runtime.all.map((ext) => ext.id));
    return (href) => {
      if (!/^https?:\/\//i.test(href) || !ownOrigin(href, origins) || !URL.canParse(href)) return null;
      const segments = decodePathSegments(new URL(href).pathname.split("/").filter((s) => s.length > 0));
      if (!segments) return null;
      // 真的派送時用的同一條規則:站台自己的頁面先接的話,這裡就不知道。
      const match = matchPublicRoute(runtime.enabled, segments);
      const manifest = match && !compiled.has(match.ext.id) ? byId.get(match.ext.id) : undefined;
      if (!manifest) return null;
      for (const route of publicRoutesOf(manifest)) {
        const params = matchSegments(compilePattern(route.pattern), segments);
        if (!params) continue;
        const type = `${manifest.id}.${route.contentType}`;
        const slug = Object.values(params).pop();
        if (route.view !== "detail" || !slug) return null;
        // 站台換掉的單篇頁自己決定找不到時怎麼辦。
        return overrideRegistry.has(manifest.id, surfaceIds.publicDetail(type)) ? null : { type, slug };
      }
      return null;
    };
  } catch (error) {
    console.error("[content-checks] links could not be resolved", error);
    return () => null;
  }
}

/** 前台會畫成連結的寫法(同 views/richtext-render.tsx)。 */
const DRAWN_LINK = /^(?:https?:\/\/|mailto:)/i;

// ── 查 ──────────────────────────────────────────────────────────────────────

/** 一條 IN 查詢最多幾個值(D1 一條查詢最多 100 個參數)。 */
const IN_MAX = 80;
/** 一次檢查最多幾條查詢:超過的不查 = 不知道。 */
const MAX_QUERIES = 12;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** 型別 → 值的集合,拆成一條一條 IN 查詢。 */
function batches(pairs: Iterable<readonly [string, string]>): { type: string; values: string[] }[] {
  const byType = new Map<string, Set<string>>();
  for (const [type, value] of pairs) byType.set(type, (byType.get(type) ?? new Set()).add(value));
  return [...byType].flatMap(([type, values]) => chunks([...values], IN_MAX).map((part) => ({ type, values: part })));
}

const pair = (type: string, value: string) => `${type}\u0000${value}`;

export interface CheckedEntry {
  fields: readonly DeclarativeField[];
  data: Record<string, unknown>;
}

/**
 * 檢查一批內容,照傳入的順序各回一份問題清單。maxImages:最多問幾張圖的替代文字。
 * 任何一種查詢失敗,那一種就當作不知道;不 throw。
 */
export async function checkContent(
  entries: readonly CheckedEntry[],
  options: { maxImages: number },
): Promise<ContentProblem[][]> {
  const refs = entries.map((entry) => collectRefs(entry.fields, entry.data));
  const links = refs.flatMap((r) => r.links).filter((link) => DRAWN_LINK.test(link.href));
  const hasRelations = refs.some((r) => r.relations.length > 0);
  const manifests = links.length > 0 || hasRelations ? await enabledManifests().catch(() => []) : [];
  // 目標的型別現在不存在(插件停用或移除):內容可能還在,不知道。
  const knownTypes = new Set(manifests.flatMap((m) => (m.contentTypes ?? []).map((ct) => `${m.id}.${ct.name}`)));
  const resolve = links.length > 0 ? await linkResolver(manifests) : () => null;
  const targets = new Map(links.map((link) => [link.href, resolve(link.href)]));

  let budget = MAX_QUERIES;
  /** key → published / draft / none;不在裡面 = 沒查到(不知道)。 */
  const slugs = new Map<string, "published" | "draft" | "none">();
  const ids = new Map<string, boolean>();
  const slugBatches = batches([...targets.values()].flatMap((t) => (t ? [[t.type, t.slug] as const] : [])));
  const idBatches = batches(refs.flatMap((r) => r.relations.flatMap((rel) => (knownTypes.has(rel.type) ? [[rel.type, rel.id] as const] : []))));
  const alts = new Map<string, boolean>();
  const imageKeys = [...new Set(refs.flatMap((r) => r.images.map((i) => i.key)))].slice(0, options.maxImages);

  await Promise.all([
    ...slugBatches.map(async ({ type, values }) => {
      if (budget-- <= 0) return;
      const rows = await db()
        .select({ slug: contents.slug, status: contents.status })
        .from(contents)
        .where(and(eq(contents.type, type), inArray(contents.slug, values)));
      for (const value of values) {
        const found = rows.filter((row) => row.slug === value);
        slugs.set(pair(type, value), found.length === 0 ? "none" : found.some((row) => row.status === "published") ? "published" : "draft");
      }
    }),
    ...idBatches.map(async ({ type, values }) => {
      if (budget-- <= 0) return;
      const rows = await db()
        .select({ id: contents.id })
        .from(contents)
        .where(and(eq(contents.type, type), inArray(contents.id, values)));
      const found = new Set(rows.map((row) => row.id));
      for (const value of values) ids.set(pair(type, value), found.has(value));
    }),
    ...imageKeys.map(async (key) => {
      const file = await headFile(key);
      // 檔案不在(被刪了):有沒有替代文字已經不是重點,不報。
      if (file) alts.set(key, Boolean(file.alt));
    }),
  ].map((work) => work.catch((error: unknown) => console.error("[content-checks] a lookup failed", error))));

  return refs.map((r) => [
    ...r.links.flatMap((link): ContentProblem[] => {
      const at = { field: link.field, block: link.block };
      const shown = link.href.slice(0, 200);
      if (!DRAWN_LINK.test(link.href)) {
        return [{ kind: "hidden_link", ...at, message: `The link "${shown}" shows as plain text on the site: it needs a full address (https://…).`, subject: shown }];
      }
      const target = targets.get(link.href);
      const state = target ? slugs.get(pair(target.type, target.slug)) : undefined;
      if (state === "none") return [{ kind: "broken_link", ...at, message: `The link ${shown} goes to a page that does not exist.`, subject: shown }];
      if (state === "draft") return [{ kind: "unpublished_link", ...at, message: `The link ${shown} goes to an entry that is still a draft, so visitors can't open it.`, subject: shown }];
      return [];
    }),
    ...r.images.flatMap((image): ContentProblem[] =>
      alts.get(image.key) === false
        ? [{
            kind: "missing_alt",
            field: image.field,
            ...(image.block === undefined ? {} : { block: image.block }),
            message: `The picture ${image.key} has no alt text. Set it with core.media.set_alt.`,
            subject: image.key,
          }]
        : [],
    ),
    ...r.relations.flatMap((rel): ContentProblem[] =>
      ids.get(pair(rel.type, rel.id)) === false
        ? [{ kind: "deleted_relation", field: rel.field, message: `Points at ${rel.type} "${rel.id}", which no longer exists.`, subject: rel.id }]
        : [],
    ),
  ]);
}
