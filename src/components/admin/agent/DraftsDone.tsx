"use client";

import { Check } from "lucide-react";
import { useT } from "@/lib/i18n/I18nProvider";
import type { AgentToolCallLog } from "@/ext/agent-loop";
import { OpenLink, UndoLink, UnsavedNote } from "./ProposalCard";

/** 草稿模式下已經自己存好的那幾筆:一筆一行,打得開。 */
export function DraftsDone({ calls, userId }: { calls: readonly AgentToolCallLog[]; userId: string }) {
  const t = useT();
  const drafts = calls.flatMap((call) => (call.changes ?? []).filter((change) => change.state === "done"));
  if (drafts.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1.5">
      {drafts.map((draft, index) => (
        <li key={index} className="flex flex-wrap items-start gap-x-2 gap-y-1 text-[12.5px] leading-relaxed text-ink/60">
          <Check className="mt-1 size-3.5 shrink-0 text-emerald-700" aria-label={t("agent.draftDone")} />
          <span className="min-w-0 break-words">
            {draft.summary}
            {draft.title && <span className="text-ink/85"> · {draft.title}</span>}
          </span>
          {draft.adminUrl && (
            <span className="mt-px shrink-0">
              <OpenLink href={draft.adminUrl} />
            </span>
          )}
          <UnsavedNote userId={userId} entry={draft.entry} text="agent.unsaved.saved" />
        </li>
      ))}
      {drafts.some((draft) => draft.undo) && (
        <li className="pl-6">
          <UndoLink />
        </li>
      )}
    </ul>
  );
}
