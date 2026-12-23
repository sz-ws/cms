"use client";

import { FileIcon } from "lucide-react";
import { useT } from "@/lib/i18n/I18nProvider";
import { cn } from "@/lib/utils";
import { MediaImage } from "@/components/ui/media-image";
import { MediaAltField } from "./MediaAltField";
import {
  isImage,
  fileNameOf,
  formatBytes,
  dimensionLabel,
  typeLabelOf,
  type StoredFileDTO,
} from "./media-utils";

// Task #7 §2: asset grid. One card per file — image outline + aspect box for
// images (per docs/admin-design-language.md: "image outline rgba(0,0,0,0.1)"),
// a file chip for everything else, filename/size/type caption underneath.
// Selection ring uses the dither-blue accent; toggling is a plain click on the
// card (no separate checkbox chrome — keeps the grid quiet).
//
// Layout note: this uses flex-wrap with a FIXED card width. The earlier overlap
// bug came from the card content not respecting the item width; the card/button
// and text rows now opt into `min-w-0` / `truncate`, so long filenames hug the
// card instead of pushing into their neighbours.
//
// Alt text: the card chrome (white surface, shadows, selection ring) moved onto
// a wrapping <div> so the alt editor can live INSIDE the card but OUTSIDE the
// selection <button> — a button inside a button is invalid HTML and the nested
// input would toggle selection on every click. Only images get the row; alt is
// meaningless for a PDF or a zip.

interface MediaGridProps {
  files: StoredFileDTO[];
  selected: ReadonlySet<string>;
  onToggle: (key: string) => void;
  /** Resolves true when the alt was persisted. */
  onAltSave: (key: string, alt: string) => Promise<boolean>;
}

function GridItem({
  file,
  selected,
  onToggle,
  onAltSave,
}: {
  file: StoredFileDTO;
  selected: boolean;
  onToggle: () => void;
  onAltSave: (alt: string) => Promise<boolean>;
}) {
  const t = useT();
  const img = isImage(file);
  return (
    <div
      className={cn(
        "flex w-full min-w-0 flex-col overflow-hidden rounded-[calc(14px*var(--admin-radius-scale,1))] bg-surface",
        "shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04))]",
        "transition-[box-shadow] duration-150 ease-out",
        selected
          ? "shadow-[0_0_0_2px_var(--admin-accent),0_2px_4px_0_rgba(0,0,0,0.04)]"
          : "hover:shadow-[0_0_0_1px_rgba(0,0,0,0.1),0_2px_6px_-2px_rgba(0,0,0,0.12)]",
      )}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-pressed={selected}
        title={file.key}
        className={cn(
          "group flex min-w-0 flex-col rounded-t-[calc(14px*var(--admin-radius-scale,1))] text-left outline-none",
          "transition-transform duration-150 ease-out active:scale-[0.97] motion-reduce:active:scale-100",
          "focus-visible:shadow-[inset_0_0_0_3px_color-mix(in_srgb,var(--admin-accent)_35%,transparent)]",
        )}
      >
        <span className="relative block aspect-square w-full shrink-0 overflow-hidden rounded-t-[calc(14px*var(--admin-radius-scale,1))] bg-ink/[0.02] shadow-[inset_0_0_0_1px_rgba(0,0,0,0.1)]">
          {img ? (
            // aspect-square 已鎖住版位;縮圖只需要最小的幾格 srcset —— 這個頁面
            // 一次列 100 個檔,抓原圖是整個 admin 最貴的網路成本。
            <MediaImage
              mediaKey={file.key}
              alt={file.alt ?? ""}
              maxWidth={320}
              sizes="176px"
              className="size-full object-cover"
            />
          ) : (
            <span className="flex size-full flex-col items-center justify-center gap-1.5 px-2">
              <FileIcon className="size-6 text-ink/30" />
              <span className="font-mono text-[10px] lowercase text-ink/40">
                {typeLabelOf(file)}
              </span>
            </span>
          )}
          {selected && (
            <span
              aria-hidden
              className="absolute right-1.5 top-1.5 flex size-5 items-center justify-center rounded-full bg-(--admin-accent) text-(--admin-accent-fg) shadow-[0_1px_2px_rgba(0,0,0,0.18)]"
            >
              <svg viewBox="0 0 16 16" className="size-3" fill="none">
                <path
                  d="M3.5 8.5L6.5 11.5L12.5 4.5"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
          )}
        </span>
        <span className="flex min-w-0 flex-col gap-0.5 px-2.5 py-2">
          <span className="block w-full min-w-0 truncate text-[12px] font-medium text-ink/80">
            {fileNameOf(file.key)}
          </span>
          <span className="flex min-w-0 items-center gap-1 text-[11px] tabular-nums text-ink/35">
            <span className="shrink-0">{formatBytes(file.size)}</span>
            <span aria-hidden className="shrink-0">
              ·
            </span>
            <span className="truncate lowercase">{typeLabelOf(file)}</span>
            {/* 原生尺寸。純數字,不經 i18n(沒有可翻譯的字);此功能上線前上傳的
                舊檔沒有這筆資料,那時整段不顯示。 */}
            {dimensionLabel(file) && (
              <>
                <span aria-hidden className="shrink-0">
                  ·
                </span>
                <span className="shrink-0">{dimensionLabel(file)}</span>
              </>
            )}
          </span>
          {file.location === "unknown" && (
            <span className="text-[11px] leading-snug text-amber-800">{t("mediaGrid.mayHoldLocation")}</span>
          )}
        </span>
      </button>
      {img && (
        <MediaAltField key={file.alt ?? ""} alt={file.alt} onSave={onAltSave} />
      )}
    </div>
  );
}

export function MediaGrid({ files, selected, onToggle, onAltSave }: MediaGridProps) {
  return (
    <ul className="flex flex-wrap gap-4">
      {files.map((file) => (
        <li key={file.key} className="w-[11rem] max-w-full shrink-0">
          <GridItem
            file={file}
            selected={selected.has(file.key)}
            onToggle={() => onToggle(file.key)}
            onAltSave={(alt) => onAltSave(file.key, alt)}
          />
        </li>
      ))}
    </ul>
  );
}
