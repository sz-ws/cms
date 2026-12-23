"use client";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useDateFormatter } from "@/components/DateTimeProvider";
import { format, type getMessages, type Locale } from "@/lib/i18n/index";
import { excerptPair, plainValue, type ConflictRow, type StoredEntry } from "../edit-conflict";

// 存檔時發現別人先存了(409)。列出「直接存會蓋掉對方哪些東西」,三條路:繼續編輯(字都
// 還在)、改用新版本、用我的版本蓋過去。什麼都不選就什麼都不會變。

type Messages = ReturnType<typeof getMessages>;

/** 值是內部代號(id、檔名),印出來看不懂的欄位:只說選了不同的。 */
const REFERENCE_TYPES = new Set<ConflictRow["type"]>(["relation", "relations", "gallery", "media"]);

export interface EditConflict {
  entry: StoredEntry;
  rows: ConflictRow[];
}

export function EditConflictDialog({
  conflict,
  locale,
  m,
  onKeepEditing,
  onLoadNewer,
  onOverwrite,
}: {
  conflict: EditConflict;
  locale: Locale;
  m: Messages;
  onKeepEditing: () => void;
  onLoadNewer: () => void;
  onOverwrite: () => void;
}) {
  const fmt = useDateFormatter(locale);

  function text(row: ConflictRow): [string, string] {
    const none = m["editConflict.empty"];
    const show = (value: unknown): string => {
      if (row.type === "status") return m[value === "published" ? "collection.filter.published" : "collection.filter.draft"];
      if (row.type === "schedule") return typeof value === "number" ? fmt.dateTime(value) : "";
      if (row.type === "date") return typeof value === "number" ? fmt.date(value) : plainValue(value);
      if (typeof value === "boolean") return m[value ? "collection.cell.yes" : "collection.cell.no"];
      return plainValue(value);
    };
    const theirs = show(row.theirs);
    const mine = show(row.mine);
    if (REFERENCE_TYPES.has(row.type)) {
      return [
        theirs ? m["editConflict.theirChoice"] : none,
        mine ? m["editConflict.yourChoice"] : none,
      ];
    }
    const [a, b] = excerptPair(theirs, mine);
    // 攤平成純文字之後一樣(只改了粗體、連結、順序以外的格式):明講,不要印兩段一樣的字。
    if (a === b && theirs) return [m["editConflict.formatOnly"], b];
    return [a || none, b || none];
  }

  const { entry, rows } = conflict;
  return (
    <Dialog open onOpenChange={(open) => !open && onKeepEditing()}>
      <DialogContent showCloseButton={false} className="max-h-[85vh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{m["editConflict.title"]}</DialogTitle>
          <DialogDescription>
            {entry.changedBy && entry.updatedAt
              ? format(m["editConflict.savedBy"], { name: entry.changedBy, when: fmt.dateTime(entry.updatedAt) })
              : format(m["editConflict.savedAt"], { when: entry.updatedAt ? fmt.dateTime(entry.updatedAt) : "" })}{" "}
            {m["editConflict.nothingSaved"]}
          </DialogDescription>
        </DialogHeader>
        <dl className="flex min-h-0 flex-col gap-4 overflow-y-auto">
          {rows.map((row) => {
            const [theirs, mine] = text(row);
            return (
              <div key={row.key} className="flex flex-col gap-1.5">
                <dt className="text-[13px] font-medium">{row.label}</dt>
                <dd className="grid gap-2 sm:grid-cols-2">
                  {([[m["editConflict.theirs"], theirs], [m["editConflict.yours"], mine]] as const).map(([side, value]) => (
                    <div key={side} className="flex flex-col gap-0.5 rounded-[8px] bg-muted px-3 py-2">
                      <span className="text-[11px] text-muted-foreground">{side}</span>
                      <span className="text-[13px] break-words whitespace-pre-wrap">{value}</span>
                    </div>
                  ))}
                </dd>
              </div>
            );
          })}
        </dl>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onOverwrite}>
            {m["editConflict.overwrite"]}
          </Button>
          <Button type="button" variant="outline" onClick={onLoadNewer}>
            {m["editConflict.loadNewer"]}
          </Button>
          <Button type="button" onClick={onKeepEditing}>
            {m["editConflict.keepEditing"]}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
