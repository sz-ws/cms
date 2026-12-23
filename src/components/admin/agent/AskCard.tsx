"use client";

import { useId, useState } from "react";
import { cn } from "@/lib/utils";
import { useImeGuard } from "@/lib/ime";
import { useT } from "@/lib/i18n/I18nProvider";
import type { AgentAsk, AgentAskField } from "@/ext/agent-loop";
import { CardButton, CardHeading, CardShell } from "./CardShell";
import type { AskAnswer, AskResolution } from "./transcript";

// docs/spec-admin-agent.md §4.6:反問卡。
//
// 確認卡問的是「這件事要不要做」,這張卡問的是「做之前少了什麼」。它存在的理由
// 很具體:模型缺一個它查不到的細節時,舊的兩條路都不好 —— 用猜的(下一步可能是
// 一個 write),或寫一段問句然後等 admin 打字。這裡給第三條:一組按得下去的選項,
// 或一份最小的表單,答案直接以 tool_result 回到 transcript 續跑。
//
// 外框跟核可卡是同一個(CardShell):對 admin 而言這兩張卡是同一種東西 —— **對話停下來了,在等我**。

interface AskCardProps {
  ask: AgentAsk;
  resolution: AskResolution;
  /** resolution:"answered" 時,admin 給了什麼(已解決的卡片據此顯示)。 */
  answer?: AskAnswer;
  /** 這張卡的回答已送出、正在續跑 /chat。 */
  running: boolean;
  onAnswer: (answer: AskAnswer) => void;
  onDismiss: () => void;
}

/** 輸入框:8px 圓角、shadow 造框(不是 border)、focus 時加一圈 accent 暈。 */
function inputClasses(invalid: boolean): string {
  return cn(
    "w-full rounded-[calc(8px*var(--admin-radius-scale,1))] bg-surface px-2.5 py-2 text-[13px] leading-relaxed text-ink/85",
    "outline-none placeholder:text-ink/25",
    "transition-shadow duration-150 ease-out",
    invalid
      ? "shadow-[0_0_0_1px_rgba(220,38,38,0.35)]"
      : "shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.08))] focus:shadow-[0_0_0_1px_rgba(20,18,22,0.12),0_0_0_3px_color-mix(in_srgb,var(--admin-accent)_8%,transparent)]",
  );
}

/** 選項按鈕。整列可按、文字靠左 —— 選項的長度不一,置中會讓清單讀起來是跳的。 */
function OptionButton({
  label,
  hint,
  disabled,
  onClick,
}: {
  label: string;
  hint?: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "flex w-full flex-col items-start gap-0.5 rounded-[calc(8px*var(--admin-radius-scale,1))] bg-surface px-3 py-2 text-left",
        "shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.07),0_1px_2px_-1px_rgba(20,18,22,0.06))]",
        "transition-[box-shadow,transform,opacity] duration-150 ease-out",
        "hover:shadow-[0_0_0_1px_rgba(20,18,22,0.14),0_1px_2px_-1px_rgba(20,18,22,0.08)]",
        "active:scale-[0.985] disabled:pointer-events-none disabled:opacity-45",
      )}
    >
      <span className="text-[13.5px] leading-snug text-ink/85">{label}</span>
      {hint && <span className="text-[11.5px] leading-snug text-ink/40">{hint}</span>}
    </button>
  );
}

/** 已解決的卡片下方那一段:你回了什麼。灰化,同 ProposalCard 的 ResolutionLine。 */
function AnswerLine({
  ask,
  resolution,
  answer,
}: {
  ask: AgentAsk;
  resolution: AskResolution;
  answer?: AskAnswer;
}) {
  const t = useT();
  if (resolution === "dismissed") {
    return <p className="text-[12px] text-ink/40">{t("agent.ask.dismissed")}</p>;
  }

  // choice 是 value(給模型的識別字),admin 看到的是 label —— 回顯時換回來,
  // 否則卡片會顯示一個他從來沒看過的字串。
  const chosen = ask.options?.find((o) => o.value === answer?.choice);
  const lines: { key: string; text: string }[] = [];
  if (answer?.choice !== undefined) {
    lines.push({ key: "choice", text: chosen?.label ?? answer.choice });
  }
  if (answer?.freeText) lines.push({ key: "freeText", text: answer.freeText });
  for (const field of ask.fields ?? []) {
    const value = answer?.values?.[field.key] ?? "";
    lines.push({ key: field.key, text: `${field.label}: ${value || "—"}` });
  }

  return (
    <div className="flex flex-col gap-1">
      <p className="text-[12px] text-ink/40">{t("agent.ask.answered")}</p>
      {lines.map((line) => (
        <p key={line.key} className="text-[12.5px] leading-relaxed text-ink/60">
          {line.text}
        </p>
      ))}
    </div>
  );
}

export function AskCard({
  ask,
  resolution,
  answer,
  running,
  onAnswer,
  onDismiss,
}: AskCardProps) {
  const t = useT();
  const ime = useImeGuard();
  const fieldIdPrefix = useId();
  const [freeText, setFreeText] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  // 送出被必填擋下來過。擋下來之前不標紅 —— 一開啟就滿是紅框的表單是在罵人。
  const [showMissing, setShowMissing] = useState(false);

  const pending = resolution === "pending";
  const busy = running || !pending;
  const fields = ask.fields ?? [];

  function valueOf(field: AgentAskField): string {
    return values[field.key] ?? "";
  }

  function missing(field: AgentAskField): boolean {
    return field.required === true && valueOf(field).trim().length === 0;
  }

  function submitFields(): void {
    if (fields.some(missing)) {
      setShowMissing(true);
      return;
    }
    // **每個 key 都帶上**(沒填的是空字串),不是只帶有值的那幾個:模型要能分辨
    // 「這一欄留白」與「這一欄根本沒問」,前者是答案的一部分。
    onAnswer({
      values: Object.fromEntries(
        fields.map((field) => [field.key, valueOf(field).trim()]),
      ),
    });
  }

  const freeTextReady = freeText.trim().length > 0;

  return (
    <CardShell pending={pending}>
      <CardHeading
        pending={pending}
        text={t(pending ? "agent.ask.heading" : resolution === "dismissed" ? "agent.ask.dismissed" : "agent.ask.answered")}
      />

      <p className="text-[14px] leading-relaxed text-ink/85">{ask.question}</p>

      {pending && (
        <>
          {ask.options && (
            <div className="flex flex-col gap-1.5">
              {ask.options.map((option) => (
                <OptionButton
                  key={option.value}
                  label={option.label}
                  {...(option.hint ? { hint: option.hint } : {})}
                  disabled={busy}
                  onClick={() => onAnswer({ choice: option.value })}
                />
              ))}
            </div>
          )}

          {ask.options && ask.allowFreeText && (
            <input
              type="text"
              value={freeText}
              disabled={busy}
              placeholder={t("agent.ask.otherPlaceholder")}
              aria-label={t("agent.ask.otherPlaceholder")}
              onChange={(e) => setFreeText(e.target.value)}
              onCompositionStart={ime.onCompositionStart}
              onCompositionEnd={ime.onCompositionEnd}
              onKeyDown={(e) => {
                // 組字中的 Enter 是在確定候選字(見 @/lib/ime)。
                if (ime.isComposingKey(e)) return;
                if (e.key === "Enter" && freeTextReady && !busy) {
                  e.preventDefault();
                  onAnswer({ freeText: freeText.trim() });
                }
              }}
              className={inputClasses(false)}
            />
          )}

          {fields.length > 0 && (
            <div className="flex flex-col gap-3">
              {fields.map((field) => {
                const id = `${fieldIdPrefix}-${field.key}`;
                const invalid = showMissing && missing(field);
                const common = {
                  id,
                  value: valueOf(field),
                  disabled: busy,
                  placeholder: field.placeholder ?? "",
                  "aria-invalid": invalid,
                  "aria-required": field.required === true,
                  onChange: (
                    e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
                  ) => setValues((prev) => ({ ...prev, [field.key]: e.target.value })),
                  className: inputClasses(invalid),
                };
                return (
                  <div key={field.key} className="flex flex-col gap-1.5">
                    <label
                      htmlFor={id}
                      className="flex items-baseline gap-1.5 text-[12px] font-medium text-ink/50"
                    >
                      {field.label}
                      {field.required && (
                        <span className="text-[11px] font-normal text-ink/30">
                          {t("agent.ask.required")}
                        </span>
                      )}
                    </label>
                    {field.type === "textarea" ? (
                      <textarea rows={3} {...common} className={cn(common.className, "resize-y")} />
                    ) : (
                      <input type="text" {...common} />
                    )}
                  </div>
                );
              })}
              {showMissing && fields.some(missing) && (
                <p className="text-[11.5px] text-red-700">
                  {t("agent.ask.missingRequired")}
                </p>
              )}
            </div>
          )}

          <p className="text-[11.5px] leading-relaxed text-ink/35">
            {t("agent.ask.note")}
          </p>

          {/* 表單動作靠右,主動作最右(admin-design-language.md「Controls」)。 */}
          <div className="flex items-center justify-end gap-2">
            <CardButton tone="secondary" onClick={onDismiss} disabled={busy}>
              {t("agent.ask.dismiss")}
            </CardButton>
            {fields.length > 0 && (
              <CardButton tone="primary" onClick={submitFields} disabled={busy}>
                {running ? t("agent.ask.sending") : t("agent.ask.submit")}
              </CardButton>
            )}
            {ask.options && ask.allowFreeText && (
              <CardButton tone="primary" onClick={() => onAnswer({ freeText: freeText.trim() })} disabled={busy || !freeTextReady}>
                {running ? t("agent.ask.sending") : t("agent.ask.submit")}
              </CardButton>
            )}
          </div>
        </>
      )}

      {!pending && <AnswerLine ask={ask} resolution={resolution} answer={answer} />}
    </CardShell>
  );
}
