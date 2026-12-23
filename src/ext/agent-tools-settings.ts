import { z } from "zod";
import { isFullAdmin } from "@/lib/auth";
import type { Locale } from "@/lib/i18n";
import { resolveLocalizedString } from "@/lib/i18n/localized";
import { getLocale } from "@/lib/i18n/server";
import { validateSettingValue, type SettingValueErrorCode } from "@/lib/setting-validation";
import { allowedSettingFields, CORE_SETTINGS, getPlainSetting, setSettings, type SettingField } from "@/lib/settings";
import { AGENT_PREVIEW_MAX_LINES, AGENT_PREVIEW_MAX_TEXT, type AgentPreview, type AgentPreviewLine } from "./agent-preview";
import { defineAgentTool } from "./agent-tools";
import type { AgentTool, AgentToolCtx } from "./agent-tools";

// core.settings.update:助理提案改設定,管理者看過改前改後、核准才寫入。
//
// 能改哪些**只看欄位定義上的 agentEditable: true**(core 的在 lib/settings.ts,程式碼插件的在 settings[];
// 宣告式插件的 manifest 不收這個 key),
// 不從名字猜。沒標的一律拒絕,以後新增的設定預設就是不能改。值的規則同設定頁(validateSettingValue)。
//
// panelOnly:AI 連線的 write 是叫了就做,沒有人先看過預覽。

const MAX_CHANGES = 10;
const MAX_VALUE_CHARS = 2000;

type Value = string | number | boolean;
interface PlannedChange {
  key: string;
  field: SettingField;
  before: unknown;
  after: Value;
}
type PlanResult = { ok: true; changes: PlannedChange[]; preview: AgentPreview } | { ok: false; problems: string[] };

const schema = z
  .object({
    changes: z
      .array(z.object({ key: z.string().min(1).max(120), value: z.union([z.string().max(MAX_VALUE_CHARS), z.number(), z.boolean()]) }).strict())
      .min(1)
      .max(MAX_CHANGES),
  })
  .strict();

const isEditable = (field: SettingField | undefined): field is SettingField =>
  field?.agentEditable === true && field.secret !== true;

const PROBLEMS: Record<SettingValueErrorCode, string> = {
  required: "cannot be empty",
  expected_string: "must be text",
  expected_number: "must be a number",
  expected_boolean: "must be true or false",
  invalid_option: "is not one of the choices",
  invalid_color: "must be a colour like #1a2b3c in lowercase",
  invalid_theme: "is not valid",
  invalid_extra_fields: "is not valid",
  invalid_ai_skills: "is not valid",
  too_long: "is too long",
  not_plain_text: "must be one line of plain text without HTML",
  invalid_link: "must be a page on this site such as /products, or an https:// address",
  invalid_date: "must be a date like 2026-01-31",
  invalid_origin: "must be a full site address such as https://example.com, without a page path",
  not_serializable: "is not valid",
};

function valueProblem(field: SettingField, value: Value): string | null {
  // validateSettingValue 把空字串當成「沒填」放行;只有文字與顏色清空才有意義。
  const textLike = field.type === "text" || field.type === "textarea" || field.type === "color";
  if (typeof value === "string" && value.trim() === "" && !textLike) return "needs a value";
  // textarea 收任何 JSON(設定頁的陣列、物件用),這裡只收文字。
  if (textLike && typeof value !== "string") return PROBLEMS.expected_string;
  if (field.type === "text" && typeof value === "string" && /[\r\n]/.test(value)) return "must be one line";
  const code = validateSettingValue(field, value);
  if (!code) return null;
  const limit = code === "too_long" && "maxLength" in field && field.maxLength !== undefined ? ` (at most ${field.maxLength} characters)` : "";
  const choices =
    code === "invalid_option" && field.type === "select"
      ? `: ${field.options.slice(0, 40).map((option) => option.value).join(", ")}${field.options.length > 40 ? ", …" : ""}`
      : "";
  return `${PROBLEMS[code]}${limit}${choices}`;
}

const same = (a: unknown, b: Value) => a === b || (b === "" && (a === null || a === undefined));

/** 給人看的值:選項用它的名稱,開關寫開或關,空的寫明是空的。 */
function shown(field: SettingField, value: unknown, locale: Locale): string {
  if (value === undefined || value === null || value === "") return locale === "en" ? "(empty)" : "(空白)";
  if (typeof value === "boolean") return locale === "en" ? (value ? "On" : "Off") : value ? "開" : "關";
  if (field.type === "select") {
    const option = field.options.find((item) => item.value === value);
    if (option) return resolveLocalizedString(option.label, locale) ?? option.value;
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}

function valueLines(change: "added" | "removed", text: string): AgentPreviewLine[] {
  const chars = [...text];
  const lines: AgentPreviewLine[] = [];
  // 一半的上限:一個 emoji 可能算兩個字。
  const size = AGENT_PREVIEW_MAX_TEXT / 2;
  for (let i = 0; i < chars.length; i += size) lines.push({ change, text: chars.slice(i, i + size).join("") });
  return lines;
}

async function planChanges(changes: z.output<typeof schema>["changes"], locale: Locale): Promise<PlanResult> {
  const fields = await allowedSettingFields();
  const problems: string[] = [];
  const planned: PlannedChange[] = [];
  for (const { key, value } of changes) {
    const field = fields.get(key);
    if (!isEditable(field)) {
      const usable = [...fields].filter(([, item]) => isEditable(item)).map(([name]) => name);
      return {
        ok: false,
        problems: [
          `${key}: ${field ? "the owner changes this one by hand under Settings" : "there is no such setting"}. You can change: ${usable.join(", ")}`,
        ],
      };
    }
    if (planned.some((change) => change.key === key)) {
      problems.push(`${key}: listed twice`);
      continue;
    }
    const problem = valueProblem(field, value);
    if (problem) {
      problems.push(`${key}: ${problem}`);
      continue;
    }
    const before = await getPlainSetting<unknown>(key, field.default);
    if (same(before, value)) problems.push(`${key}: already has this value; leave it out`);
    else planned.push({ key, field, before, after: value });
  }
  if (problems.length > 0) return { ok: false, problems };

  const lines = planned.flatMap(({ key, field, before, after }): AgentPreviewLine[] => [
    { change: "kept", heading: true, text: (resolveLocalizedString(field.label, locale) ?? key).slice(0, AGENT_PREVIEW_MAX_TEXT) },
    ...valueLines("removed", shown(field, before, locale)),
    ...valueLines("added", shown(field, after, locale)),
  ]);
  if (lines.length > AGENT_PREVIEW_MAX_LINES) {
    return { ok: false, problems: ["changes: too much to show for approval in one go; change fewer settings at a time"] };
  }
  return { ok: true, changes: planned, preview: { kind: "changes", lines } };
}

/** 摘要拿到的是沒驗過的參數。core 設定寫得出名稱,插件的寫 key。 */
function changedNames(args: unknown, locale: Locale): string {
  const changes = (args as { changes?: unknown } | null)?.changes;
  if (!Array.isArray(changes)) return "";
  const names = changes.slice(0, MAX_CHANGES).flatMap((change: unknown) => {
    const key = (change as { key?: unknown } | null)?.key;
    if (typeof key !== "string") return [];
    const field = CORE_SETTINGS.find((item) => item.key === key);
    return [(field && resolveLocalizedString(field.label, locale)) ?? key.slice(0, 60)];
  });
  return names.join(locale === "en" ? ", " : "、");
}

function requireFullAdmin(ctx: AgentToolCtx): void {
  if (!isFullAdmin(ctx.user)) throw new Error("Only a site admin can change settings.");
}

export function settingsWriteTools(): AgentTool[] {
  const keys = CORE_SETTINGS.filter(isEditable).map((field) => `${field.key} (${field.type})`).join(", ");
  return [
    defineAgentTool({
      name: "core.settings.update",
      description:
        "Change ordinary settings of the site. The user sees each value before and after, and approves. " +
        `You can change: ${keys}, and settings a plugin marks as changeable by you. ` +
        "The bar at the top of the site needs core.notice.enabled true as well as its text. " +
        "Read the current values with core.settings.get first. Anything about payment, email, sign-in, access, plugin sources, " +
        "keys or the assistant itself is changed by the owner under Settings; say where instead of trying.",
      kind: "write",
      risk: "live",
      panelOnly: true,
      schema,
      summarize: (args, locale) => {
        const names = changedNames(args, locale);
        return locale === "zh-Hant" ? `更改設定:${names}` : `Change settings: ${names}`;
      },
      check: async (ctx, args) => {
        // loop 把丟錯的 check 當成通過,那樣會出一張沒有預覽的確認卡,所以查不下去也回一句話。
        try {
          requireFullAdmin(ctx);
          const plan = await planChanges(args.changes, await getLocale());
          return plan.ok ? null : plan.problems.join("\n");
        } catch (e) {
          console.error("[agent-tools-settings] check failed", e);
          return isFullAdmin(ctx.user) ? "The settings could not be checked just now. Try again." : "Only a site admin can change settings.";
        }
      },
      subject: async (_ctx, args) => ({
        versions: Object.fromEntries(
          await Promise.all(
            args.changes.map(async ({ key }) => [key, JSON.stringify(await getPlainSetting<unknown>(key, null))] as const),
          ),
        ),
      }),
      preview: async (_ctx, args) => {
        const plan = await planChanges(args.changes, await getLocale());
        return plan.ok ? plan.preview : undefined;
      },
      run: async (ctx, args) => {
        requireFullAdmin(ctx);
        const plan = await planChanges(args.changes, await getLocale());
        if (!plan.ok) throw new Error(plan.problems.join("; "));
        await setSettings(Object.fromEntries(plan.changes.map(({ key, after }) => [key, after])));
        return { changed: plan.changes.map(({ key, before, after }) => ({ key, before, after })) };
      },
    }),
  ];
}
