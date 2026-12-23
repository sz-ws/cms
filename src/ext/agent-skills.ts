import { z } from "zod";
import type { Locale } from "@/lib/i18n/index";
import { resolveLocalizedString, type LocalizedString } from "../lib/i18n/localized";
import {
  AI_SKILLS_SETTING,
  SKILL_ID_RE,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_TITLE_MAX,
  SKILL_WHEN_MAX,
  parseOwnerSkills,
  skillText,
  type OwnerSkill,
} from "../lib/ai-skills";
import { lazySchema } from "../lib/lazy-schema";
import type { ExtRuntime } from "./loader";

// 插件教助理做事:Extension.agentSkills 與宣告式 manifest 的 agentSkills 是同一個形狀、同一份規則。
//
// 與 agentGuide 的分工:agentGuide 每次對話都帶著(所以只有 1200 字,寫「這個插件管什麼」);
// 技能只有標題與「什麼時候用」進 prompt,步驟等助理用 core.skills.load 讀的時候才給。
//
// 三個來源:
//   1. 已啟用插件的 agentSkills(編譯進來的與宣告式的)。
//   2. registerAgentSkills:替一個宣告式插件多帶技能的程式碼強化層(同 overrides.ts 的作法 ——
//      檔案編譯進網站,那個插件啟用時才算數)。內建的 blog 走這條,因為它的 manifest 在 registry。
//   3. 站長自己寫的(設定 core.ai.skills)。
//
// 技能是文字、不是權限:工具清單、哪些要核可,都不看這裡。
//
// ── import 注意事項 ───────────────────────────────────────────────────────────
// dx/manifest.ts 會 import 本檔,而 scripts/gen-manifest-schema.mts 用 Node 直接載入它:有執行期
// 內容的 import 只能是相對路徑、而且那條鏈不能碰 db / settings / loader(它們在函式裡才載入)。

export interface AgentSkill {
  /** 插件內唯一;助理以 `<extId>/<id>` 指名。 */
  id: string;
  /** 一行標題。 */
  title: LocalizedString;
  /** 什麼時候該用,一句話。助理只憑這一句決定要不要讀步驟。 */
  when: LocalizedString;
  /** 步驟。可以提工具名(點分寫法)。 */
  instructions: LocalizedString;
}

/** 一個插件最多幾個技能。 */
export const AGENT_SKILLS_MAX = 8;
/** 宣告式 manifest 用 agentSkills 要標的 coreApi(manifest 是 strict,舊 core 會整份拒絕)。 */
export const AGENT_SKILLS_SINCE = "2.3.0";

function localizedSkillText(max: number, singleLine: boolean) {
  const text = skillText(max, singleLine);
  return z.union([
    text,
    z
      .object({ en: text.optional(), "zh-Hant": text.optional() })
      .strict()
      .refine((value) => value.en !== undefined || value["zh-Hant"] !== undefined, {
        message: "localized string requires at least one locale (en / zh-Hant)",
      }),
  ]);
}

export const agentSkillsSchema = lazySchema(() =>
  z
    .array(
      z
        .object({
          id: z.string().regex(SKILL_ID_RE, "invalid skill id"),
          title: localizedSkillText(SKILL_TITLE_MAX, true),
          when: localizedSkillText(SKILL_WHEN_MAX, true),
          instructions: localizedSkillText(SKILL_INSTRUCTIONS_MAX, false),
        })
        .strict(),
    )
    .min(1)
    .max(AGENT_SKILLS_MAX)
    .superRefine((skills, ctx) => {
      const seen = new Set<string>();
      skills.forEach((skill, index) => {
        if (seen.has(skill.id)) {
          ctx.addIssue({ code: "custom", path: [index, "id"], message: `duplicate skill id "${skill.id}"` });
        }
        seen.add(skill.id);
      });
    }),
);

// ---- 程式碼強化層的登記 ----

const registered = new Map<string, readonly AgentSkill[]>();

/**
 * 替宣告式插件 `extId` 多帶技能(從 extensions/registry.ts 的 import 鏈呼叫,載入期登記)。插件沒
 * 啟用就不算數;它的 manifest 自己有同 id 的技能時,用 manifest 的。編譯進來的插件直接寫
 * Extension.agentSkills,不用這個。
 */
export function registerAgentSkills(extId: string, skills: readonly AgentSkill[]): void {
  // 正式站不驗(同 types.ts validatesCompiledManifests 的理由:編譯進來的東西測試裡驗過了,不讓每個
  // 冷的 isolate 多付一次)。
  if (process.env.NODE_ENV !== "production") {
    const parsed = agentSkillsSchema().safeParse(skills);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      throw new Error(`[agent-skills] invalid skills for "${extId}": ${issues}`);
    }
  }
  registered.set(extId, skills);
}

// ---- 收集 ----

/** 站長自己寫的技能的來源代號。剛好有插件也叫這個 id 時,同名的以站長的為準(排在前面)。 */
export const OWNER_SKILL_SOURCE = "site";

export interface ResolvedSkill {
  /** `<extId>/<id>`;站長寫的是 `site/<id>`。 */
  ref: string;
  /** 哪個插件的;null = 站長寫的。 */
  plugin: string | null;
  title: string;
  when: string;
  instructions: string;
}

export interface SkillExtension {
  id: string;
  name: LocalizedString;
  agentSkills?: readonly AgentSkill[];
}

/** 一行:插件來的字已經驗過,這裡只是保險(手改的 DB 列也不會多出一行假的規則)。 */
function oneLine(text: string, max: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

/** 全部技能,站長寫的排最前面(篇幅不夠時最後才省略)。純函式。 */
export function collectAgentSkills(input: {
  extensions: readonly SkillExtension[];
  ownerSkills: readonly OwnerSkill[];
  locale: Locale;
}): ResolvedSkill[] {
  const { locale } = input;
  const out: ResolvedSkill[] = input.ownerSkills.map((skill) => ({
    ref: `${OWNER_SKILL_SOURCE}/${skill.id}`,
    plugin: null,
    title: oneLine(skill.title, SKILL_TITLE_MAX),
    when: oneLine(skill.when, SKILL_WHEN_MAX),
    instructions: skill.instructions,
  }));
  for (const ext of input.extensions) {
    const own = ext.agentSkills ?? [];
    const ownIds = new Set(own.map((skill) => skill.id));
    const extra = (registered.get(ext.id) ?? []).filter((skill) => !ownIds.has(skill.id));
    for (const skill of [...own, ...extra]) {
      const title = resolveLocalizedString(skill.title, locale);
      const when = resolveLocalizedString(skill.when, locale);
      const instructions = resolveLocalizedString(skill.instructions, locale);
      if (!title || !when || !instructions) continue;
      out.push({
        ref: `${ext.id}/${skill.id}`,
        plugin: resolveLocalizedString(ext.name, locale) ?? ext.id,
        title: oneLine(title, SKILL_TITLE_MAX),
        when: oneLine(when, SKILL_WHEN_MAX),
        instructions: instructions.slice(0, SKILL_INSTRUCTIONS_MAX),
      });
    }
  }
  return out;
}

/** 讀當下站台狀態:已啟用的插件與站長寫的技能。 */
export async function loadAgentSkills(
  locale: Locale,
  runtime?: Pick<ExtRuntime, "enabled">,
): Promise<ResolvedSkill[]> {
  const [rt, stored] = await Promise.all([
    runtime ?? import("./loader").then(({ getExtRuntime }) => getExtRuntime()),
    import("../lib/settings").then(({ getPlainSetting }) => getPlainSetting<unknown>(AI_SKILLS_SETTING)),
  ]);
  return collectAgentSkills({ extensions: rt.enabled, ownerSkills: parseOwnerSkills(stored), locale });
}
