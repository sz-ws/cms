"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { Label } from "@/components/ui/label";
import { Stepper, StepperItem, StepperList } from "@/components/ui/stepper";
import { StatusButton } from "@/components/ui/status-button";
import type { DeclarativeContentType, DeclarativeField } from "../manifest";
import { fieldErrorText } from "./field-errors";
import { fieldLabel } from "./field-utils";
import { ExtLocaleProvider } from "../ext-locale";
import type { Locale } from "@/lib/i18n/index";
import { getMessages, format } from "@/lib/i18n/index";
import { FIELD_COMPONENTS } from "../fields";
import { getFieldComponent } from "../fields";
import type { ErasedFieldComponentProps } from "../fields";
import { SlugField } from "../fields/SlugField";
import { fieldErrorId, type InputKind } from "../fields/types";
import { toFieldValue, buildFieldValue, buildUpdateValues } from "../fields/field-values";
import { sameFieldValues } from "./form-dirty";
import { StatusToggle } from "./StatusToggle";
import { ExtraFieldsPanel } from "../fields/ExtraFieldsPanel";
import {
  coerceExtraValues,
  readExtraValues,
  type ExtraFieldDef,
} from "@/lib/extra-fields";
import type { FormSnapshot, StoredEntry } from "../edit-conflict";
import { stopEnterSubmit } from "./enter-submit";
import { useEntryEditing, type SaveFailure } from "./use-entry-editing";
import { SignInAgain } from "./SignInAgain";
import { TextMorph } from "torph/react";

// 只有後台的表單有發佈時間;它帶著日曆,公開表單不必下載。
const PublishCheck = dynamic(() => import("./PublishCheck").then((m) => m.PublishCheck));
const PublishScheduleControl = dynamic(() => import("./PublishScheduleControl").then((m) => m.PublishScheduleControl));

// core-v2 §3.3: generic declarative form client. Admin create/edit and public
// anonymous create now share the same field-rendering path (FIELD_COMPONENTS +
// field-values contract) instead of maintaining a second public-only form view.
//
// Admin mode:
//   - used by FormViewPage
//   - create / edit against auto-CRUD POST/PUT
//   - includes status + dirty guard + back navigation
//
// Public mode:
//   - used by publicRoutes view:"form"
//   - anonymous create against auto-CRUD POST on a public:true content type
//   - no status picker, no dirty guard, success message after submit
//   - only renders the safe public field subset (no media/relation/json/etc.)
//
// i18n (spec-extension-i18n.md §2.3): every user-visible string in this file comes
// from the core dictionary, looked up with `getMessages(props.locale)`. It CANNOT use
// useT()/useLocale() — public routes render outside core's I18nProvider — so the
// locale arrives as a prop, server-resolved by FormViewPage (admin) or
// PublicFormBody in interpret.tsx (public), exactly like the `locale` handed to
// ExtLocaleProvider below. This replaces the old `isPublic ? "中文" : "English"`
// ternaries, which picked a LANGUAGE by MODE and so were wrong on both sides
// (English site → Chinese public form; Chinese site → English admin form).
//
// Value contract: FieldValues holds each field's native stored shape
// (string | number | boolean | unknown for json), matching
// src/ext/dx/fields/types.ts FieldComponentProps — not the old
// all-strings-and-booleans FormState. date is epoch-ms number (see
// content-provider.ts + fields/DateField.tsx doc comment).

interface FormViewBaseProps {
  extId: string;
  typeName: string; // local content type name
  fields: DeclarativeField[];
  /** Content type's slugField (manifest.ts contentTypeSchema), wired down so
   * SlugField can auto-sync from the right source field's live value. */
  slugField?: string;
  /** spec-extension-i18n.md #4–#7:當前 locale。admin 由 FormViewPage server resolve、
   * public 由 PublicFormBody(interpret)resolve 後傳入;供 fieldLabel + 下放給整棵
   * field control 樹(ExtLocaleProvider),public 頁無 I18nProvider 亦可運作。 */
  locale: Locale;
}

export interface AdminFormViewProps extends FormViewBaseProps {
  mode?: "admin";
  backHref: string; // 儲存後導回列表
  initialId?: string;
  initialData?: Record<string, unknown>;
  initialStatus?: "draft" | "published";
  /** row 層排程發佈時戳(epoch ms;null = 未排程)。FormViewPage 從
   * getContentPublishAt 讀出;submit 時以 body.publishAt 流回 provider。 */
  initialPublishAt?: number | null;
  /** Progressive layout declaration from the manifest. Falls back to auto2col. */
  layout?: DeclarativeContentType["layout"];
  /**
   * 1.50.0:只能檢視這一頁的角色 —— 欄位停用、不給儲存列,表單上方一句說明。
   * 真正的門在 CRUD API(沒有「編輯」一律 403)。
   */
  readOnly?: boolean;
  /**
   * 管理員在設定頁替這種內容加的額外欄位(lib/extra-fields.ts)。值住在 data.extra,
   * 由 FormViewPage 在 server 讀好傳進來;插件的 layout.tsx 也收得到(同一份 props)。
   */
  extraFields?: ExtraFieldDef[];
  /** 載入時那一筆的 updatedAt:存檔時當版本號送出,別人先存了就不會被蓋掉。 */
  initialUpdatedAt?: number;
  /** 目前登入的人;本機副本(local-draft.ts)的 key 用。沒給就不留副本。 */
  viewerId?: string;
  /** AdminFormSurface 給的:表單回報自己的狀況,並換上比較新的那一份。 */
  editing?: EditingHost;
}

export interface EditingHost {
  reportDirty: (dirty: boolean) => void;
  /** 自己存成功了,這是新的版本號。 */
  reportSaved: (updatedAt: number) => void;
  /** 有未存的內容時,伺服器那邊換了一份(例如在下面的版本紀錄按了還原)。 */
  newer: StoredEntry | null;
  /** 用這一份重新開始編輯。 */
  loadNewer: (entry: StoredEntry) => void;
}

interface PublicFormModeProps extends FormViewBaseProps {
  mode: "public";
  title: string;
  successMessage?: string;
  submitLabel?: string;
  /** 1.7.0:publicRoute `stepped` passthrough. ≥4 public-renderable fields → the
   * form splits into vendored Stepper steps of ≤3 (last step submits). <4 fields
   * or omitted → single form, unchanged. */
  stepped?: boolean;
}

export type FormViewProps = AdminFormViewProps | PublicFormModeProps;

type FieldValues = Record<string, unknown>;

// AS.3: see the `dirty` state comment in FormView — outlasts RichtextEditor's
// own 300ms onChange debounce so its mount-time value normalisation never
// flips the unsaved-changes guard on by itself.
const MOUNT_GRACE_MS = 600;

const PUBLIC_CARD_SHADOW =
  "shadow-[0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04)] admin:shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04))]";
const PUBLIC_SHELL_SHADOW =
  "shadow-[0_0_0_1px_rgba(0,0,0,0.05),0_16px_48px_-12px_rgba(30,20,50,0.18)] admin:shadow-[var(--admin-shadow-panel,0_0_0_1px_rgba(0,0,0,0.05),0_16px_48px_-12px_rgba(30,20,50,0.18))]";
const PUBLIC_FIELD_TYPES = new Set<DeclarativeField["type"]>([
  "text",
  "number",
  "boolean",
  "date",
  "select",
]);

function publicRenderableFields(fields: DeclarativeField[]): DeclarativeField[] {
  return fields.filter(
    (field) => !field.fields && !field.blocks && PUBLIC_FIELD_TYPES.has(field.type),
  );
}

// 公開表單的手機鍵盤與自動填入,照欄位 key 的最後一個字猜(email、contactPhone、company_website)。
// 猜錯只是鍵盤不同:表單是 noValidate,值照樣送得出去。
const INPUT_KIND: Record<string, InputKind> = {
  email: "email",
  phone: "tel",
  tel: "tel",
  mobile: "tel",
  website: "url",
};

export function inputKindOf(field: DeclarativeField): InputKind | undefined {
  if (field.type !== "text" || field.multiline) return undefined;
  const words = field.key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[_-]/);
  return INPUT_KIND[words.at(-1)!] ?? (field.key === "name" ? "name" : undefined);
}

// ---- stepped public forms (1.7.0) ----
// Mirrors InstallPromptsDialog's chunkPrompts/stepComplete approach (see
// src/app/(admin)/admin/extensions/InstallPromptsDialog.tsx): ≥4 fields → chunks
// of ≤3, last chunk submits; <4 fields → the whole set as a single "step" so the
// rest of the render path doesn't need a separate branch.
const MAX_STEP_FIELDS = 3;
const STEPPED_MIN_FIELDS = 4;

function chunkFields(fields: DeclarativeField[]): DeclarativeField[][] {
  if (fields.length < STEPPED_MIN_FIELDS) return [fields];
  const steps: DeclarativeField[][] = [];
  for (let i = 0; i < fields.length; i += MAX_STEP_FIELDS) {
    steps.push(fields.slice(i, i + MAX_STEP_FIELDS));
  }
  return steps;
}

/** A field counts as "filled" for step-gating purposes; boolean has no empty state. */
function isFieldFilled(field: DeclarativeField, values: FieldValues): boolean {
  if (field.type === "boolean") return true;
  const raw = values[field.key];
  if (raw === undefined || raw === null) return false;
  if (typeof raw === "string") return raw.trim().length > 0;
  if (typeof raw === "number") return Number.isFinite(raw);
  return true;
}

// Dirty compares two FieldValues maps by VALUE, not reference. Object/array-
// valued fields (richtext / group / repeater / blocks / relations / media) get
// re-emitted as deeply-equal-but-fresh references on mount (e.g. Tiptap's
// onUpdate normalisation) — a per-key `!==` mistook that for an edit and lit
// the unsaved-changes bar with nothing touched. sameFieldValues normalises both
// sides identically (empty ⇄ absent, empty Tiptap doc ⇄ nothing) then deep-
// compares, so a no-op re-emit is never dirty and Discard reliably clears it.
function sameState(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  return sameFieldValues(a, b);
}

// Seed each field's editor value from stored data. Per-type normalisation lives
// in fields/field-values.ts (toFieldValue) so top-level fields AND nested
// group/repeater/blocks subfields share one contract (Tier 2 v1.2).
function toFieldValues(
  fields: DeclarativeField[],
  data: Record<string, unknown>,
): FieldValues {
  const state: FieldValues = {};
  for (const f of fields) state[f.key] = toFieldValue(f, data[f.key]);
  return state;
}

// spec-extension-i18n.md #4–#7:把整棵 field control 樹包在 ExtLocaleProvider 裡,
// 讓巢狀 client field control(LeafFieldControl / BlocksField / TextFullscreenEditor)
// 能經 useExtLocale() 取 locale——admin 與 public 兩種 mode 一致(public 頁無 core
// I18nProvider,故不能靠 useLocale())。
export function FormView(props: FormViewProps) {
  return (
    <ExtLocaleProvider locale={props.locale}>
      <FormViewInner {...props} />
    </ExtLocaleProvider>
  );
}

function FormViewInner(props: FormViewProps) {
  const router = useRouter();
  const isPublic = props.mode === "public";
  const readOnly = props.mode !== "public" && props.readOnly === true;
  // 字典查表(public 頁無 I18nProvider,故不能用 useT();locale 由 prop 傳入)。
  const m = useMemo(() => getMessages(props.locale), [props.locale]);
  const fields = isPublic ? publicRenderableFields(props.fields) : props.fields;
  const initialData = isPublic ? {} : (props.initialData ?? {});
  const initialEntryStatus = isPublic
    ? "draft"
    : (props.initialStatus ?? "draft");
  const initialPublishAt = isPublic ? null : (props.initialPublishAt ?? null);
  // 額外欄位只在後台:公開表單不畫、不送(匿名建立本來就會丟掉未宣告的 key)。
  const extraDefs = isPublic ? [] : (props.extraFields ?? []);
  const initialExtra = useState(() => readExtraValues(initialData.extra))[0];
  const initialValues = useState<FieldValues>(() =>
    toFieldValues(fields, initialData),
  )[0];

  const initialValuesRef = useRef<FieldValues>(initialValues);
  const initialEntryStatusRef = useRef<"draft" | "published">(initialEntryStatus);
  const initialPublishAtRef = useRef<number | null>(initialPublishAt);
  const initialExtraRef = useRef<FieldValues>(initialExtra);
  const [values, setValues] = useState<FieldValues>(initialValues);
  const [entryStatus, setEntryStatus] = useState<"draft" | "published">(
    initialEntryStatus,
  );
  const [publishAt, setPublishAt] = useState<number | null>(initialPublishAt);
  const [extra, setExtra] = useState<FieldValues>(initialExtra);
  const [submitState, setSubmitState] = useState<"idle" | "success">("idle");
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
  const [showBar, setShowBar] = useState(false);
  const [expired, setExpired] = useState(false);
  /** 內文、JSON、slug 控制項只在掛載時讀一次值:復原副本要整組重新掛載。 */
  const [restoredKey, setRestoredKey] = useState(0);
  const [honeypot, setHoneypot] = useState("");
  // 1.7.0: stepped public forms. Declared unconditionally (admin mode / non-stepped
  // public forms just never advance past step 0) so hook order stays stable.
  const [stepIndex, setStepIndex] = useState(0);
  const firstErrorRef = useRef<HTMLDivElement | null>(null);
  const successRef = useRef<HTMLHeadingElement | null>(null);
  const stepRef = useRef<HTMLParagraphElement | null>(null);
  const [movedStep, setMovedStep] = useState(0); // 使用者換過幾次步驟;0 = 還沒動,不搶焦點
  const readyRef = useRef(false);

  useEffect(() => {
    const t = setTimeout(() => {
      readyRef.current = true;
    }, MOUNT_GRACE_MS);
    return () => clearTimeout(t);
  }, []);

  // Recompute dirty by comparing against the captured initial snapshot.
  // (RichtextEditor's 300ms on-change debounce can normalize on mount without
  // user input — the grace period before readiness absorbs that.)
  function recomputeDirty(
    nextValues: FieldValues,
    nextStatus: "draft" | "published",
    nextPublishAt: number | null,
    nextExtra: FieldValues = extra,
  ): boolean {
    if (!readyRef.current) return false;
    if (!sameState(nextValues, initialValuesRef.current)) return true;
    if (nextStatus !== initialEntryStatusRef.current) return true;
    if (nextPublishAt !== initialPublishAtRef.current) return true;
    if (!sameState(nextExtra, initialExtraRef.current)) return true;
    return false;
  }

  // Show-bar: dirty / pending / saved keep it visible; clean state retires it
  // 220ms after the last clean so it doesn't pop on entry. The immediate show
  // is a render-time "adjust state" (see UsersTable's prevInitial pattern) —
  // only the delayed hide needs the effect, and that setState happens async
  // inside the timeout callback, not synchronously.
  const barActive = dirty || pending || saved;
  if (barActive && !showBar) setShowBar(true);

  useEffect(() => {
    if (barActive) return;
    const t = window.setTimeout(() => setShowBar(false), 220);
    return () => window.clearTimeout(t);
  }, [barActive, isPublic]);

  const isEdit = !isPublic && Boolean(props.initialId);

  // Admin mode only: saving with a version check, the recovery copy on this
  // device, and the warning before leaving with unsaved changes. Public
  // anonymous forms have none of that (props: null switches the hook off).
  const snapshot = useMemo<FormSnapshot>(
    () => ({ values, status: entryStatus, publishAt, extra }),
    [values, entryStatus, publishAt, extra],
  );
  const editing = useEntryEditing({
    props: isPublic ? null : props,
    m,
    snapshot,
    dirty: !isPublic && dirty,
    baseline: () => ({
      values: initialValuesRef.current,
      status: initialEntryStatusRef.current,
      publishAt: initialPublishAtRef.current,
      extra: initialExtraRef.current,
    }),
    fields: fields.map((f) => ({ key: f.key, label: fieldLabel(f, props.locale), type: f.type })),
    toSnapshot: (entry) => ({
      values: toFieldValues(fields, entry.data),
      status: entry.status,
      publishAt: entry.publishAt,
      extra: readExtraValues(entry.data.extra),
    }),
    build: buildData,
    onRestore: (copy) => {
      setValues(copy.values);
      setEntryStatus(copy.status);
      setPublishAt(copy.publishAt);
      setExtra(copy.extra);
      setDirty(true);
      setRestoredKey((k) => k + 1);
    },
    onPending: setPending,
    onSaved: markSavedAndNavigate,
    onFailed: onSaveFailed,
  });

  function confirmDiscard(): boolean {
    if (isPublic || !dirty) return true;
    return window.confirm(m["extForm.admin.discardConfirm"]);
  }

  function setField(key: string, value: unknown) {
    if (readOnly) return;
    setValues((prev) => {
      const next = { ...prev, [key]: value };
      if (!isPublic) setDirty(recomputeDirty(next, entryStatus, publishAt));
      return next;
    });
  }

  function setExtraField(key: string, value: unknown) {
    if (readOnly) return;
    setExtra((prev) => {
      const next = { ...prev, [key]: value };
      setDirty(recomputeDirty(values, entryStatus, publishAt, next));
      return next;
    });
  }

  function setEntryStatusDirty(next: "draft" | "published") {
    setEntryStatus(next);
    if (!isPublic) setDirty(recomputeDirty(values, next, publishAt));
  }

  function setPublishAtDirty(next: number | null) {
    setPublishAt(next);
    if (!isPublic) setDirty(recomputeDirty(values, entryStatus, next));
  }

  function resetToInitial() {
    setValues({ ...initialValuesRef.current });
    setEntryStatus(initialEntryStatusRef.current);
    setPublishAt(initialPublishAtRef.current);
    setExtra({ ...initialExtraRef.current });
    setDirty(false);
    setSaved(false);
    setError(null);
    setFieldErrors({});
  }

  // On save: mark current values as the new baseline so the bar retires, then
  // surface a short "Saved" affordance before navigating back. New entry ===
  // backHref so the workspace's collection list stays consistent.
  function markSavedAndNavigate() {
    initialValuesRef.current = { ...values };
    initialEntryStatusRef.current = entryStatus;
    // 存檔後的 baseline 用「實際送出」的值:Published 一律清排程(見 buildData)。
    initialPublishAtRef.current = entryStatus === "published" ? null : publishAt;
    initialExtraRef.current = { ...extra };
    setDirty(false);
    setSaved(true);
    window.setTimeout(() => setSaved(false), 1200);
    if (props.mode !== "public") {
      router.push(props.backHref);
      router.refresh();
    }
  }

  function onSaveFailed(kind: SaveFailure, body: { fields?: Record<string, string> } | null) {
    // 衝突的說明在對話框裡;關掉之後這一句留著,提醒還沒存進去。
    if (kind === "conflict") return setError(m["editConflict.notSaved"]);
    if (kind === "expired") return setExpired(true);
    if (kind === "validation") {
      setFieldErrors(readable(body?.fields));
      return setError(m["extForm.error.fixHighlighted"]);
    }
    setError(m[kind === "network" ? "extForm.error.network" : "extForm.error.saveFailed"]);
  }

  // Pre-submit guard for the two numeric types: a non-empty-but-unparseable
  // value should surface a friendly message rather than silently drop.
  function hasUnreadableNumber(): boolean {
    for (const f of fields) {
      const raw = values[f.key];
      if (
        (f.type === "number" || f.type === "date") &&
        raw !== undefined &&
        raw !== null &&
        raw !== "" &&
        !Number.isFinite(Number(raw))
      ) {
        setError(
          format(
            f.type === "number"
              ? m["extForm.error.mustBeNumber"]
              : m["extForm.error.mustBeDate"],
            { field: fieldLabel(f, props.locale) },
          ),
        );
        return true;
      }
    }
    return false;
  }

  /** `stored`: what the save replaces (editor values), so emptied fields can be cleared. */
  function buildData(stored?: FormSnapshot): Record<string, unknown> {
    // Per-type shaping (incl. Tier 2 group/repeater/blocks) lives in
    // fields/field-values.ts. A new entry leaves empty fields out (sparse doc).
    const out: Record<string, unknown> = isEdit
      ? buildUpdateValues(fields, values, stored?.values ?? initialValuesRef.current)
      : {};
    if (!isEdit) {
      for (const f of fields) {
        const built = buildFieldValue(f, values[f.key]);
        if (built !== undefined) out[f.key] = built;
      }
    }
    if (!isPublic) {
      out.status = entryStatus;
      // row 層排程欄位(content-provider.ts extractPublishAt):admin 表單永遠帶
      // 明確值(number | null)以如實反映 UI 狀態;Published 沒有排程可言 → 清 null。
      out.publishAt = entryStatus === "published" ? null : publishAt;
      // 額外欄位整包送(更新是淺合併,送整包才刪得掉清空的值);沒有定義就不送,
      // 舊值原封留在 data 裡。server 會用同一支 coerce 再整理一次。
      if (extraDefs.length > 0) out.extra = coerceExtraValues(extraDefs, extra);
    }
    if (isPublic && honeypot.length > 0) out._hp = honeypot;
    return out;
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (readOnly) return;
    // Stepped public forms: a native Enter-to-submit (or any submit before the
    // final step) re-runs the same required-fields gate as the Next button
    // instead of posting a partial payload (mirrors InstallPromptsDialog, where
    // only the final step's submit actually calls onSubmit).
    if (isPublic && isMultiStep && !isLastStep) {
      handleNextStep();
      return;
    }
    setError(null);
    setExpired(false);
    setFieldErrors({});
    if (hasUnreadableNumber()) return;
    if (!isPublic) return editing.submit();
    // 公開表單:沒填的一次全部標出來(server 一次只回報一個欄位)。
    const missing = missingFields(fields);
    if (Object.keys(missing).length > 0) {
      showFieldErrors(missing);
      return;
    }
    setPending(true);
    try {
      const res = await fetch(`/api/ext/${props.extId}/${props.typeName}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildData()),
      });
      if (res.ok) {
        setSubmitState("success");
        return;
      }
      const body = (await res.json().catch(() => null)) as {
        error?: string;
        message?: string;
        fields?: Record<string, string>;
      } | null;
      if (body?.error === "validation") {
        showFieldErrors(readable(body.fields));
      } else if (res.status === 403) {
        setError(m["extForm.error.crossOrigin"]);
      } else if (res.status === 429) {
        setError(m["extForm.error.tooManyRequests"]);
      } else {
        setError(m["extForm.error.submitFailed"]);
      }
    } catch {
      setError(m["extForm.error.network"]);
    } finally {
      setPending(false);
    }
  }

  // AS.3: after a validation error lands in state, scroll to + focus the
  // first invalid field's control (Tab/keyboard users still land inside the
  // control itself via the browser's native focus-follows-DOM order; this
  // ref just gets it into view).
  // 送出中欄位是停用的,focus() 不會有作用:等 pending 結束。
  useEffect(() => {
    if (pending || Object.keys(fieldErrors).length === 0) return;
    firstErrorRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    // 先找標成錯的那個控制項:數字欄位的第一個 button 是「減一」,不是欄位本身。
    const input =
      firstErrorRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
      firstErrorRef.current?.querySelector<HTMLElement>(
        "input, textarea, select, [contenteditable], button",
      );
    input?.focus({ preventScroll: true });
  }, [fieldErrors, pending]);

  // 送出成功整張表單換成感謝畫面、換步驟時按鈕也可能換掉:焦點不接手就會掉回 <body>,報讀軟體什麼都不唸。
  useEffect(() => {
    if (submitState === "success") successRef.current?.focus();
  }, [submitState]);
  useEffect(() => {
    if (movedStep > 0) stepRef.current?.focus();
  }, [movedStep]);

  const firstErrorKey = fields.find((f) => fieldErrors[f.key])?.key;

  /** server 回的代碼 → 一句話(field-errors.ts)。 */
  function readable(errors: Record<string, string> | undefined): Record<string, string> {
    return Object.fromEntries(Object.entries(errors ?? {}).map(([key, code]) => [key, fieldErrorText(code, m)]));
  }

  function missingFields(list: DeclarativeField[]): Record<string, string> {
    return Object.fromEntries(
      list
        .filter((f) => f.required && !isFieldFilled(f, values))
        .map((f) => [f.key, m["extForm.public.requiredField"]]),
    );
  }

  /** 標出這些欄位;有錯的欄位在前面(沒畫出來)的步驟就先跳回去,焦點才有地方去。 */
  function showFieldErrors(errors: Record<string, string>) {
    setFieldErrors(errors);
    setError(m["extForm.error.fixHighlighted"]);
    if (!isMultiStep) return;
    const step = fieldSteps.findIndex((group) => group.some((f) => errors[f.key]));
    if (step >= 0) goToStep(step);
  }

  // 1.7.0: stepped public forms (publicRoute `stepped`, see interpret.tsx). <4
  // fields or not stepped → chunkFields returns a single chunk, so isMultiStep
  // is false and every branch below behaves exactly as before this feature.
  const fieldSteps = isPublic && props.stepped ? chunkFields(fields) : [fields];
  const isMultiStep = fieldSteps.length > 1;
  const currentStepFields =
    fieldSteps[Math.min(stepIndex, fieldSteps.length - 1)] ?? fields;
  const isLastStep = stepIndex >= fieldSteps.length - 1;

  function goToStep(next: number) {
    setStepIndex(Math.max(0, Math.min(next, fieldSteps.length - 1)));
  }

  /** Advance a step only once its required fields are filled (UX pre-check —
   * server still re-validates on final submit). Blocks "next" otherwise. */
  function handleNextStep() {
    const missing = missingFields(currentStepFields);
    setFieldErrors(missing);
    if (Object.keys(missing).length > 0) return;
    goToStep(stepIndex + 1);
    setMovedStep((n) => n + 1);
  }

  if (isPublic && submitState === "success") {
    return (
      <main className="mx-auto flex max-w-2xl flex-col px-6 py-12">
        <div
          className={`rounded-[20px] admin:rounded-[calc(20px*var(--admin-radius-scale,1))] bg-white/55 admin:bg-surface/55 p-1.5 backdrop-blur-md ${PUBLIC_SHELL_SHADOW}`}
        >
          <div className={`rounded-[14px] admin:rounded-[calc(14px*var(--admin-radius-scale,1))] bg-white admin:bg-surface px-6 py-6 ${PUBLIC_CARD_SHADOW}`}>
            <h1
              ref={successRef}
              tabIndex={-1}
              aria-describedby={`${props.typeName}-sent`}
              className="text-[17px] font-semibold tracking-[-0.01em] text-black/90 admin:text-ink/90 outline-none"
            >
              {props.title}
            </h1>
            <p id={`${props.typeName}-sent`} className="mt-2 text-[14px] leading-relaxed text-black/70 admin:text-ink/70">
              {props.successMessage ?? m["extForm.public.successDefault"]}
            </p>
          </div>
        </div>
      </main>
    );
  }

  if (isPublic) {
    return (
      <main className="mx-auto flex max-w-2xl flex-col gap-6 px-6 py-12">
        <div
          className={`rounded-[20px] admin:rounded-[calc(20px*var(--admin-radius-scale,1))] bg-white/55 admin:bg-surface/55 p-1.5 backdrop-blur-md ${PUBLIC_SHELL_SHADOW}`}
        >
          <div className={`rounded-[14px] admin:rounded-[calc(14px*var(--admin-radius-scale,1))] bg-white admin:bg-surface ${PUBLIC_CARD_SHADOW}`}>
            <div className="px-6 pt-6 pb-5">
              <h1 className="text-[17px] font-semibold tracking-[-0.01em] text-black/90 admin:text-ink/90">
                {props.title}
              </h1>
              <p ref={stepRef} tabIndex={-1} className="mt-0.5 text-[13px] text-black/60 admin:text-ink/60 outline-none">
                {isMultiStep
                  ? format(m["extForm.public.stepOfTotal"], {
                      current: stepIndex + 1,
                      total: fieldSteps.length,
                    })
                  : // 訪客可見文案,不得出現內部行話(冷眼回報 2026-07-16)。
                    m["extForm.public.intro"]}
              </p>
            </div>

            <form
              onSubmit={onSubmit}
              className="flex flex-col gap-4 px-6 pb-6"
              noValidate
            >
              <input
                name="_hp"
                tabIndex={-1}
                autoComplete="off"
                aria-hidden="true"
                value={honeypot}
                onChange={(e) => setHoneypot(e.target.value)}
                className="absolute -left-[9999px] top-auto h-px w-px overflow-hidden opacity-0 pointer-events-none"
              />

              {isMultiStep && (
                <Stepper
                  value={String(stepIndex)}
                  steps={fieldSteps.map((_, i) => ({ value: String(i) }))}
                  onValueChange={(v) => {
                    const target = Number(v);
                    // 只允許往回或當前步驟(往前的步驟已 disabled,setValue 也會擋)。
                    if (Number.isFinite(target) && target <= stepIndex) {
                      goToStep(target);
                    }
                  }}
                >
                  <StepperList>
                    {fieldSteps.map((_, i) => (
                      <StepperItem
                        key={i}
                        value={String(i)}
                        completed={i < stepIndex}
                        disabled={i > stepIndex}
                      >
                        {format(m["extForm.public.step"], { n: i + 1 })}
                      </StepperItem>
                    ))}
                  </StepperList>
                </Stepper>
              )}

              {currentStepFields.map((f) => (
                <div
                  key={f.key}
                  ref={f.key === firstErrorKey ? firstErrorRef : undefined}
                  className="flex flex-col gap-1.5"
                >
                  {f.type !== "boolean" && (
                    <Label
                      htmlFor={`field-${f.key}`}
                      className="text-[13px] font-medium text-black/55 admin:text-ink/55"
                    >
                      {fieldLabel(f, props.locale)}
                      {f.required && <span className="text-destructive"> *</span>}
                    </Label>
                  )}
                  <FieldControl
                    field={f}
                    value={values[f.key]}
                    onChange={(v) => setField(f.key, v)}
                    disabled={pending}
                    error={fieldErrors[f.key]}
                    inputKind={inputKindOf(f)}
                    sourceValue={
                      props.slugField
                        ? (values[props.slugField] as string | undefined)
                        : undefined
                    }
                  />
                  {f.type === "boolean" && (
                    <Label
                      htmlFor={`field-${f.key}`}
                      className="text-[13px] font-medium text-black/55 admin:text-ink/55"
                    >
                      {fieldLabel(f, props.locale)}
                    </Label>
                  )}
                  {fieldErrors[f.key] && (
                    <p id={fieldErrorId(f.key)} className="rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] border border-red-600/15 bg-red-50 px-2.5 py-1.5 text-[13px] normal-case text-red-700">
                      {fieldErrors[f.key]}
                    </p>
                  )}
                </div>
              ))}

              {error && (
                <p role="alert" className="rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] border border-red-600/15 bg-red-50 px-3 py-2 text-[13px] text-red-700">
                  {error}
                </p>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                {isMultiStep && stepIndex > 0 && (
                  <button
                    type="button"
                    onClick={() => goToStep(stepIndex - 1)}
                    disabled={pending}
                    className="inline-flex h-10 items-center justify-center rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] px-4 text-[14px] font-medium text-black/55 admin:text-ink/55 transition-colors duration-150 ease-out hover:bg-black/[0.04] admin:hover:bg-ink/[0.04] hover:text-black/85 admin:hover:text-ink/85 disabled:opacity-50"
                  >
                    {m["extForm.public.back"]}
                  </button>
                )}
                {isMultiStep && !isLastStep ? (
                  <button
                    type="submit" // onSubmit 在最後一步之前只換步驟;Enter 也走這條
                    disabled={pending}
                    // 1.8.0:accent token tint(fallback 為現行黑色);radius 亦可被 token 覆寫。
                    style={{
                      background: "var(--ext-accent, #000)",
                      borderRadius: "var(--ext-radius, 8px)",
                    }}
                    className="inline-flex h-10 items-center justify-center gap-1.5 px-4 text-[14px] font-medium text-white shadow-[0_0_0_1px_rgba(0,0,0,0.08)] admin:shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.08))] transition-[background-color,transform] duration-150 ease-out active:scale-[0.96] disabled:opacity-50"
                  >
                    {m["extForm.public.next"]}
                  </button>
                ) : (
                  // 送出鈕改用 vendored StatusButton(1.7.0),映射既有 pending/error 狀態;
                  // success 會整個 unmount 到上面的成功畫面,所以這裡不需要對映 "success"。
                  <StatusButton
                    type="submit"
                    status={pending ? "loading" : error ? "error" : "idle"}
                    label={
                      pending
                        ? m["extForm.public.submitting"]
                        : (props.submitLabel ?? m["extForm.public.submit"])
                    }
                    // 1.8.0:accent token tint(fallback 為現行黑色實心)。
                    style={{ background: "var(--ext-accent, #000)" }}
                  />
                )}
              </div>
            </form>
          </div>
        </div>
      </main>
    );
  }

  return (
    <form
      onSubmit={onSubmit}
      onKeyDown={stopEnterSubmit}
      // 儲存列浮在畫面底部:表單下面留出它的高度,最後的「狀態」才捲得出來、按得到(編輯既有的一筆時,下面的版本紀錄已經留了)。
      className={`grid max-w-3xl grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 ${showBar && !isEdit ? "pb-28" : ""}`}
    >
      {editing.notice}
      {readOnly && (
        <p className="col-span-full rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] bg-black/[0.03] admin:bg-ink/[0.03] px-3 py-2 text-[13px] text-black/60 admin:text-ink/60">
          {m["extForm.admin.viewOnly"]}
        </p>
      )}
      <Fragment key={restoredKey}>{renderAdminFields({
        fields,
        layout: props.layout,
        values,
        setField,
        fieldErrors,
        firstErrorKey,
        firstErrorRef,
        // 只能檢視:欄位跟送出中一樣停用。
        pending: pending || readOnly,
        props,
        body: (
          <>
            <ExtraFieldsPanel
              defs={extraDefs}
              values={extra}
              onChange={setExtraField}
              disabled={pending || readOnly}
            />
            <div className="col-span-full flex flex-col gap-1.5">
              <span className="text-[13px] font-medium text-black/55 admin:text-ink/55">
                {m["extForm.admin.status"]}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <StatusToggle
                  value={entryStatus}
                  onChange={setEntryStatusDirty}
                  m={m}
                  disabled={readOnly}
                  scheduled={publishAt !== null}
                />
                {entryStatus === "draft" && (
                  <PublishScheduleControl
                    value={publishAt}
                    onChange={setPublishAtDirty}
                    disabled={pending || readOnly}
                  />
                )}
              </div>
              <PublishCheck
                extId={props.extId}
                typeName={props.typeName}
                fields={fields}
                locale={props.locale}
                m={m}
                active={dirty && !readOnly && (entryStatus === "published" || publishAt !== null)}
                snapshot={snapshot}
                build={buildData}
              />
            </div>
          </>
        ),
        saveBar: readOnly ? null : (
          // 收起時整條 inert:只是透明的話,它還是會吃掉畫面底部的點擊(同 SaveBar)。
          <div
            inert={!showBar}
            className={[
              "pointer-events-none fixed inset-x-0 bottom-0 z-30 flex justify-center px-4 pb-4 transition-[opacity,transform] duration-220 ease-out",
              showBar ? "translate-y-0 opacity-100" : "translate-y-6 opacity-0",
            ].join(" ")}
          >
            <div className="pointer-events-auto w-full max-w-3xl rounded-[20px] admin:rounded-[calc(20px*var(--admin-radius-scale,1))] bg-white/65 admin:bg-surface/65 p-1.5 shadow-[0_0_0_1px_rgba(0,0,0,0.05),0_16px_48px_-12px_rgba(30,20,50,0.18)] admin:shadow-[var(--admin-shadow-panel,0_0_0_1px_rgba(0,0,0,0.05),0_16px_48px_-12px_rgba(30,20,50,0.18))] backdrop-blur-md">
              <div className="flex items-center justify-between gap-4 rounded-[14px] admin:rounded-[calc(14px*var(--admin-radius-scale,1))] bg-white admin:bg-surface px-4 py-3 shadow-[0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04)] admin:shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04))]">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[12px] font-medium text-black/45 admin:text-ink/45">
                    {/* 同位置狀態切換 → TextMorph(同 ExtensionsManager StatusPill)。 */}
                    <TextMorph respectReducedMotion>
                      {pending
                        ? m["extForm.admin.saving"]
                        : saved
                          ? m["extForm.admin.saved"]
                          : error || expired
                            ? m["extForm.admin.notSaved"]
                          : dirty
                            ? entryStatus === "draft" && publishAt !== null
                              ? m["extForm.admin.readyToSchedule"]
                              : m["extForm.admin.readyToSave"]
                            : m["extForm.admin.upToDate"]}
                    </TextMorph>
                  </span>
                  <span
                    role={error || expired ? "alert" : undefined}
                    className={`text-[11px] ${error || expired ? "text-red-700" : "text-black/35 admin:text-ink/35"}`}
                  >
                    {(expired ? <SignInAgain m={m} /> : error) ??
                      (saved
                        ? m["extForm.admin.changesApplied"]
                        : dirty
                          ? m["extForm.admin.unsavedChanges"]
                          : m["extForm.admin.noChanges"])}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (!confirmDiscard()) return;
                      resetToInitial();
                      editing.discardDraft();
                      router.push(props.backHref);
                    }}
                    disabled={!dirty}
                    className="inline-flex h-9 items-center rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] px-3 text-[13px] font-medium text-black/55 admin:text-ink/55 transition-colors hover:bg-black/[0.03] admin:hover:bg-ink/[0.03] hover:text-black/85 admin:hover:text-ink/85 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {m["extForm.admin.discard"]}
                  </button>
                  <button
                    type="submit"
                    disabled={pending || !dirty}
                    // TextMorph 把字拆成一個一個的 span,報讀軟體會唸成「儲 存」。
                    aria-label={pending ? m["extForm.admin.saving"] : m["extForm.admin.save"]}
                    className="inline-flex h-10 items-center justify-center gap-1.5 rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] bg-black admin:bg-ink pr-3 pl-3.5 text-[14px] font-medium text-white transition-[background-color,transform] duration-150 ease-out hover:bg-black/85 admin:hover:bg-ink/85 active:scale-[0.96] focus-visible:shadow-[0_0_0_3px_rgba(0,0,0,0.15)] focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <TextMorph respectReducedMotion>
                      {pending ? m["extForm.admin.saving"] : m["extForm.admin.save"]}
                    </TextMorph>
                    {!pending && (
                      <span aria-hidden className="text-white/70">→</span>
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>
        ),
      })}</Fragment>
    </form>
  );
}

interface FieldControlProps {
  field: DeclarativeField;
  value: unknown;
  onChange: (value: unknown) => void;
  disabled?: boolean;
  /** Per-field validation message from the last submit's 400 response (see
   * onSubmit / ContentValidationError.fields); undefined when this field is
   * currently valid. Rendered by the field component itself (aria-invalid /
   * data-invalid) — FormView also renders the message below the control. */
  error?: string;
  inputKind?: InputKind;
  /** Live value of the content type's slugField source (only used by
   * SlugField); undefined when this field isn't "slug" or no slugField is
   * configured on the content type. */
  sourceValue?: string;
}

function FieldControl({
  field,
  value,
  onChange,
  disabled,
  error,
  inputKind,
  sourceValue,
}: FieldControlProps) {
  if (field.type === "slug") {
    return (
      <SlugField
        field={field}
        value={typeof value === "string" ? value : ""}
        onChange={onChange as (v: string) => void}
        error={error}
        disabled={disabled}
        sourceValue={sourceValue}
      />
    );
  }

  const Component = (getFieldComponent(field) ??
    FIELD_COMPONENTS[field.type]) as
    | React.ComponentType<ErasedFieldComponentProps>
    | undefined;

  if (!Component) {
    // Unknown/未支援型別:退回純文字輸入,避免整個表單當機。
    return (
      <input
        id={`field-${field.key}`}
        className="h-9 w-full rounded-3xl border border-input bg-input/50 px-3 text-sm"
        value={typeof value === "string" ? value : String(value ?? "")}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  return (
    <Component
      field={field}
      value={value}
      onChange={onChange}
      disabled={disabled}
      error={error}
      inputKind={inputKind}
    />
  );
}

// ---- Progressive layout (declarative auto2col / single / manual) ----

/** Adaptive 2-col 的寬欄判斷:auto2col 的基準行為,將 multi-line / richtext /
 * media / 結構欄 / 寬型 widget 拆兩欄,大多數短欄位則維持單欄。 */
function isFullWidthField(field: DeclarativeField): boolean {
  const t: string = field.type;
  if (t === "richtext" || t === "media" || t === "gallery" || t === "group") return true;
  if (t === "repeater" || t === "blocks") return true;
  if (t === "json") return true;
  if (t === "slug") return true;
  if (t === "text" && field.multiline === true) return true;
  return false;
}

interface RenderAdminFieldsArgs {
  fields: DeclarativeField[];
  layout?: DeclarativeContentType["layout"];
  values: FieldValues;
  setField: (key: string, value: unknown) => void;
  fieldErrors: Record<string, string>;
  firstErrorKey: string | undefined;
  firstErrorRef: React.Ref<HTMLDivElement>;
  pending: boolean;
  props: AdminFormViewProps;
  body: React.ReactNode;
  saveBar: React.ReactNode;
}

/**
 * Progressive layout resolver for admin mode.
 * - kind = "auto2col" (default) → baseline: tall fields span full row, short fields pair.
 * - kind = "single"    → every field stack to one column at full width.
 * - kind = "manual"    → author-declared groups; each group is full-width or paired;
 *                          fields not listed in `layout.groups` always render
 *                          full-width, appended after the explicit groups.
 */
function renderAdminFields(args: RenderAdminFieldsArgs) {
  const kind = args.layout?.kind ?? "auto2col";
  const wide = args.layout?.kind === "manual" ? args.layout.wide ?? [] : [];
  const { fields, values, setField, fieldErrors, pending } = args;
  const props = args.props;
  const fieldByKey = new Map(fields.map((f) => [f.key, f]));

  function renderField(f: DeclarativeField, colSpanClass: string) {
    return (
      <div
        key={f.key}
        ref={f.key === args.firstErrorKey ? args.firstErrorRef : undefined}
        className={`flex min-w-0 flex-col gap-1.5 ${colSpanClass}`}
      >
        {f.type !== "boolean" && (
          <Label htmlFor={`field-${f.key}`}>
            {fieldLabel(f, props.locale)}
            {f.required && <span className="text-destructive"> *</span>}
          </Label>
        )}
        <FieldControl
          field={f}
          value={values[f.key]}
          onChange={(v) => setField(f.key, v)}
          disabled={pending}
          error={fieldErrors[f.key]}
          sourceValue={
            props.slugField
              ? (values[props.slugField] as string | undefined)
              : undefined
          }
        />
        {f.type === "boolean" && (
          <span className="sr-only">{fieldLabel(f, props.locale)}</span>
        )}
        {fieldErrors[f.key] && (
          <p id={fieldErrorId(f.key)} className="rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] border border-red-600/15 bg-red-50 px-2.5 py-1.5 text-[13px] normal-case text-red-700">
            {fieldErrors[f.key]}
          </p>
        )}
      </div>
    );
  }

  if (kind === "single") {
    return (
      <>
        <div className="col-span-full grid grid-cols-1 gap-y-4">
          {fields.map((f) => renderField(f, "col-span-full"))}
        </div>
        {args.body}
        {args.saveBar}
      </>
    );
  }

  if (kind === "manual") {
    const groups = args.layout?.groups ?? [];
    const seen = new Set<string>();
    const isWide = (k: string) => wide.includes(k);
    return (
      <>
        <div className="col-span-full flex flex-col gap-4">
          {groups.map((g, gi) => {
            const fullWidth = g.fullWidth || g.fields.length === 1;
            if (fullWidth) {
              return (
                <div key={`g-${gi}`} className="grid grid-cols-1 gap-y-4">
                  {g.fields.map((fk) => {
                    const f = fieldByKey.get(fk);
                    if (!f) return null;
                    seen.add(fk);
                    return renderField(f, "col-span-full");
                  })}
                </div>
              );
            }
            return (
              <div
                key={`g-${gi}`}
                className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2"
              >
                {g.fields.map((fk) => {
                  const f = fieldByKey.get(fk);
                  if (!f) return null;
                  seen.add(fk);
                  const colSpanClass = isWide(fk)
                    ? "col-span-full sm:col-span-2"
                    : "col-span-full sm:col-span-1";
                  return renderField(f, colSpanClass);
                })}
              </div>
            );
          })}
          {fields
            .filter((f) => !seen.has(f.key))
            .map((f) => renderField(f, "col-span-full"))}
        </div>
        {args.body}
        {args.saveBar}
      </>
    );
  }

  return (
    <>
      {fields.map((f) => {
        const wide = isFullWidthField(f);
        return renderField(
          f,
          wide ? "col-span-full" : "col-span-full sm:col-span-1",
        );
      })}
      {args.body}
      {args.saveBar}
    </>
  );
}
