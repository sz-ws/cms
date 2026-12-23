"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { RotateCcw } from "lucide-react";
import { useT } from "@/lib/i18n/I18nProvider";
import type { MessageKey } from "@/lib/i18n";
import type { AgentAuditUndo } from "@/ext/agent-audit";

// 復原一次 AI 的變更。呼叫的是內容自己的還原端點(src/ext/dx/crud.ts),所以權限、副作用、
// 「還原本身也留一版」都跟編輯頁的還原一樣;只多帶 onlyIfLatest,之後有人改過就由伺服器拒絕。
// 兩段式:第一次點是確認(同版本紀錄面板)。
//
// 列表是 server 查的,`changedSince` 可能已經過時 —— 所以拒絕(409)也要有自己的說明。

type State = "idle" | "confirm" | "busy" | "done" | "changed" | "gone" | "failed";

const MESSAGES: Partial<Record<State, MessageKey>> = {
  done: "agent.audit.undone",
  changed: "agent.audit.undoChanged",
  gone: "agent.audit.undoGone",
  failed: "agent.audit.undoFailed",
};

export function AuditUndo({ undo }: { undo: AgentAuditUndo }) {
  const t = useT();
  const router = useRouter();
  const [state, setState] = useState<State>("idle");
  const [slugKept, setSlugKept] = useState(false);

  async function run() {
    if (state !== "confirm") {
      setState("confirm");
      return;
    }
    setState("busy");
    const path = [undo.extId, undo.typeName, undo.contentId, "revisions", undo.previousRevisionId, "restore"]
      .map(encodeURIComponent)
      .join("/");
    try {
      const res = await fetch(`/api/ext/${path}?onlyIfLatest=${encodeURIComponent(undo.revisionId)}`, {
        method: "POST",
      });
      if (!res.ok) {
        setState(res.status === 409 ? "changed" : res.status === 404 ? "gone" : "failed");
        return;
      }
      const body = (await res.json()) as { restored?: { slugKept?: boolean } };
      setSlugKept(body.restored?.slugKept === true);
      setState("done");
      router.refresh(); // 這一列之後是「已有更新的版本」,重整後不再給按鈕。
    } catch {
      setState("failed");
    }
  }

  // 剛復原完的說明優先於重整後的 changedSince(那一版就是這次復原自己留下的)。
  const message = MESSAGES[state] ?? (undo.changedSince ? "agent.audit.undoChanged" : null);
  const offer = !undo.changedSince && (state === "idle" || state === "confirm" || state === "busy" || state === "failed");

  return (
    <div className="flex flex-col items-start gap-1.5">
      {message && (
        <p role="status" className="text-[11.5px] leading-relaxed text-ink/50">
          {t(message)}
          {slugKept && ` ${t("revisions.slugKept")}`}
        </p>
      )}
      {offer && (
        <button
          type="button"
          disabled={state === "busy"}
          onClick={() => void run()}
          className="inline-flex h-7 items-center gap-1.5 rounded-[calc(7px*var(--admin-radius-scale,1))] bg-surface px-2.5 text-[12px] font-medium text-ink/70 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06))] transition-colors duration-150 hover:text-ink/90 disabled:opacity-60"
        >
          <RotateCcw className="size-3" aria-hidden />
          {t(
            state === "busy"
              ? "agent.audit.undoing"
              : state === "confirm"
                ? "agent.audit.undoConfirm"
                : "agent.audit.undo",
          )}
        </button>
      )}
    </div>
  );
}
