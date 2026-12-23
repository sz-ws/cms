import { z } from "zod";
import { lazySchema } from "./lazy-schema";

// 給 AI 的技能:一件常做的事怎麼做。助理平常只看到標題與「什麼時候用」,真的要做那件事時才用
// core.skills.load 把步驟讀進來 —— 寫得再細,也不佔每一次對話的篇幅(AI 說明 core.ai.notes 則是
// 每次都帶著)。
//
// 這支是純模組(只有 zod):字數上限、站長自己寫的技能(設定 core.ai.skills)的規則。設定頁的
// 管理元件、伺服器的設定驗證與 src/ext/agent-skills.ts(插件的技能、讀取)共用。
//
// 技能只是文字。它不給任何權限:能用哪些工具、哪些動作要先核可,由工具登錄與面板決定,跟技能
// 寫了什麼無關。

export const AI_SKILLS_SETTING = "core.ai.skills";

/** 小寫開頭,之後小寫英數與連字號;40 字內。 */
export const SKILL_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const SKILL_TITLE_MAX = 80;
export const SKILL_WHEN_MAX = 200;
export const SKILL_INSTRUCTIONS_MAX = 4_000;
/** 站長自己寫的最多幾個(整份存在一個設定裡,設定表每個冷的 isolate 都要讀)。 */
export const OWNER_SKILLS_MAX = 12;

/** 技能裡的一段文字:去頭尾空白後不能是空的;標題與「什麼時候用」會排成一行,不收換行。 */
export function skillText(max: number, singleLine: boolean) {
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((text) => !singleLine || !/[\r\n\u2028\u2029]/.test(text), { message: "must be a single line" });
}

export const ownerSkillsSchema = lazySchema(() =>
  z
    .array(
      z.strictObject({
        id: z.string().regex(SKILL_ID_RE),
        title: skillText(SKILL_TITLE_MAX, true),
        when: skillText(SKILL_WHEN_MAX, true),
        instructions: skillText(SKILL_INSTRUCTIONS_MAX, false),
      }),
    )
    .max(OWNER_SKILLS_MAX)
    .superRefine((skills, ctx) => {
      const seen = new Set<string>();
      skills.forEach((skill, index) => {
        if (seen.has(skill.id)) ctx.addIssue({ code: "custom", path: [index, "id"], message: "duplicate_id" });
        seen.add(skill.id);
      });
    }),
);

export type OwnerSkill = z.infer<ReturnType<typeof ownerSkillsSchema>>[number];

/** 存著的設定 → 技能。沒存過或清空是空的;壞掉的值(有人直接改了 DB 列)也當空,留一筆 log。 */
export function parseOwnerSkills(value: unknown): OwnerSkill[] {
  if (value === undefined || value === null || value === "") return [];
  const parsed = ownerSkillsSchema().safeParse(value);
  if (parsed.success) return parsed.data;
  console.error(`[ai-skills] ignoring malformed ${AI_SKILLS_SETTING}`, parsed.error.issues);
  return [];
}

/**
 * 新技能的代號:標題裡的英數字,沒有(例如中文標題)就用 skill。撞名加數字。
 * 代號只給 AI 指名用,設定頁不讓人填;存過的技能改了標題,代號不變。
 */
export function newSkillId(title: string, taken: ReadonlySet<string>): string {
  const base =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^[^a-z]+/, "")
      .slice(0, 32)
      .replace(/-+$/, "") || "skill";
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  }
}
