import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { format, getMessages } from "@/lib/i18n/index";
import type { Locale, MessageKey } from "@/lib/i18n/index";
import { resolveLocalizedString } from "@/lib/i18n/localized";
import { contents } from "@/lib/schema";
import type { AgentPage } from "../agent-page-request";
import type { AgentToolRegistry } from "../agent-tools";
import { EXPECTED_FIELDS, listAgentTypes, type AgentContentType } from "./agent-types";
import type { DeclarativeField } from "./manifest";
import { getContentProvider } from "./runtime";

// 空的對話面板上那幾個「可以請它做什麼」:從站上現有的東西算出來,按下去就是送出那一句話。
// 不問模型:每種內容一條計數查詢(最多 6 種),圖片看媒體庫的第一頁。哪一項查不到就少那一項。
// 只列這次真的有工具可以做的事。

const MAX_TYPES = 6;
/** 一種內容最多數幾筆:每次打開面板都會數,成本不能跟著網站變大。 */
const MAX_ROWS = 2000;
const MAX_SUGGESTIONS = 4;
/** 圖片欄空著要人選圖,內文空著是另一種「空」:只看一句話就補得上的。 */
const fillable = (field: DeclarativeField): boolean => field.type === "text" && EXPECTED_FIELDS.has(field.key);
const EVENT_LIKE = /event|activit|meetup|workshop|活動|報名/i;

interface TypeFacts {
  type: AgentContentType;
  label: string;
  total: number;
  drafts: number;
  /** 空著的欄位裡,最多筆缺的那一個。 */
  blank: { field: string; count: number } | null;
}

const translate = (locale: Locale, key: MessageKey, vars: Record<string, string | number> = {}): string => format(getMessages(locale)[key], vars);

async function factsOf(type: AgentContentType, locale: Locale): Promise<TypeFacts> {
  const fields = type.ct.fields.filter(fillable).slice(0, 3);
  const rows = db().select({ data: contents.data, status: contents.status }).from(contents).where(eq(contents.type, type.typeKey)).limit(MAX_ROWS).as("counted");
  const blankText = (key: string) => sql`trim(coalesce(json_extract(${rows.data}, ${`$."${key}"`}), '')) = ''`;
  const [row] = await db()
    .select({
      total: sql<number>`count(*)`,
      drafts: sql<number>`coalesce(sum(${rows.status} = 'draft'), 0)`,
      ...Object.fromEntries(fields.map((field, i) => [`f${i}`, sql<number>`coalesce(sum(${blankText(field.key)}), 0)`])),
    })
    .from(rows);
  const counts = row as unknown as Record<string, number>;
  const blanks = fields
    .map((field, i) => ({ field: resolveLocalizedString(field.label, locale) ?? field.key, count: counts[`f${i}`] ?? 0 }))
    .filter(({ count }) => count > 0)
    .sort((a, b) => b.count - a.count);
  return {
    type,
    label: resolveLocalizedString(type.ct.label, locale) ?? type.ct.name,
    total: counts.total ?? 0,
    drafts: counts.drafts ?? 0,
    blank: blanks[0] ?? null,
  };
}

/** 同一次打開面板數過的類型(typeKey → 結果):這一頁的建議與整站的建議會問到同一種。 */
export type SuggestionFacts = Map<string, Promise<TypeFacts>>;

function factsOnce(type: AgentContentType, locale: Locale, known: SuggestionFacts): Promise<TypeFacts> {
  const counted = known.get(type.typeKey) ?? factsOf(type, locale);
  known.set(type.typeKey, counted);
  return counted;
}

/** 查不到就當作沒有:建議少一項,面板照開。 */
async function orNull<T>(what: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (error) {
    console.error(`[agent-suggestions] ${what} could not be read`, error);
    return null;
  }
}

export interface SuggestionSources {
  registry: AgentToolRegistry;
  locale: Locale;
  /** 媒體庫第一頁裡沒有替代文字的圖片有幾張。 */
  imagesWithoutAlt: () => Promise<number>;
  /** 跟 pageSuggestions 給同一個,同一種內容只數一次。 */
  facts?: SuggestionFacts;
}

/** 整個網站的建議。 */
export async function siteSuggestions({ registry, locale, imagesWithoutAlt, facts: counted = new Map() }: SuggestionSources): Promise<string[]> {
  const can = (tool: string) => registry.get(tool) !== null;
  // 後台沒有編輯頁的(收件匣、別的內容用的資料)不是人會去寫的東西。
  const types = (await orNull("content types", listAgentTypes) ?? []).filter((type) => type.editPath !== null);
  const [facts, noAlt] = await Promise.all([
    Promise.all(types.slice(0, MAX_TYPES).map((type) => orNull(type.typeKey, () => factsOnce(type, locale, counted)))),
    can("core.media.set_alt") ? orNull("media", imagesWithoutAlt) : null,
  ]);
  const known = facts.filter((fact) => fact !== null);
  const most = <T,>(items: readonly T[], size: (item: T) => number): T | undefined => [...items].sort((a, b) => size(b) - size(a))[0];

  const out: string[] = [];
  const blank = most(known.filter((fact) => fact.blank), (fact) => fact.blank!.count);
  if (blank) out.push(translate(locale, "agent.suggest.blank", { count: blank.blank!.count, type: blank.label, field: blank.blank!.field }));
  if (noAlt) out.push(translate(locale, "agent.suggest.alt", { count: noAlt }));
  const empty = known.find((fact) => fact.total === 0);
  if (empty) out.push(translate(locale, "agent.suggest.first", { type: empty.label }));
  const eventLike = types.some((type) => EVENT_LIKE.test(`${type.typeKey} ${JSON.stringify(type.ct.label ?? "")}`));
  if (!eventLike && can("core.section.install")) out.push(translate(locale, "agent.suggest.events"));
  const drafts = most(known.filter((fact) => fact.drafts > 0), (fact) => fact.drafts);
  if (drafts) out.push(translate(locale, "agent.suggest.drafts", { count: drafts.drafts, type: drafts.label }));
  if (known.some((fact) => fact.total > 0) && can("core.site.worklist")) out.push(translate(locale, "agent.suggest.check"));
  return out.slice(0, MAX_SUGGESTIONS);
}

/** 從某一頁打開時,先列跟那一頁有關的。 */
export async function pageSuggestions(page: AgentPage | null, locale: Locale, counted: SuggestionFacts = new Map()): Promise<string[]> {
  // 收件匣是別人寫的,助理只讀;後台的其他頁沒有現成的事可以提。
  if (!page?.type || page.inbox) return [];
  const say = (key: MessageKey, vars: Record<string, string | number> = {}) => translate(locale, key, { type: page.typeLabel ?? "", ...vars });
  if (page.kind === "new") return [say("agent.suggest.page.draft")];
  return (
    (await orNull(page.path, async () => {
      const type = (await listAgentTypes()).find((item) => item.typeKey === page.type);
      if (!type) return [];
      if (page.kind === "list") {
        const { blank, total } = await factsOnce(type, locale, counted);
        return [
          ...(blank ? [say("agent.suggest.blank", { count: blank.count, field: blank.field })] : []),
          say(total === 0 ? "agent.suggest.first" : "agent.suggest.page.another"),
        ];
      }
      const entry = page.id ? await (await getContentProvider()).get(type.typeKey, page.id) : null;
      if (!entry) return [];
      const blank = type.ct.fields.find((field) => fillable(field) && String(entry.data[field.key] ?? "").trim() === "");
      return [
        ...(blank ? [say("agent.suggest.page.blank", { field: resolveLocalizedString(blank.label, locale) ?? blank.key })] : []),
        say("agent.suggest.page.proofread"),
        ...(entry.status === "draft" ? [say("agent.suggest.page.ready")] : []),
      ];
    })) ?? []
  );
}
