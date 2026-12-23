"use client";

import { useTypedEarly } from "@/hooks/use-typed-early";
import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useTimeZone } from "@/components/DateTimeProvider";
import { fieldLabel, fmtDate } from "@/ext/dx/views/field-utils";
import type { JSONContent } from "@tiptap/core";
import {
  registerExtensionLayout,
  type LayoutComponentProps,
} from "@/ext/dx/extension-layouts";
import { format, getMessages } from "@/lib/i18n/index";
import { readExtraValues } from "@/lib/extra-fields";
import { ExtraFieldsPanel } from "@/ext/dx/fields/ExtraFieldsPanel";
import { useExtT } from "@/ext/dx/ext-locale";
import { StatusToggle, type EntryStatus } from "@/ext/dx/views/StatusToggle";
import { PublishCheck } from "@/ext/dx/views/PublishCheck";
import { PublishScheduleControl } from "@/ext/dx/views/PublishScheduleControl";
import { stopEnterSubmit } from "@/ext/dx/views/enter-submit";
import { SignInAgain } from "@/ext/dx/views/SignInAgain";
import { fieldErrorText } from "@/ext/dx/views/field-errors";
import { useEntryEditing, type SaveFailure } from "@/ext/dx/views/use-entry-editing";
import { sameSnapshot, type FormSnapshot } from "@/ext/dx/edit-conflict";
import { buildBlogPayload } from "./payload";

// `extensions/blog/layout.tsx` — Notion-style editor, Paper & Ink visual
// language. Cover hero at top (with generate presets), then a concentric-card
// editor (login-page recipe) holding title, properties, excerpt, and a real
// Tiptap richtext body.
//
// i18n:每一句都走 core 字典(blogEditor.*,存檔列沿用 extForm.admin.*),照後台語言顯示。
// 版面收到的 locale prop 由 FormViewPage 在伺服器解析,同泛用 FormView 用 getMessages 查;
// 欄位名稱也在字典裡,不讀 manifest 的 label(版面本來就是寫死這幾個欄位)。

function EditorLoading() {
  // next/dynamic 的 loading 拿不到版面的 props;useExtT 退到後台的 I18nProvider。
  const t = useExtT();
  return (
    <div className="flex min-h-52 items-center justify-center rounded-[10px] bg-white text-[13px] text-black/45 shadow-[0_0_0_1px_rgba(0,0,0,0.08)]">
      {t("admin.loading")}
    </div>
  );
}

const RichtextEditor = dynamic(() => import("@/ext/dx/fields/RichtextEditor"), {
  ssr: false,
  loading: () => <EditorLoading />,
});

type Messages = ReturnType<typeof getMessages>;

const COVER_PRESETS = [
  "linear-gradient(135deg, oklch(0.92 0.05 250), oklch(0.88 0.08 290))",
  "linear-gradient(135deg, oklch(0.90 0.06 160), oklch(0.85 0.10 200))",
  "linear-gradient(135deg, oklch(0.91 0.05 30), oklch(0.86 0.08 60))",
  "linear-gradient(135deg, oklch(0.90 0.07 330), oklch(0.85 0.06 10))",
  "linear-gradient(135deg, oklch(0.92 0.04 200), oklch(0.88 0.06 240))",
  "linear-gradient(135deg, oklch(0.89 0.08 140), oklch(0.84 0.10 180))",
];

const HALO =
  "shadow-[0_0_0_1px_rgba(0,0,0,0.05),0_16px_48px_-12px_rgba(30,20,50,0.18)]";
const CARD =
  "shadow-[0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04)]";

type Strings = Record<string, string>;

const STRING_FIELDS = ["title", "slug", "excerpt", "cover", "author", "publishedAt"] as const;

function seedStrings(data: Record<string, unknown>, timeZone: string): Strings {
  const out: Strings = {};
  for (const key of STRING_FIELDS) out[key] = readStr(data, key, timeZone);
  return out;
}

/** 存著的一筆 → 這個版面的內容(字串欄位、內文、狀態、排程、額外欄位)。 */
function toSnapshot(
  entry: { data: Record<string, unknown>; status: EntryStatus; publishAt: number | null },
  timeZone: string,
): FormSnapshot {
  return {
    values: { ...seedStrings(entry.data, timeZone), body: entry.data.body ?? "" },
    status: entry.status,
    publishAt: entry.publishAt,
    extra: readExtraValues(entry.data.extra),
  };
}

function readStr(data: Record<string, unknown>, key: string, timeZone: string): string {
  const v = data[key];
  if (typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v) && key === "publishedAt") {
    // 站台時區的那一天(core 1.41.0),不是 UTC 的。
    return fmtDate(v, timeZone);
  }
  return "";
}

function autoGrow(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
}

export function BlogLayout(props: LayoutComponentProps) {
  const router = useRouter();
  const timeZone = useTimeZone();
  const [str, setStr] = useState<Strings>(() => seedStrings(props.initialData ?? {}, timeZone));
  const [body, setBody] = useState<unknown>(props.initialData?.body ?? "");
  /** 內文編輯器只在掛載時讀一次值;換掉整份內文(復原)要重新掛載。 */
  const [bodyKey, setBodyKey] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [saved, setSaved] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [ogPreviewOpen, setOgPreviewOpen] = useState(false);
  const [showBar, setShowBar] = useState(false);
  const [coverPreset] = useState(0);
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const excerptRef = useRef<HTMLTextAreaElement | null>(null);
  // 狀態與排程照 FormView 的做法:存檔帶著目前的狀態,發佈/取消發佈在版面裡切。
  const [baseline, setBaseline] = useState<FormSnapshot>(() =>
    toSnapshot(
      {
        data: props.initialData ?? {},
        status: props.initialStatus ?? "draft",
        publishAt: props.initialPublishAt ?? null,
      },
      timeZone,
    ),
  );
  const [status, setStatus] = useState<EntryStatus>(baseline.status);
  const [publishAt, setPublishAt] = useState<number | null>(baseline.publishAt);
  const [extra, setExtra] = useState<Record<string, unknown>>(baseline.extra);
  const extraFields = props.extraFields ?? [];
  const m = useMemo(() => getMessages(props.locale), [props.locale]);

  const snapshot = useMemo<FormSnapshot>(
    () => ({ values: { ...str, body }, status, publishAt, extra }),
    [str, body, status, publishAt, extra],
  );
  const dirty = useMemo(
    () => props.readOnly !== true && !sameSnapshot(snapshot, baseline),
    [props.readOnly, snapshot, baseline],
  );
  const isEdit = Boolean(props.initialId);
  const labelOf = (key: string) => {
    const field = props.fields.find((f) => f.key === key);
    return field ? fieldLabel(field, props.locale) : key;
  };
  // 空的欄位這個版面本來就送(空字串),不必對照被蓋掉的那一份。
  const build = () => buildBlogPayload({ strings: str, body, status, publishAt, extraFields, extra });
  const editing = useEntryEditing({
    props,
    m,
    snapshot,
    dirty,
    baseline: () => baseline,
    fields: [...STRING_FIELDS, "body"].map((key) => ({
      key,
      label: labelOf(key),
      type: props.fields.find((f) => f.key === key)?.type ?? "text",
    })),
    toSnapshot: (entry) => toSnapshot(entry, timeZone),
    build,
    onRestore: (copy) => {
      applySnapshot(copy);
    },
    onPending: setPending,
    onSaved: () => {
      setBaseline(snapshot);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1200);
      router.push(props.backHref);
      router.refresh();
    },
    onFailed: (kind: SaveFailure, response) => {
      if (kind === "expired") return setExpired(true);
      if (kind === "validation" && response?.fields) {
        if (response.fields.title) titleRef.current?.focus();
        return setError(
          Object.entries(response.fields)
            .map(([key, code]) => format(m["blogEditor.fieldError"], { field: labelOf(key), message: fieldErrorText(code, m) }))
            .join(" "),
        );
      }
      setError(
        m[
          kind === "conflict"
            ? "editConflict.notSaved"
            : kind === "network"
              ? "extForm.error.network"
              : "extForm.error.saveFailed"
        ],
      );
    },
  });

  function applySnapshot(next: FormSnapshot) {
    const { body: nextBody, ...strings } = next.values;
    setStr(strings as Strings);
    setBody(nextBody);
    setBodyKey((k) => k + 1);
    setStatus(next.status);
    setPublishAt(next.publishAt);
    setExtra(next.extra);
  }

  useEffect(() => autoGrow(titleRef.current), [titleRef]);
  useTypedEarly(titleRef, str.title, (value) => update("title", value));
  useTypedEarly(excerptRef, str.excerpt, (value) => update("excerpt", value));

  // 有沒存的才浮上來(同 FormView):編輯器剛掛上時會送一次沒有改變的內文,不能算數。
  const barActive = dirty || pending || saved;
  if (barActive && !showBar) setShowBar(true);
  useEffect(() => {
    if (barActive) return;
    const t = window.setTimeout(() => setShowBar(false), 220);
    return () => window.clearTimeout(t);
  }, [barActive]);

  function update(key: (typeof STRING_FIELDS)[number], value: string) {
    setStr((p) => ({ ...p, [key]: value }));
    if (error) setError(null);
    if (expired) setExpired(false);
  }

  function updateStatus(next: EntryStatus) {
    setStatus(next);
  }

  function updatePublishAt(next: number | null) {
    setPublishAt(next);
  }

  function updateExtra(key: string, value: unknown) {
    setExtra((p) => ({ ...p, [key]: value }));
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setExpired(false);
    setSaved(false);
    await editing.submit();
  }

  const coverKey = str.cover.trim();
  const hasCover = coverKey.length > 0;

  return (
    <form
      onSubmit={onSubmit}
      onKeyDown={stopEnterSubmit}
      className={`relative flex flex-col gap-5 ${showBar ? "pb-28" : "pb-6"}`}
    >
      {editing.notice}
      {/* ── Cover hero (padded, not full-bleed) ── */}
      <div className="relative -mx-4 -mt-4 lg:-mx-6 lg:-mt-6">
        <div className="relative h-[240px] w-full px-4 pt-4 pb-12 sm:h-[320px] lg:px-6 lg:pt-6">
          <div className="relative size-full overflow-hidden rounded-[14px] shadow-[0_0_0_1px_rgba(0,0,0,0.06),0_4px_12px_-4px_rgba(0,0,0,0.08)]">
            {hasCover ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={`/api/files/${coverKey}`}
                alt=""
                className="size-full object-cover"
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).style.opacity = "0.2";
                }}
              />
            ) : (
              <div
                className="size-full transition-[background-image] duration-300"
                style={{ backgroundImage: COVER_PRESETS[coverPreset] }}
              />
            )}
          </div>
        </div>
        {/* cover controls — Paper & Ink pill buttons */}
        <div className="absolute inset-x-0 bottom-6 flex justify-center gap-2">
          <CoverButton onClick={() => setPickerOpen(true)}>
            {hasCover ? m["blogEditor.changeCover"] : m["blogEditor.addCover"]}
          </CoverButton>
          {!hasCover && (
            <CoverButton
              onClick={() => {
                if (isEdit && str.slug) {
                  setOgPreviewOpen(true);
                } else {
                  alert(m["blogEditor.shareImageNeedsSlug"]);
                }
              }}
            >
              {m["blogEditor.previewShareImage"]}
            </CoverButton>
          )}
        </div>
      </div>

      {/* ── Editor card — concentric halo (login recipe) ── */}
      <div className={`mt-2 rounded-[20px] bg-white/55 p-1.5 backdrop-blur-md ${HALO}`}>
        <div className={`rounded-[14px] bg-white px-6 pt-6 pb-5 ${CARD}`}>
          {/* title */}
          <textarea
            ref={titleRef}
            value={str.title}
            onChange={(e) => {
              update("title", e.target.value);
              autoGrow(e.target);
            }}
            placeholder={m["blogEditor.titlePlaceholder"]}
            rows={1}
            className="w-full resize-none bg-transparent text-[28px] font-bold leading-tight tracking-[-0.01em] text-black/90 outline-none placeholder:text-black/25 sm:text-[32px]"
          />

          {/* properties */}
          <div className="mt-5 flex flex-wrap items-center gap-x-6 gap-y-2.5 border-t border-black/[0.06] pt-4">
            <PropRow label={m["blogEditor.author"]}>
              <PropInput
                value={str.author}
                onChange={(v) => update("author", v)}
                placeholder={m["blogEditor.authorPlaceholder"]}
              />
            </PropRow>
            <PropRow label={m["blogEditor.publishDate"]}>
              <input
                type="date"
                value={str.publishedAt}
                onChange={(e) => update("publishedAt", e.target.value)}
                className="bg-transparent text-[13px] text-black/85 outline-none focus:bg-black/[0.03] focus:rounded-[4px] focus:px-1 focus:py-0.5"
              />
            </PropRow>
            <PropRow label={m["blogEditor.slug"]}>
              <PropInput
                value={str.slug}
                onChange={(v) => update("slug", v)}
                placeholder="my-post"
                mono
              />
            </PropRow>
          </div>

          {/* excerpt */}
          <div className="mt-5">
            <Label>{m["blogEditor.excerpt"]}</Label>
            <textarea
              ref={excerptRef}
              value={str.excerpt}
              onChange={(e) => update("excerpt", e.target.value)}
              placeholder={m["blogEditor.excerptPlaceholder"]}
              rows={2}
              className="mt-1.5 min-h-[56px] w-full resize-none rounded-[8px] border border-black/10 bg-white px-3 py-2 text-[14px] leading-relaxed text-black/65 outline-none transition-[border-color,box-shadow] duration-150 focus:border-black/30 focus:shadow-[0_0_0_3px_rgba(0,0,0,0.05)] placeholder:text-black/25"
            />
          </div>

          {/* body — real Tiptap richtext */}
          <div className="mt-5">
            <Label>{m["blogEditor.body"]}</Label>
            <div className="mt-1.5">
              <RichtextEditor
                key={bodyKey}
                value={body}
                onChange={(doc: JSONContent) => {
                  setBody(doc);
                }}
                disabled={false}
                invalid={false}
                fieldKey="body"
              />
            </div>
          </div>

          {extraFields.length > 0 && (
            <div className="mt-5">
              <ExtraFieldsPanel
                defs={extraFields}
                values={extra}
                onChange={updateExtra}
                disabled={pending || props.readOnly}
              />
            </div>
          )}

          {/* status — 同 FormView:草稿才有排程 */}
          <div className="mt-5 flex flex-col gap-1.5 border-t border-black/[0.06] pt-4">
            <Label>{m["extForm.admin.status"]}</Label>
            <div className="flex flex-wrap items-center gap-2">
              <StatusToggle
                value={status}
                onChange={updateStatus}
                m={m}
                disabled={props.readOnly}
                scheduled={publishAt !== null}
              />
              {status === "draft" && (
                <PublishScheduleControl
                  value={publishAt}
                  onChange={updatePublishAt}
                  disabled={pending || props.readOnly}
                />
              )}
            </div>
            <PublishCheck
              extId={props.extId}
              typeName={props.typeName}
              fields={props.fields}
              locale={props.locale}
              m={m}
              active={dirty && (status === "published" || publishAt !== null)}
              snapshot={snapshot}
              build={build}
            />
          </div>
        </div>
      </div>

      {/* ── Save bar ── */}
      {/* 收起時 inert:只是透明的話還是會吃掉畫面底部的點擊(同 SaveBar)。 */}
      <div
        inert={!showBar}
        className={[
          "pointer-events-none fixed inset-x-0 bottom-0 z-30 flex justify-center px-4 pb-4 transition-[opacity,transform] duration-220 ease-out",
          showBar ? "translate-y-0 opacity-100" : "translate-y-6 opacity-0",
        ].join(" ")}
      >
        <div className={`pointer-events-auto w-full max-w-3xl rounded-[20px] bg-white/65 p-1.5 backdrop-blur-md ${HALO}`}>
          <div className={`flex items-center justify-between gap-4 rounded-[14px] bg-white px-4 py-3 ${CARD}`}>
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-[12px] font-medium text-black/45">
                {pending
                  ? m["extForm.admin.saving"]
                  : saved
                    ? m["extForm.admin.saved"]
                    : error || expired
                      ? m["extForm.admin.notSaved"]
                    : dirty
                      ? m["extForm.admin.readyToSave"]
                      : m["extForm.admin.upToDate"]}
              </span>
              <span
                role={error || expired ? "alert" : undefined}
                className={`text-[11px] ${error || expired ? "text-red-700" : "text-black/35"}`}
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
                  if (!window.confirm(m["extForm.admin.discardConfirm"])) return;
                  applySnapshot(baseline);
                  editing.discardDraft();
                  router.push(props.backHref);
                }}
                disabled={!dirty}
                className="inline-flex h-9 items-center rounded-[8px] px-3 text-[13px] font-medium text-black/55 transition-colors hover:bg-black/[0.03] hover:text-black/85 disabled:cursor-not-allowed disabled:opacity-45"
              >
                {m["extForm.admin.discard"]}
              </button>
              <button
                type="submit"
                disabled={pending || !dirty}
                className="inline-flex h-10 items-center justify-center gap-1.5 rounded-[8px] bg-black pr-3 pl-3.5 text-[14px] font-medium text-white transition-[background-color,transform] duration-150 ease-out hover:bg-black/85 active:scale-[0.96] focus-visible:shadow-[0_0_0_3px_rgba(0,0,0,0.15)] focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45"
              >
                {/* 以前新文章寫「Publish」,送出的卻是草稿;發不發佈看上面的狀態。 */}
                <span>{pending ? m["extForm.admin.saving"] : m["extForm.admin.save"]}</span>
                {!pending && <span aria-hidden className="text-white/70">→</span>}
              </button>
            </div>
          </div>
        </div>
      </div>

      {pickerOpen && (
        <MediaCoverPicker
          m={m}
          current={coverKey}
          onPick={(key) => {
            update("cover", key);
            setPickerOpen(false);
          }}
          onClear={() => {
            update("cover", "");
            setPickerOpen(false);
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {ogPreviewOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-sm"
          onClick={() => setOgPreviewOpen(false)}
        >
          <div
            className={`flex w-full max-w-4xl flex-col gap-4 overflow-hidden rounded-[20px] bg-white p-5 ${HALO}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-black/90">
                {m["blogEditor.shareImage"]}
              </h3>
              <button
                type="button"
                onClick={() => setOgPreviewOpen(false)}
                className="text-[12px] text-black/45 hover:text-black/85"
              >
                {m["blogEditor.close"]}
              </button>
            </div>
            <div className="relative aspect-[1200/630] w-full overflow-hidden rounded-[10px] shadow-[inset_0_0_0_1px_rgba(0,0,0,0.06)] bg-black/5">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`/api/og/${props.extId}/${props.typeName}/${encodeURIComponent(str.slug)}`}
                alt={m["blogEditor.shareImage"]}
                className="size-full object-contain"
              />
            </div>
            <p className="text-[12px] text-black/45 text-center">
              {m["blogEditor.shareImageHint"]}
            </p>
          </div>
        </div>
      )}
    </form>
  );
}

function CoverButton({ children, onClick }: { children: React.ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-8 items-center gap-1.5 rounded-full bg-white/85 px-3 text-[12px] font-medium text-black/70 shadow-[0_0_0_1px_rgba(0,0,0,0.06),0_2px_6px_-2px_rgba(0,0,0,0.15)] backdrop-blur-sm transition-colors hover:bg-white"
    >
      {children}
    </button>
  );
}

function PropRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex items-center gap-2 text-[12px] text-black/40">
      <span className="font-medium">{label}</span>
      {children}
    </label>
  );
}

function PropInput({
  value,
  onChange,
  placeholder,
  mono,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  mono?: boolean;
}) {
  return (
    <input
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      className={`bg-transparent text-[13px] text-black/85 outline-none placeholder:text-black/25 focus:bg-black/[0.03] focus:rounded-[4px] focus:px-1.5 focus:py-0.5 ${mono ? "font-mono" : ""}`}
    />
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-[13px] font-medium text-black/55">{children}</span>
  );
}

function MediaCoverPicker({
  m,
  current,
  onPick,
  onClear,
  onClose,
}: {
  m: Messages;
  current: string;
  onPick: (key: string) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const [files, setFiles] = useState<{ key: string; contentType: string }[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    fetch("/api/media/list")
      .then((r) => r.json())
      .then((data: unknown) => {
        if (!active) return;
        const payload = data as { files?: { key?: unknown }[] };
        const list = Array.isArray(payload?.files) ? payload.files : [];
        setFiles(
          list.filter((f) => typeof f.key === "string") as {
            key: string;
            contentType: string;
          }[],
        );
      })
      .catch(() => {})
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, []);

  const images = files.filter((f) => /\.(png|jpe?g|gif|webp|avif)$/i.test(f.key));

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className={`flex max-h-[70vh] w-full max-w-2xl flex-col gap-4 overflow-hidden rounded-[20px] bg-white p-5 ${HALO}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-black/90">
            {m["blogEditor.cover"]}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="text-[12px] text-black/45 hover:text-black/85"
          >
            {m["blogEditor.close"]}
          </button>
        </div>
        {loading ? (
          <p className="py-10 text-center text-[13px] text-black/45">{m["admin.loading"]}</p>
        ) : images.length === 0 ? (
          <p className="py-10 text-center text-[13px] text-black/45">
            {m["blogEditor.noImages"]}
          </p>
        ) : (
          <ul className="grid max-h-[50vh] grid-cols-3 gap-2 overflow-y-auto sm:grid-cols-4">
            {images.map((f) => (
              <li key={f.key}>
                <button
                  type="button"
                  onClick={() => onPick(f.key)}
                  className={`relative aspect-[16/9] w-full overflow-hidden rounded-[8px] transition-shadow hover:shadow-[0_0_0_2px_var(--admin-accent)] ${
                    current === f.key
                      ? "shadow-[0_0_0_2px_var(--admin-accent)]"
                      : "shadow-[0_0_0_1px_rgba(0,0,0,0.06)]"
                  }`}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={`/api/files/${f.key}`}
                    alt=""
                    loading="lazy"
                    className="size-full object-cover"
                  />
                </button>
              </li>
            ))}
          </ul>
        )}
        {current && (
          <button
            type="button"
            onClick={onClear}
            className="self-start text-[12px] text-black/45 underline-offset-2 hover:text-black/85 hover:underline"
          >
            {m["blogEditor.removeCover"]}
          </button>
        )}
      </div>
    </div>
  );
}

registerExtensionLayout("blog", BlogLayout);
