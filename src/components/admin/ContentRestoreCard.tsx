"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Download, FileUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useT } from "@/lib/i18n/I18nProvider";
import {
  inspectExport,
  PROBLEMS_KEPT,
  runRestore,
  type ExportFile,
  type FileRefusal,
  type RestoreTally,
} from "@/lib/content-import-file";
import type { RestoreResult } from "@/lib/content-format";
import { downloadExport } from "./ContentExportCard";

// 設定頁的「從匯出檔還原」。放在後台而不是 CLI:匯出檔就是在上面那一張卡下載的,這裡用的是管理員
// 已經登入的身分(CLI 只登入 Cloudflare,要它寫內容就得另外收一次網站的密碼)。檔案由瀏覽器一行一行讀、
// 切成小批送(content-import-file.ts),不整份上傳,所以檔案大小不受 Worker 的記憶體與時間限制。
//
// 選了檔案先檢查一遍(write: false),看過結果才寫。中途停掉也沒關係:再跑一次,已經還原的都是「一樣」。

type State =
  | { step: "idle" }
  | { step: "refused"; reason: FileRefusal; format?: string }
  | { step: "checking" | "restoring"; seen: number; total: number }
  | { step: "checked"; file: File; info: ExportFile; tally: RestoreTally }
  | { step: "done"; info: ExportFile; tally: RestoreTally }
  | { step: "failed"; wrote: boolean };

/** 讀不懂的行最多列幾個行號。 */
const LINES_SHOWN = 10;

async function send(body: string): Promise<RestoreResult[]> {
  const res = await fetch("/api/export/restore", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  if (!res.ok) throw new Error(`restore: ${res.status}`);
  return ((await res.json()) as { results: RestoreResult[] }).results;
}

export function ContentRestoreCard() {
  const t = useT();
  const [state, setState] = useState<State>({ step: "idle" });
  const [overwrite, setOverwrite] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const gone = useRef(false);
  const checkboxId = useId();

  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);

  /** 離開這一頁就不再送下一批。 */
  const sendWhileHere = (body: string) => {
    if (gone.current) throw new Error("restore: page closed");
    return send(body);
  };

  async function check(file: File) {
    setOverwrite(false);
    setState({ step: "checking", seen: 0, total: 0 });
    try {
      const info = await inspectExport(file);
      if (!info.ok) return setState({ step: "refused", reason: info.reason, format: info.format });
      const tally = await runRestore(file, { write: false, overwrite: false }, sendWhileHere, ({ seen }) =>
        setState({ step: "checking", seen, total: info.entries }),
      );
      setState({ step: "checked", file, info, tally });
    } catch (error) {
      console.error(error);
      setState({ step: "failed", wrote: false });
    }
  }

  async function restore(file: File, info: ExportFile) {
    setState({ step: "restoring", seen: 0, total: info.entries });
    try {
      const tally = await runRestore(file, { write: true, overwrite }, sendWhileHere, ({ seen }) =>
        setState({ step: "restoring", seen, total: info.entries }),
      );
      setState({ step: "done", info, tally });
    } catch (error) {
      console.error(error);
      setState({ step: "failed", wrote: true });
    }
  }

  const busy = state.step === "checking" || state.step === "restoring";

  return (
    <div className="flex flex-col gap-4 border-t border-ink/[0.06] pt-6">
      <div>
        <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink/90">{t("restore.title")}</h3>
        <p className="text-[12px] leading-relaxed text-ink/55">{t("restore.desc")}</p>
        <p className="text-[12px] leading-relaxed text-ink/55">{t("restore.limits")}</p>
      </div>

      <div role="status" aria-live="polite" className="flex flex-col gap-3 text-[13px] leading-relaxed text-ink/70 empty:hidden">
        {busy && (
          <p className="tabular-nums">
            {t(state.step === "checking" ? "restore.checking" : "restore.restoring", { seen: state.seen, total: state.total })}{" "}
            {t("restore.keepOpen")}
          </p>
        )}
        {state.step === "refused" && (
          <p className="text-destructive">{t(`restore.refused.${state.reason}`, { format: state.format ?? "" })}</p>
        )}
        {state.step === "failed" && (
          <p className="text-destructive">{t(state.wrote ? "restore.failed" : "restore.checkFailed")}</p>
        )}
        {state.step === "checked" && <CheckedReport name={state.file.name} info={state.info} tally={state.tally} />}
        {state.step === "done" && <DoneReport info={state.info} tally={state.tally} />}
      </div>

      {state.step === "checked" && state.tally.differs > 0 && (
        <div className="flex items-start gap-2.5">
          <Checkbox
            id={checkboxId}
            checked={overwrite}
            onCheckedChange={(next) => setOverwrite(next === true)}
            className="mt-0.5"
          />
          <label htmlFor={checkboxId} className="text-[13px] leading-relaxed text-ink/85">
            {t("restore.overwrite", { count: state.tally.differs })}
            <span className="block text-[12px] text-ink/55">{t("restore.overwriteNote")}</span>
          </label>
        </div>
      )}

      <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
        <input
          ref={input}
          type="file"
          accept=".ndjson,.jsonl,application/x-ndjson"
          aria-label={t("restore.choose")}
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = ""; // 同一個檔案可以再選一次。
            if (file) void check(file);
          }}
        />
        <Button type="button" variant="outline" disabled={busy} onClick={() => input.current?.click()} className="gap-1.5">
          <FileUp className="size-4" />
          {t(state.step === "idle" ? "restore.choose" : "restore.chooseAnother")}
        </Button>
        {state.step === "checked" && (
          <Button
            type="button"
            disabled={state.tally.new === 0 && !(overwrite && state.tally.differs > 0)}
            onClick={() => void restore(state.file, state.info)}
          >
            {t("restore.start")}
          </Button>
        )}
      </div>
    </div>
  );
}

/** 檢查的結果。匯出給測試畫。 */
export function CheckedReport({ name, info, tally }: { name: string; info: ExportFile; tally: RestoreTally }) {
  const t = useT();
  const rows = (["new", "same", "differs", "due"] as const).filter((key) => tally[key] > 0);
  return (
    <>
      <p className="text-ink/85 [overflow-wrap:anywhere]">{t("restore.checked", { name, total: info.entries })}</p>
      <ul className="flex list-disc flex-col gap-1 pl-5 tabular-nums">
        {rows.map((key) => (
          <li key={key}>{t(`restore.${key}`, { count: tally[key] })}</li>
        ))}
      </ul>
      {tally.new + tally.differs === 0 && <p>{t("restore.nothing")}</p>}
      <Problems info={info} tally={tally} />
      <NextPart info={info} />
    </>
  );
}

function DoneReport({ info, tally }: { info: ExportFile; tally: RestoreTally }) {
  const t = useT();
  return (
    <>
      <p className="text-ink/85">{t("restore.done", { created: tally.created, replaced: tally.replaced })}</p>
      {tally.kept > 0 && <p>{t("restore.leftDifferent", { count: tally.kept })}</p>}
      <Problems info={info} tally={tally} />
      <NextPart info={info} />
    </>
  );
}

function Problems({ info, tally }: { info: ExportFile; tally: RestoreTally }) {
  const t = useT();
  const { unreadable } = info;
  const lines = unreadable.slice(0, LINES_SHOWN).join(", ");
  return (
    <>
      {unreadable.length > 0 && (
        <p className="text-destructive">
          {t("restore.unreadable", { count: unreadable.length, lines: unreadable.length > LINES_SHOWN ? `${lines}…` : lines })}
        </p>
      )}
      {tally.skipped > 0 && (
        <div className="flex flex-col gap-1.5">
          <p className="text-destructive">{t("restore.skipped", { count: tally.skipped })}</p>
          <ul
            tabIndex={0}
            aria-label={t("restore.skipped", { count: tally.skipped })}
            className="flex max-h-56 flex-col gap-1.5 overflow-y-auto rounded-[calc(8px*var(--admin-radius-scale,1))] bg-ink/[0.03] px-3 py-2 text-[12px]"
          >
            {tally.problems.map((p) => (
              <li key={p.line} className="[overflow-wrap:anywhere]">
                <span className="text-ink/55">
                  {[t("restore.line", { line: p.line }), p.type, p.name].filter(Boolean).join(" · ")}
                </span>
                <span className="block text-ink/85">
                  {t(`restore.skip.${p.reason}`)}
                  {p.detail && p.reason === "invalid" ? ` (${p.detail})` : ""}
                </span>
              </li>
            ))}
          </ul>
          {tally.skipped > tally.problems.length && <p className="text-[12px]">{t("restore.moreProblems", { count: PROBLEMS_KEPT })}</p>}
        </div>
      )}
    </>
  );
}

function NextPart({ info: { next } }: { info: ExportFile }) {
  const t = useT();
  if (!next) return null;
  return (
    <div className="flex flex-col items-start gap-2">
      <p>{t("restore.part")}</p>
      <Button type="button" variant="outline" size="sm" onClick={() => downloadExport({ ...next })} className="gap-1.5">
        <Download className="size-4" />
        {t("restore.downloadNext")}
      </Button>
    </div>
  );
}
