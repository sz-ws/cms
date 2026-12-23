"use client";

import { Fragment, useState } from "react";
import { motion, useReducedMotion } from "motion/react";
import { AlertTriangle, ArrowUpRight, Check, ChevronDown, Minus, Plus, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useImeGuard } from "@/lib/ime";
import { useT } from "@/lib/i18n/I18nProvider";
import { Checkbox } from "@/components/ui/checkbox";
import { RingDot } from "@/components/admin/dashboard/RingDot";
import type { AgentChangeItem, AgentChangeSet } from "@/ext/agent-loop";
import type { AgentPreview, AgentPreviewLine } from "@/ext/agent-preview";
import type { AgentChangeDecision, AgentChangeResult } from "@/ext/agent-runs";
import type { ChangesResolution } from "./transcript";
import { flattenArgs } from "./args";
import { changeExcerpt, type ExcerptPart } from "./excerpt";
import { ToolName } from "./ToolName";
import { useUnsaved } from "./unsaved";

// docs/spec-admin-agent.md §5:**核可卡是整個 UX 的核心 surface**。
//
// 助理這一輪準備好的變更全部在這一張卡上:一項一列,可以逐項取消勾選,按一次就決定整組。
// 因此這張卡的設計目標不是「好看」,是**讓人看得懂自己在批准什麼**:
//
//   · 模型自己的說法在卡片**上方**(由 AgentPanel 以一般助理訊息渲染),不在卡裡
//     —— 卡裡的每一個字都必須是 server 推導出來的事實,混進 LLM 生成的句子會讓
//     admin 分不清哪一句可信。
//   · summary 由 server 從 tool 推導(agent-tool-results 的 changeSummary),不是模型寫的;
//     風險標示也是 server 依目前的資料判定的。
//   · 每一項都看得到一小段「會改什麼」(excerpt.ts),不必打開;完整的預覽在旁邊的按鈕裡。
//     訪客看得到的、要仔細核對的,一開始就是打開的。
//   · 平常的字說的是做了什麼(「更新食譜 · 家常菜」);tool 的正名跟參數放在一起。
//   · 參數表逐列攤開真正會送出去的 args(args.ts),而不是一團 JSON。
//   · 決定之後,每一項各自說做了沒有。一項失敗不會藏在「已執行」後面。
//
// 只有一項時沒有勾選框:「要不要做」就是那兩顆按鈕。不要的時候可以順手寫一句理由,助理
// 會照著改;理由選填,直接按 Enter 就是不附理由。
//
// 視覺沿 docs/admin-design-language.md:20px shell → 14px 卡 → 8px 控制項的同心
// 圓角,shadow 而非 border 造層次,右對齊的表單動作列,主動作黑底白字。
//
// 動效紅線(再次確認):**沒有任何 pulsing / ping / 呼吸光暈**。等待中
// 的狀態是靜態的 RingDot 加一句文字,不是會跳動的點。進場只有一次 opacity + y 的
// 位移(compositor-friendly),且 prefers-reduced-motion 時直接關掉。

interface ProposalCardProps {
  /** 目前登入的人:看這幾筆有沒有還沒儲存的修改用。 */
  userId: string;
  set: AgentChangeSet;
  resolution: ChangesResolution;
  /** 每一項的下場;執行中時是目前為止的進度。 */
  results?: readonly AgentChangeResult[];
  /** 這張卡的 /execute 正在進行中。 */
  running: boolean;
  onDecide: (decision: AgentChangeDecision) => void;
}

/** 這麼多項以內,內容直接攤開;再多就只看摘錄,先看得到整組有哪些。 */
const OPEN_ITEMS_MAX = 3;
const REASON_MAX_CHARS = 500;

/** 動作列按鈕:黑底主動作 / 白底次動作,同 8px 圓角、同 h-9(admin 表單語彙)。 */
function actionClasses(tone: "primary" | "secondary"): string {
  return cn(
    "inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[calc(8px*var(--admin-radius-scale,1))] px-3.5 text-[13px] font-medium",
    "transition-[background-color,box-shadow,transform,opacity] duration-150 ease-out",
    "active:scale-[0.96] disabled:pointer-events-none disabled:opacity-45",
    tone === "primary"
      ? "bg-ink text-white hover:bg-ink/85"
      : "bg-surface text-ink/65 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.07),0_1px_2px_-1px_rgba(20,18,22,0.06))] hover:text-ink/90",
  );
}

const TOGGLE_CLASSES =
  "w-fit cursor-pointer list-none py-0.5 text-[11.5px] text-ink/40 transition-colors duration-150 hover:text-ink/70";

/** 一項的下場:做了(可以打開來看)、失敗(為什麼)、沒做(為什麼)。 */
function ResultLine({ result }: { result: AgentChangeResult }) {
  const t = useT();
  const { state } = result;
  if (state === "done") {
    return (
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-ink/55">
        <span className="inline-flex items-center gap-1.5">
          <Check className="size-3.5 text-emerald-700" />
          {t("agent.changes.state.done")}
        </span>
        {result.adminUrl && <OpenLink href={result.adminUrl} />}
      </p>
    );
  }
  if (state === "failed" || state === "stale") {
    return (
      <div className="flex flex-col gap-1">
        <p className="flex items-start gap-1.5 text-[12px] text-red-700">
          <X className="mt-0.5 size-3.5 shrink-0" />
          {state === "stale" ? t("agent.changes.state.stale") : t("agent.changes.state.failed")}
        </p>
        {state === "failed" && result.error && (
          <p className="max-h-24 overflow-auto rounded-[calc(8px*var(--admin-radius-scale,1))] bg-ink/[0.035] px-2.5 py-1.5 font-mono text-[10.5px] leading-relaxed break-words whitespace-pre-wrap text-ink/55">
            {result.error}
          </p>
        )}
      </div>
    );
  }
  return (
    <p className="text-[12px] text-ink/40">
      {state === "rejected" ? t("agent.changes.state.rejected") : t("agent.changes.state.waiting")}
    </p>
  );
}

/** 開新分頁:離開這一頁會中止正在跑的工作。 */
export function OpenLink({ href }: { href: string }) {
  return <NewTabLink href={href} label="agent.changes.open" />;
}

/** 復原在執行紀錄那一頁(只列變更),逐筆進行(那裡會先看內容後來有沒有人再改過)。 */
export function UndoLink() {
  return <NewTabLink href="/admin/agent/audit?view=write" label="agent.changes.undo" />;
}

function NewTabLink({ href, label }: { href: string; label: "agent.changes.open" | "agent.changes.undo" }) {
  const t = useT();
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener"
      className="inline-flex items-center gap-0.5 text-[12px] font-medium text-ink/70 underline decoration-ink/20 underline-offset-2 transition-colors duration-150 hover:text-ink"
    >
      {t(label)}
      <ArrowUpRight className="size-3" />
    </a>
  );
}

function RiskLabel({ risk }: { risk: AgentChangeItem["risk"] }) {
  const t = useT();
  return (
    <span
      className={cn(
        "w-fit shrink-0 rounded-[calc(5px*var(--admin-radius-scale,1))] px-1.5 py-px text-[10.5px]",
        risk === "draft" ? "bg-ink/[0.035] text-ink/45" : "bg-ink/[0.07] text-ink/70",
      )}
    >
      {t(`agent.changes.risk.${risk}`)}
    </span>
  );
}

function ReasonInput({
  value,
  onChange,
  onEnter,
  autoFocus = false,
}: {
  value: string;
  onChange: (value: string) => void;
  onEnter?: () => void;
  autoFocus?: boolean;
}) {
  const t = useT();
  const ime = useImeGuard();
  return (
    <input
      type="text"
      value={value}
      maxLength={REASON_MAX_CHARS}
      // 只在人剛按了「不要」之後出現,下一步就是打字或 Enter。
      autoFocus={autoFocus}
      aria-label={t("agent.changes.reason")}
      placeholder={t("agent.changes.reason")}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (ime.isComposingKey(e) || e.key !== "Enter") return;
        e.preventDefault();
        onEnter?.();
      }}
      onCompositionStart={ime.onCompositionStart}
      onCompositionEnd={ime.onCompositionEnd}
      className="h-9 w-full min-w-0 rounded-[calc(8px*var(--admin-radius-scale,1))] bg-ink/[0.03] px-2.5 text-[12.5px] text-ink/85 outline-none placeholder:text-ink/35 focus-visible:shadow-[0_0_0_1px_rgba(20,18,22,0.14)]"
    />
  );
}

/** 參數表:真正會送出去的 args,逐列攤開。 */
function ArgsTable({ args }: { args: unknown }) {
  const t = useT();
  const rows = flattenArgs(args);
  if (rows.length === 0) {
    return <p className="text-[12px] text-ink/35">{t("agent.proposal.noArgs")}</p>;
  }
  return (
    <dl className="flex flex-col divide-y divide-ink/[0.05] rounded-[calc(8px*var(--admin-radius-scale,1))] bg-ink/[0.02] px-2.5 py-1">
      {rows.map((row, index) => (
        <div
          key={`${row.key}-${index}`}
          className="flex items-baseline gap-3 py-1.5"
          style={{ paddingLeft: `${row.depth * 14}px` }}
        >
          <dt className="min-w-0 shrink-0 font-mono text-[11px] text-ink/45">{row.key}</dt>
          <dd className="min-w-0 flex-1 text-[12.5px] break-words text-ink/80">
            {row.value === null ? (
              <span className="text-[11px] text-ink/30">
                {row.hint === "truncated" ? "…" : `{${row.hint}}`}
              </span>
            ) : (
              row.value
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * 預覽的一行。讀起來要像那篇內容本身:沒變的是淡的原文,加入的有底色與加號,移除的有
 * 刪除線與減號。顏色只用在「這一行會變」這件事上 —— 綠是多出來、紅是不見。
 */
function ChangeLine({ line }: { line: AgentPreviewLine }) {
  const t = useT();
  if (line.change === "gap" || line.change === "more") {
    return (
      <li className={cn("px-2.5 py-1 text-[11.5px]", line.change === "gap" ? "text-ink/30" : "font-medium text-ink/60")}>
        {t(line.change === "gap" ? "agent.proposal.unchanged" : "agent.proposal.more", { count: line.count })}
      </li>
    );
  }
  const added = line.change === "added";
  const removed = line.change === "removed";
  return (
    <li
      className={cn(
        "flex items-start gap-2 rounded-[calc(8px*var(--admin-radius-scale,1))] px-2.5 py-1.5",
        added && "bg-emerald-500/[0.08]",
        removed && "bg-red-500/[0.06]",
      )}
    >
      <span className="mt-[3px] flex size-3.5 shrink-0 items-center justify-center">
        {added && <Plus className="size-3.5 text-emerald-700" aria-label={t("agent.proposal.added")} />}
        {removed && <Minus className="size-3.5 text-red-700" aria-label={t("agent.proposal.removed")} />}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        {line.image && (
          // eslint-disable-next-line @next/next/no-img-element -- 站內檔案(/api/files/<key>),路徑已過 agentPreviewSchema。
          <img
            src={`${line.image}?w=640`}
            alt={line.text}
            loading="lazy"
            decoding="async"
            className={cn(
              "max-h-44 w-fit max-w-full rounded-[calc(6px*var(--admin-radius-scale,1))] object-contain",
              "outline outline-1 -outline-offset-1 outline-black/10",
              removed && "opacity-50",
            )}
          />
        )}
        {(line.text.length > 0 || !line.image) && (
          <p
            className={cn(
              "text-[12.5px] leading-relaxed break-words",
              line.heading && "font-medium",
              line.image && "text-[11.5px]",
              added ? "text-ink/85" : removed ? "text-ink/45 line-through decoration-ink/25" : "text-ink/45",
            )}
          >
            {line.text.length > 0 ? line.text : t("agent.proposal.emptyBlock")}
          </p>
        )}
      </div>
    </li>
  );
}

const labelOf = (line: AgentPreviewLine | undefined): string | undefined => (line && "text" in line ? line.label : undefined);

function ChangesPreview({ preview }: { preview: AgentPreview }) {
  return (
    <ul className="flex flex-col gap-0.5">
      {preview.lines.map((line, index) => {
        const label = labelOf(line);
        const before = preview.lines.slice(0, index).findLast((other) => "text" in other);
        return (
          <Fragment key={index}>
            {label !== undefined && label !== labelOf(before) && (
              <li className="px-2.5 pt-2 pb-0.5 text-[11.5px] font-medium text-ink/55 first:pt-0">{label}</li>
            )}
            <ChangeLine line={line} />
          </Fragment>
        );
      })}
    </ul>
  );
}

/** 一項的內容:有預覽就畫預覽、參數收在後面;沒有就是參數表。tool 的正名跟著參數。 */
function ItemContent({ item }: { item: AgentChangeItem }) {
  const t = useT();
  if (!item.preview) {
    return (
      <div className="flex flex-col gap-1.5">
        <p className="flex flex-wrap items-baseline gap-x-2 text-[11.5px] font-medium text-ink/45">
          {t("agent.proposal.args")}
          <ToolName name={item.toolName} className="font-normal break-all" />
        </p>
        <ArgsTable args={item.args} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="text-[11.5px] font-medium text-ink/45">{t("agent.proposal.changes")}</p>
      <ChangesPreview preview={item.preview} />
      {/* 參數還是看得到,只是收在後面:有預覽時,它不再是判斷的依據。 */}
      <details>
        <summary className={TOGGLE_CLASSES}>{t("agent.proposal.showArgs")}</summary>
        <div className="mt-1.5 flex flex-col gap-1.5">
          <ToolName name={item.toolName} className="break-all" />
          <ArgsTable args={item.args} />
        </div>
      </details>
    </div>
  );
}

function ItemHeading({ item }: { item: AgentChangeItem }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <p className="min-w-0 text-[14px] leading-relaxed break-words text-ink/85">
        {item.summary}
        {item.title && <span className="text-ink/55"> · {item.title}</span>}
      </p>
      <RiskLabel risk={item.risk} />
    </div>
  );
}

function ExcerptLine({ part }: { part: ExcerptPart }) {
  return (
    <li className="flex min-w-0 items-start gap-2">
      {part.image && (
        // eslint-disable-next-line @next/next/no-img-element -- 站內檔案(/api/files/<key>),路徑已過 agentPreviewSchema。
        <img
          src={`${part.image}?w=160`}
          alt=""
          loading="lazy"
          decoding="async"
          className="size-9 shrink-0 rounded-[calc(6px*var(--admin-radius-scale,1))] object-cover outline outline-1 -outline-offset-1 outline-black/10"
        />
      )}
      <p className="line-clamp-2 min-w-0 text-[12.5px] leading-relaxed break-words text-ink/45">
        {part.label && <span className="mr-1.5 text-ink/40">{part.label}</span>}
        {part.lead}
        {part.before && <del className="text-ink/40 decoration-ink/30">{part.before}</del>}
        {part.before && part.after && " "}
        {part.after && <ins className="text-ink/80 no-underline">{part.after}</ins>}
        {part.tail}
      </p>
    </li>
  );
}

/** 不打開也看得到的那幾行(excerpt.ts)。 */
function ItemExcerpt({ item }: { item: AgentChangeItem }) {
  const t = useT();
  const { parts, more } = changeExcerpt(item);
  if (parts.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1 rounded-[calc(8px*var(--admin-radius-scale,1))] bg-ink/[0.02] px-2.5 py-2">
      {parts.map((part, index) => (
        <ExcerptLine key={index} part={part} />
      ))}
      {more > 0 && <li className="text-[11.5px] text-ink/40">{t("agent.changes.moreParts", { count: more })}</li>}
    </ul>
  );
}

const EXPAND_CLASSES = cn(
  "inline-flex h-8 w-fit items-center gap-1.5 rounded-[calc(8px*var(--admin-radius-scale,1))] bg-ink/[0.04] px-2.5 text-[12px] font-medium text-ink/65",
  "transition-[background-color,color] duration-150 hover:bg-ink/[0.07] hover:text-ink/90",
);

function ExpandButton({ open, onToggle, label }: { open: boolean; onToggle: () => void; label: string }) {
  return (
    <button type="button" aria-expanded={open} onClick={onToggle} className={EXPAND_CLASSES}>
      {label}
      <ChevronDown aria-hidden className={cn("size-3.5 transition-transform duration-150 ease-out", open && "rotate-180")} />
    </button>
  );
}

/** 這一筆在編輯器裡還有沒存的字:核可之後兩邊會衝突,先說。 */
export function UnsavedNote({
  userId,
  entry,
  text,
}: {
  userId: string;
  entry: AgentChangeItem["entry"];
  text: "agent.unsaved.pending" | "agent.unsaved.saved";
}) {
  const t = useT();
  if (!useUnsaved(userId, entry)) return null;
  return (
    <p className="flex items-start gap-1.5 rounded-[calc(8px*var(--admin-radius-scale,1))] bg-amber-50 px-2.5 py-2 text-[12px] leading-relaxed text-amber-900">
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
      {t(text)}
    </p>
  );
}

/** 決定之後,卡片標題的那一句。每一項的細節在各自的列上。 */
function headingKey(
  resolution: ChangesResolution,
  results: readonly AgentChangeResult[],
): "agent.proposal.done" | "agent.proposal.failed" | "agent.proposal.cancelled" | "agent.changes.partly" | "agent.changes.expired" {
  if (resolution === "expired") return "agent.changes.expired";
  const done = results.filter((result) => result.state === "done").length;
  if (done === results.length && done > 0) return "agent.proposal.done";
  if (done > 0) return "agent.changes.partly";
  return results.some((result) => result.state === "failed") ? "agent.proposal.failed" : "agent.proposal.cancelled";
}

export function ProposalCard({ userId, set, resolution, results = [], running, onDecide }: ProposalCardProps) {
  const t = useT();
  const reduced = useReducedMotion();
  /** 取消勾選的項目 → 理由(可以是空的)。 */
  const [skipped, setSkipped] = useState<ReadonlyMap<string, string>>(new Map());
  /** 按了「不要」之後:整組的理由。null = 還沒按。 */
  const [declining, setDeclining] = useState<string | null>(null);

  /** 人按過展開或收合的那幾項;沒按過的照預設。 */
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());

  const pending = resolution === "pending";
  const single = set.items.length === 1;
  const approved = set.items.filter((item) => !skipped.has(item.id));
  const resultOf = new Map(results.map((result) => [result.id, result]));

  const isOpen = (item: AgentChangeItem): boolean =>
    toggled.get(item.id) ?? (pending && (item.risk !== "draft" || set.items.length <= OPEN_ITEMS_MAX));
  const allOpen = set.items.every(isOpen);

  function setOpen(items: readonly AgentChangeItem[], open: boolean): void {
    setToggled(new Map([...toggled, ...items.map((item) => [item.id, open] as const)]));
  }

  function setSkip(id: string, reason: string | null): void {
    const next = new Map(skipped);
    if (reason === null) next.delete(id);
    else next.set(id, reason);
    setSkipped(next);
  }

  function decide(approve: readonly AgentChangeItem[], fallbackReason = ""): void {
    if (running) return;
    const ids = new Set(approve.map((item) => item.id));
    onDecide({
      approve: [...ids],
      reject: set.items
        .filter((item) => !ids.has(item.id))
        .map((item) => {
          const reason = (skipped.get(item.id) || fallbackReason).trim();
          return { id: item.id, ...(reason ? { reason } : {}) };
        }),
    });
  }

  return (
    <motion.div
      initial={reduced ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
      // 同心圓角:20px halo → 14px 卡 → 8px 控制項(admin-design-language.md)。
      // halo 只給這一個 surface —— 它是這一頁唯一需要「停下來」的東西。
      className={cn(
        "w-full max-w-[36rem] rounded-[calc(20px*var(--admin-radius-scale,1))] p-1.5 backdrop-blur-md",
        pending
          ? "bg-surface/55 shadow-[var(--admin-shadow-panel,0_0_0_1px_rgba(0,0,0,0.05),0_16px_48px_-12px_rgba(30,20,50,0.18))]"
          : "bg-transparent",
      )}
    >
      <div
        className={cn(
          "flex flex-col gap-3.5 rounded-[calc(14px*var(--admin-radius-scale,1))] bg-surface p-4",
          "shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.055),0_1px_2px_-1px_rgba(20,18,22,0.06))]",
          !pending && "opacity-90",
        )}
      >
        <div className="flex items-center gap-2">
          {/* 靜態 ring-dot。等待中不閃、不跳、不呼吸 —— 見檔頭的動效紅線。 */}
          <RingDot accent={pending} />
          <span className="text-[11.5px] text-ink/40">
            {!pending
              ? t(headingKey(resolution, results))
              : single
                ? t("agent.proposal.heading")
                : t("agent.changes.heading", { count: set.items.length })}
          </span>
          {!single && (
            <span className="ml-auto shrink-0">
              <ExpandButton
                open={allOpen}
                onToggle={() => setOpen(set.items, !allOpen)}
                label={t(allOpen ? "agent.changes.collapseAll" : "agent.changes.expandAll")}
              />
            </span>
          )}
        </div>

        <ul className="flex flex-col divide-y divide-ink/[0.06]">
          {set.items.map((item) => {
            const reason = skipped.get(item.id);
            const result = resultOf.get(item.id);
            const choosable = pending && !single;
            const open = isOpen(item);
            return (
              <li key={item.id} className="flex items-start gap-3 py-3.5 first:pt-0 last:pb-0">
                {choosable && (
                  <Checkbox
                    checked={reason === undefined}
                    disabled={running}
                    aria-label={item.title ? `${item.summary} · ${item.title}` : item.summary}
                    onCheckedChange={(checked) => setSkip(item.id, checked ? null : "")}
                    className="mt-0.5"
                  />
                )}
                <div className="flex min-w-0 flex-1 flex-col gap-2.5">
                  <div className={cn(reason !== undefined && "opacity-45")}>
                    <ItemHeading item={item} />
                  </div>
                  {choosable && reason !== undefined && !running && (
                    <ReasonInput value={reason} onChange={(value) => setSkip(item.id, value)} />
                  )}
                  {pending && !running && <UnsavedNote userId={userId} entry={item.entry} text="agent.unsaved.pending" />}
                  {/* 打開之後就是完整的內容,摘錄不必再重複一次。 */}
                  {open ? <ItemContent item={item} /> : <ItemExcerpt item={item} />}
                  {!(single && pending) && (
                    <ExpandButton
                      open={open}
                      onToggle={() => setOpen([item], !open)}
                      label={t(open ? "agent.changes.collapse" : "agent.changes.expand")}
                    />
                  )}
                  {result && (!pending || running) && <ResultLine result={result} />}
                </div>
              </li>
            );
          })}
        </ul>

        {!pending && results.some((result) => result.undo) && <UndoLink />}

        {pending && (
          <>
            <p className="text-[11.5px] leading-relaxed text-ink/35">
              {t(single ? "agent.proposal.note" : "agent.changes.note")}
            </p>
            {declining !== null && !running && (
              <ReasonInput
                autoFocus
                value={declining}
                onChange={setDeclining}
                onEnter={() => decide([], declining)}
              />
            )}
            {/* 表單動作靠右,主動作最右(admin-design-language.md「Controls」)。 */}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {declining !== null && !running ? (
                <>
                  <button type="button" onClick={() => setDeclining(null)} className={actionClasses("secondary")}>
                    {t("agent.changes.back")}
                  </button>
                  <button type="button" onClick={() => decide([], declining)} className={actionClasses("primary")}>
                    {t(single ? "agent.changes.decline" : "agent.changes.declineAll")}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setDeclining("")}
                    disabled={running}
                    className={actionClasses("secondary")}
                  >
                    {t(single ? "agent.changes.decline" : "agent.changes.declineAll")}
                  </button>
                  <button
                    type="button"
                    onClick={() => decide(approved)}
                    disabled={running || approved.length === 0}
                    className={actionClasses("primary")}
                  >
                    {running
                      ? t("agent.proposal.running")
                      : single
                        ? t("agent.proposal.confirm")
                        : t("agent.changes.approve", { count: approved.length })}
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </motion.div>
  );
}
