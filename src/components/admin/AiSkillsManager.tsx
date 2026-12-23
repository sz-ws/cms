"use client";

import { useState, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { isImeKeyEvent } from "@/lib/ime";
import { useT } from "@/lib/i18n/I18nProvider";
import {
  AI_SKILLS_SETTING,
  OWNER_SKILLS_MAX,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_TITLE_MAX,
  SKILL_WHEN_MAX,
  newSkillId,
  type OwnerSkill,
} from "@/lib/ai-skills";

// 設定頁的「AI 技能」卡(規則見 lib/ai-skills.ts)。整份清單一起存。
//
// 跟額外欄位那張卡一樣放在 SettingsWorkspace 的 <form> 裡、有自己的儲存鈕,所以:按鈕一律
// type="button";單行輸入框按 Enter 會送出外層表單,在根節點攔掉(組字中的 Enter 不攔)。

interface DraftSkill {
  /** 只給 React 當 key。 */
  row: string;
  /** 存過的代號;新加的是 null,存的時候才從標題取。 */
  id: string | null;
  title: string;
  when: string;
  instructions: string;
}

interface AiSkillsManagerProps {
  initialSkills: OwnerSkill[];
}

function toDrafts(skills: readonly OwnerSkill[]): DraftSkill[] {
  return skills.map((skill) => ({ row: skill.id, ...skill }));
}

/** 草稿 → 要存的清單。存過的代號不動,新的從標題取。 */
function toSkills(drafts: readonly DraftSkill[]): OwnerSkill[] {
  const taken = new Set(drafts.flatMap((draft) => (draft.id === null ? [] : [draft.id])));
  return drafts.map((draft) => {
    const id = draft.id ?? newSkillId(draft.title, taken);
    taken.add(id);
    return {
      id,
      title: draft.title.trim(),
      when: draft.when.trim(),
      instructions: draft.instructions.trim(),
    };
  });
}

function isIncomplete(draft: DraftSkill): boolean {
  return !draft.title.trim() || !draft.when.trim() || !draft.instructions.trim();
}

const LABEL_CLASS = "text-[13px] font-medium text-ink/55";
const INPUT_CLASS =
  "rounded-[calc(8px*var(--admin-radius-scale,1))] border-ink/10 bg-surface text-[14px] text-ink/85 placeholder:text-ink/25";

export function AiSkillsManager({ initialSkills }: AiSkillsManagerProps) {
  const t = useT();
  const router = useRouter();
  const [drafts, setDrafts] = useState<DraftSkill[]>(() => toDrafts(initialSkills));
  const [baseline, setBaseline] = useState(() => JSON.stringify(toSkills(toDrafts(initialSkills))));
  // 按過一次儲存才標錯:剛新增的空白技能不該一出現就是紅的。
  const [attempted, setAttempted] = useState(false);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const next = toSkills(drafts);
  const dirty = JSON.stringify(next) !== baseline;

  function change(update: (list: DraftSkill[]) => DraftSkill[]) {
    setDrafts(update);
    setSaved(false);
    setError(null);
  }

  function addSkill() {
    change((list) => [
      ...list,
      { row: `new#${Date.now()}#${list.length}`, id: null, title: "", when: "", instructions: "" },
    ]);
  }

  function blockEnterSubmit(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Enter" && e.target instanceof HTMLInputElement && !isImeKeyEvent(e)) {
      e.preventDefault();
    }
  }

  async function save() {
    setAttempted(true);
    setSaved(false);
    if (drafts.some(isIncomplete)) {
      setError(t("aiSkills.incomplete"));
      return;
    }
    setError(null);
    setPending(true);
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entries: { [AI_SKILLS_SETTING]: next } }),
      });
      if (res.ok) {
        // 新技能從這裡起有固定的代號,之後改標題也不會換。
        setDrafts((list) => list.map((draft, i) => ({ ...draft, id: draft.id ?? next[i]?.id ?? null })));
        setBaseline(JSON.stringify(next));
        setAttempted(false);
        setSaved(true);
        router.refresh();
        window.setTimeout(() => setSaved(false), 1200);
      } else if (res.status === 401 || res.status === 403) {
        setError(t("aiSkills.notAllowed"));
      } else {
        setError(t("aiSkills.saveFailed"));
      }
    } catch {
      setError(t("aiSkills.saveFailed"));
    } finally {
      setPending(false);
    }
  }

  const status =
    error ?? (saved ? t("aiSkills.saved") : dirty && !pending ? t("aiSkills.unsaved") : null);

  return (
    <div className="flex flex-col gap-4" onKeyDown={blockEnterSubmit}>
      <div className="flex min-w-0 flex-col gap-1">
        <h3 className="text-[17px] font-semibold tracking-[-0.01em] text-ink/90">{t("aiSkills.title")}</h3>
        <p className="text-[12px] leading-relaxed text-ink/40">{t("aiSkills.desc")}</p>
      </div>

      {drafts.length === 0 ? (
        <p className="rounded-[calc(14px*var(--admin-radius-scale,1))] border border-dashed border-ink/20 p-6 text-center text-[13px] text-ink/45">
          {t("aiSkills.empty")}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {drafts.map((draft) => (
            <SkillRow
              key={draft.row}
              draft={draft}
              showErrors={attempted}
              onChange={(patch) =>
                change((list) => list.map((item) => (item.row === draft.row ? { ...item, ...patch } : item)))
              }
              onRemove={() => change((list) => list.filter((item) => item.row !== draft.row))}
            />
          ))}
          <p className="px-1 text-[12px] leading-relaxed text-ink/40">{t("aiSkills.note")}</p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3 border-t border-ink/[0.06] pt-4">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="gap-1.5"
          onClick={addSkill}
          disabled={drafts.length >= OWNER_SKILLS_MAX}
        >
          <Plus className="size-4" />
          {t("aiSkills.add")}
        </Button>
        {drafts.length >= OWNER_SKILLS_MAX && (
          <span className="text-[12px] text-ink/40">{t("aiSkills.limit", { n: OWNER_SKILLS_MAX })}</span>
        )}
        <div className="ml-auto flex items-center gap-3">
          {status && (
            <span
              role={error ? "alert" : "status"}
              className={cn("text-[12px]", error ? "text-red-600" : "text-ink/45")}
            >
              {status}
            </span>
          )}
          <Button type="button" size="sm" onClick={save} disabled={pending || !dirty}>
            {pending ? t("aiSkills.saving") : t("aiSkills.save")}
          </Button>
        </div>
      </div>
    </div>
  );
}

interface SkillRowProps {
  draft: DraftSkill;
  showErrors: boolean;
  onChange: (patch: Partial<Pick<DraftSkill, "title" | "when" | "instructions">>) => void;
  onRemove: () => void;
}

function SkillRow({ draft, showErrors, onChange, onRemove }: SkillRowProps) {
  const t = useT();
  const field = (name: string) => `ai-skill-${draft.row}-${name}`;
  const invalid = (value: string) => (showErrors && !value.trim() ? true : undefined);
  return (
    <div className="flex flex-col gap-3 rounded-[calc(10px*var(--admin-radius-scale,1))] border border-ink/10 bg-surface p-3">
      <div className="flex items-end gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <label htmlFor={field("title")} className={LABEL_CLASS}>
            {t("aiSkills.name")}
          </label>
          <Input
            id={field("title")}
            aria-invalid={invalid(draft.title)}
            className={INPUT_CLASS}
            value={draft.title}
            maxLength={SKILL_TITLE_MAX}
            placeholder={t("aiSkills.namePlaceholder")}
            onChange={(e) => onChange({ title: e.target.value })}
          />
        </div>
        <button
          type="button"
          className="mb-1 rounded-[calc(6px*var(--admin-radius-scale,1))] p-1.5 text-ink/35 transition-colors hover:bg-red-50 hover:text-red-600"
          onClick={onRemove}
          title={t("aiSkills.remove", { name: draft.title.trim() || t("aiSkills.untitled") })}
          aria-label={t("aiSkills.remove", { name: draft.title.trim() || t("aiSkills.untitled") })}
        >
          <Trash2 className="size-4" />
        </button>
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={field("when")} className={LABEL_CLASS}>
          {t("aiSkills.when")}
        </label>
        <Input
          id={field("when")}
          aria-invalid={invalid(draft.when)}
          className={INPUT_CLASS}
          value={draft.when}
          maxLength={SKILL_WHEN_MAX}
          placeholder={t("aiSkills.whenPlaceholder")}
          onChange={(e) => onChange({ when: e.target.value })}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={field("instructions")} className={LABEL_CLASS}>
          {t("aiSkills.instructions")}
        </label>
        <Textarea
          id={field("instructions")}
          aria-invalid={invalid(draft.instructions)}
          className={cn(INPUT_CLASS, "min-h-[120px]")}
          value={draft.instructions}
          maxLength={SKILL_INSTRUCTIONS_MAX}
          placeholder={t("aiSkills.instructionsPlaceholder")}
          onChange={(e) => onChange({ instructions: e.target.value })}
        />
      </div>
    </div>
  );
}
