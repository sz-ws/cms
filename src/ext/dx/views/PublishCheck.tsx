"use client";

import { useEffect, useRef, useState } from "react";
import { format, type getMessages } from "@/lib/i18n/index";
import type { Locale, MessageKey } from "@/lib/i18n/index";
import type { DeclarativeField } from "../manifest";
import type { FormSnapshot } from "../edit-conflict";
import type { PublishFinding } from "../publish-check";
import { fieldLabel } from "./field-utils";

// 發佈前的檢查(規則見 ../publish-check.ts)。兩個編輯器都放在狀態切換的下面:這次存檔訪客會看到
// (已發佈或已排程)而且有還沒存的改動時才檢查,停手一下就重查。只列出來,從不擋存檔;查不到就不顯示。

const CHECK_AFTER_MS = 900;

const TEXT: Record<PublishFinding["kind"], MessageKey> = {
  missing_title: "publishCheck.missingTitle",
  missing_description: "publishCheck.missingDescription",
  missing_alt: "publishCheck.missingAlt",
  broken_link: "publishCheck.brokenLink",
  unpublished_link: "publishCheck.unpublishedLink",
  hidden_link: "publishCheck.hiddenLink",
  deleted_relation: "publishCheck.deletedRelation",
};

export interface PublishCheckProps {
  extId: string;
  typeName: string;
  fields: readonly DeclarativeField[];
  locale: Locale;
  m: ReturnType<typeof getMessages>;
  /** 這次存檔訪客會看到,而且有還沒存的改動。 */
  active: boolean;
  /** 畫面上現在的內容;換了就重查。 */
  snapshot: FormSnapshot;
  /** 存檔會送出的 body。 */
  build: () => Record<string, unknown>;
}

export function PublishCheck({ extId, typeName, fields, locale, m, active, snapshot, build }: PublishCheckProps) {
  const [findings, setFindings] = useState<PublishFinding[] | null>(null);
  const buildRef = useRef(build);
  useEffect(() => {
    buildRef.current = build;
  });

  useEffect(() => {
    if (!active) return;
    const abort = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(`/api/ext/${extId}/${typeName}/check`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildRef.current()),
          signal: abort.signal,
        });
        const body = res.ok ? ((await res.json()) as { findings: PublishFinding[] }) : null;
        if (!abort.signal.aborted) setFindings(body?.findings ?? null);
      } catch {
        if (!abort.signal.aborted) setFindings(null);
      }
    }, CHECK_AFTER_MS);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [active, snapshot, extId, typeName]);

  const labelOf = (path: string) => {
    const field = fields.find((f) => f.key === path.split(/[.[]/, 1)[0]);
    return field ? fieldLabel(field, locale) : path;
  };

  return (
    <div role="status" className="empty:hidden">
      {active && findings !== null && (
        <div className="mt-1 flex max-w-xl flex-col gap-1 rounded-[10px] admin:rounded-[calc(10px*var(--admin-radius-scale,1))] bg-black/[0.03] admin:bg-ink/[0.03] px-3 py-2.5 text-[13px] text-black/65 admin:text-ink/65">
          {findings.length === 0 ? (
            <p>{m["publishCheck.ok"]}</p>
          ) : (
            <>
              <p className="font-medium text-black/80 admin:text-ink/80">{m["publishCheck.title"]}</p>
              <ul className="list-disc pl-4">
                {findings.map((f) => (
                  <li key={JSON.stringify(f)} className="break-words">
                    {format(m[TEXT[f.kind]], { field: labelOf(f.field), subject: f.subject ?? "" })}
                    {/* 檔名認不出是哪一張,直接放縮圖。 */}
                    {f.kind === "missing_alt" && f.subject && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={`/api/files/${f.subject}`} alt="" className="my-1 h-10 max-w-24 rounded-[4px] object-cover" />
                    )}
                  </li>
                ))}
              </ul>
              <p className="text-[12px] text-black/45 admin:text-ink/45">{m["publishCheck.optional"]}</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
