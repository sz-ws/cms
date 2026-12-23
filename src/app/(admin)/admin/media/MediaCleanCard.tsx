"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { MapPinOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/I18nProvider";
import { fileNameOf } from "./media-utils";

// 媒體庫的「拿掉舊照片的拍攝地點」。新上傳的檔案存檔時就處理了(lib/storage.ts);這一張只在還有
// 沒查過的舊檔案時出現(MediaLibrary 判斷)。一批一批叫 /api/media/clean,每一批都是真的做完了的,
// 所以隨時可以停、關掉頁面、之後再繼續:看過的檔案有記號,不會重做。進度記在這台瀏覽器裡。

const STORE_KEY = "cms:media-clean";
/** 看不懂的檔案最多列幾個名字。 */
const NAMES_SHOWN = 5;

interface Progress {
  cursor: string | null;
  checked: number;
  cleaned: number;
  unknown: string[];
  total: number | null;
}

type State = "idle" | "running" | "paused" | "failed" | "done";

const EMPTY: Progress = { cursor: null, checked: 0, cleaned: 0, unknown: [], total: null };

function readStored(): Progress | null {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null") as Partial<Progress> | null;
    if (!raw || typeof raw.cursor !== "string" || typeof raw.checked !== "number") return null;
    return { ...EMPTY, ...raw, unknown: Array.isArray(raw.unknown) ? raw.unknown : [] };
  } catch {
    return null;
  }
}

function store(progress: Progress | null): void {
  try {
    if (progress) localStorage.setItem(STORE_KEY, JSON.stringify(progress));
    else localStorage.removeItem(STORE_KEY);
  } catch {
    // 存不進去就從頭看一次,看過的檔案會略過。
  }
}

export function MediaCleanCard() {
  const t = useT();
  const [state, setState] = useState<State>("idle");
  const [progress, setProgress] = useState<Progress>(EMPTY);
  const stop = useRef(false);

  useEffect(() => {
    const stored = readStored();
    if (stored) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage 只有瀏覽器有,伺服器畫的是初始狀態
      setProgress(stored);
      setState("paused");
    }
    return () => {
      stop.current = true;
    };
  }, []);

  const run = useCallback(async (from: Progress) => {
    stop.current = false;
    setState("running");
    let now = from;
    while (!stop.current) {
      try {
        const res = await fetch("/api/media/clean", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cursor: now.cursor }),
        });
        if (!res.ok) throw new Error(String(res.status));
        const batch = (await res.json()) as Progress;
        now = {
          cursor: batch.cursor,
          checked: now.checked + batch.checked,
          cleaned: now.cleaned + batch.cleaned,
          unknown: [...now.unknown, ...batch.unknown],
          total: batch.total ?? now.total,
        };
      } catch {
        setState("failed");
        return;
      }
      setProgress(now);
      store(now.cursor === null ? null : now);
      if (now.cursor === null) {
        setState("done");
        return;
      }
    }
    setState("paused");
  }, []);

  const { checked, cleaned, unknown, total } = progress;
  const shown = Math.min(checked, total ?? checked);
  const share = total ? Math.min(100, Math.round((shown / total) * 100)) : null;
  const names = unknown.slice(0, NAMES_SHOWN).map(fileNameOf).join(", ");

  return (
    <section className="flex flex-col gap-3 rounded-[calc(14px*var(--admin-radius-scale,1))] bg-surface p-4 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04))]">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <MapPinOff aria-hidden className="mt-0.5 hidden size-4 shrink-0 text-ink/40 sm:block" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="text-[13px] font-medium text-ink/85">{t("mediaClean.title")}</h2>
          <p className="text-[12px] leading-relaxed text-ink/55">{t("mediaClean.desc")}</p>
        </div>
        {state === "running" ? (
          <Button type="button" variant="outline" onClick={() => (stop.current = true)}>
            {t("mediaClean.stop")}
          </Button>
        ) : (
          state !== "done" && (
            <Button type="button" variant="outline" onClick={() => void run(progress)}>
              {t(state === "idle" ? "mediaClean.start" : "mediaClean.continue")}
            </Button>
          )
        )}
      </div>

      {state !== "idle" && (
        <div className="flex flex-col gap-2">
          {share !== null && state !== "done" && (
            <div
              role="progressbar"
              aria-label={t("mediaClean.title")}
              aria-valuenow={share}
              aria-valuemin={0}
              aria-valuemax={100}
              className="h-1.5 overflow-hidden rounded-full bg-ink/[0.07]"
            >
              <div
                className="h-full rounded-full bg-(--admin-accent) transition-[width] duration-300 ease-out motion-reduce:transition-none"
                style={{ width: `${share}%` }}
              />
            </div>
          )}
          <p role="status" aria-live="polite" className="text-[12px] leading-relaxed tabular-nums text-ink/70">
            {state === "failed" && `${t("mediaClean.failed")} `}
            {state === "done"
              ? t("mediaClean.done", { checked, cleaned })
              : total !== null
                ? t("mediaClean.progress", { checked: shown, total, cleaned })
                : t("mediaClean.progressNoTotal", { checked, cleaned })}
          </p>
          {unknown.length > 0 && (
            <p className="text-[12px] leading-relaxed text-amber-800 [overflow-wrap:anywhere]">
              {t("mediaClean.unknown", { count: unknown.length, names: unknown.length > NAMES_SHOWN ? `${names}…` : names })}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
