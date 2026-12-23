"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { AdminLink } from "@/components/admin/AdminLink";
import { DateTimeText } from "@/components/DateTimeProvider";
import { useT } from "@/lib/i18n/I18nProvider";
import { cn } from "@/lib/utils";

// 垃圾桶的列表:還原、永久刪除(二段確認)。還原後在列表上方講清楚結果 —— 一律是草稿,slug
// 被別的項目用走時也換了一個。

export interface TrashRowDTO {
  id: string;
  title: string;
  slug: string | null;
  status: "draft" | "published";
  deletedAt: number;
  /** 真的刪掉的時間。 */
  expiresAt: number;
  deletedByName: string | null;
  /** 助理或 AI 連線刪的。 */
  byAgent: boolean;
}

interface TrashTableProps {
  extId: string;
  typeName: string;
  rows: TrashRowDTO[];
  base: string;
  editable: boolean;
  page: number;
  lastPage: number;
  editHref?: string;
}

type Notice =
  | { kind: "restored"; id: string; title: string; newSlug: string | null }
  | { kind: "gone"; title: string }
  | { kind: "error" };

const BUTTON =
  "inline-flex h-9 items-center rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] px-3 text-[13px] font-medium transition-[background,box-shadow,transform] active:scale-[0.96] disabled:opacity-50";
const OUTLINE =
  "bg-white admin:bg-surface text-black/80 admin:text-ink/80 shadow-[0_0_0_1px_rgba(0,0,0,0.1)] admin:shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.1))] hover:shadow-[0_0_0_1px_rgba(0,0,0,0.22)]";

export function TrashTable({ extId, typeName, rows, base, editable, page, lastPage, editHref }: TrashTableProps) {
  const t = useT();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  function act(request: () => Promise<Response>, done: (body: Record<string, unknown>) => Notice) {
    setNotice(null);
    setConfirming(null);
    startTransition(async () => {
      try {
        const res = await request();
        if (!res.ok) throw new Error(String(res.status));
        setNotice(done((await res.json()) as Record<string, unknown>));
      } catch {
        setNotice({ kind: "error" });
      }
      router.refresh();
    });
  }

  const url = (id: string) => `/api/ext/${extId}/${typeName}/trash/${encodeURIComponent(id)}`;
  const restore = (row: TrashRowDTO) =>
    act(
      () => fetch(`${url(row.id)}/restore`, { method: "POST" }),
      (body) => ({
        kind: "restored",
        id: row.id,
        title: row.title,
        newSlug: body.slugChanged === true && typeof body.slug === "string" ? body.slug : null,
      }),
    );
  const destroy = (row: TrashRowDTO) =>
    act(() => fetch(url(row.id), { method: "DELETE" }), () => ({ kind: "gone", title: row.title }));

  return (
    <section className="flex flex-col gap-3">
      {notice && (
        <p
          role={notice.kind === "error" ? "alert" : "status"}
          className={cn(
            "flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] px-3 py-2 text-[13px]",
            notice.kind === "error"
              ? "bg-red-50 text-red-700"
              : "bg-black/[0.03] admin:bg-ink/[0.03] text-black/70 admin:text-ink/70",
          )}
        >
          {notice.kind === "error" && t("trash.failed")}
          {notice.kind === "gone" && t("trash.gone", { title: notice.title })}
          {notice.kind === "restored" && (
            <>
              <span>
                {t(editHref ? "trash.restored" : "trash.restoredMessage", { title: notice.title })}
                {notice.newSlug && ` ${t("trash.newSlug", { slug: notice.newSlug })}`}
              </span>
              <AdminLink
                href={editHref ? `${editHref}?id=${encodeURIComponent(notice.id)}` : base}
                className="font-medium text-(--admin-accent) hover:underline"
              >
                {t("trash.open")}
              </AdminLink>
            </>
          )}
        </p>
      )}

      {rows.length === 0 ? (
        <p className="rounded-[12px] admin:rounded-[calc(12px*var(--admin-radius-scale,1))] bg-black/[0.02] admin:bg-ink/[0.02] px-4 py-8 text-center text-[13px] text-black/45 admin:text-ink/45">
          {t("trash.empty")}
        </p>
      ) : (
        <ul className="divide-y divide-black/[0.05] admin:divide-ink/[0.05] rounded-[14px] admin:rounded-[calc(14px*var(--admin-radius-scale,1))] bg-white admin:bg-surface shadow-[0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06)] admin:shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06))]">
          {rows.map((row) => (
            <li key={row.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
              <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5">
                <span className="truncate text-[13.5px] font-medium text-black/85 admin:text-ink/85">{row.title}</span>
                <span className="text-[12px] text-black/50 admin:text-ink/50">
                  {t(
                    row.deletedByName ? (row.byAgent ? "trash.deletedByAgent" : "trash.deletedBy") : "trash.deleted",
                    { name: row.deletedByName ?? "" },
                  )}{" "}
                  <DateTimeText at={row.deletedAt} />
                  {" · "}
                  {t("trash.goneOn")} <DateTimeText at={row.expiresAt} preset="date" />
                </span>
              </div>
              {editable &&
                (confirming === row.id ? (
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] text-black/60 admin:text-ink/60">{t("trash.confirm")}</span>
                    <button
                      type="button"
                      onClick={() => destroy(row)}
                      className={cn(BUTTON, "bg-red-50 text-red-700 shadow-[0_0_0_1px_rgba(220,38,38,0.15)] hover:bg-red-100")}
                    >
                      {t("trash.deleteForGood")}
                    </button>
                    <button type="button" onClick={() => setConfirming(null)} className={cn(BUTTON, "text-black/55 admin:text-ink/55")}>
                      {t("collection.bulk.cancel")}
                    </button>
                  </span>
                ) : (
                  <span className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={pending}
                      aria-label={t("trash.restoreOne", { title: row.title })}
                      onClick={() => restore(row)}
                      className={cn(BUTTON, OUTLINE)}
                    >
                      {t("trash.restore")}
                    </button>
                    <button
                      type="button"
                      disabled={pending}
                      aria-label={t("trash.deleteOne", { title: row.title })}
                      onClick={() => setConfirming(row.id)}
                      className={cn(BUTTON, "text-red-700/80 hover:text-red-700")}
                    >
                      {t("trash.deleteForGood")}
                    </button>
                  </span>
                ))}
            </li>
          ))}
        </ul>
      )}

      {lastPage > 1 && (
        <nav className="flex justify-end gap-3 text-[12.5px] text-black/50 admin:text-ink/50">
          {page > 1 && <AdminLink href={`${base}/trash?page=${page - 1}`}>{t("collection.prev")}</AdminLink>}
          <span className="tabular-nums">
            {page} / {lastPage}
          </span>
          {page < lastPage && <AdminLink href={`${base}/trash?page=${page + 1}`}>{t("collection.next")}</AdminLink>}
        </nav>
      )}
    </section>
  );
}

/** 列表頁與收件匣頁首上的「垃圾桶」連結;有東西才帶數字。 */
export function TrashLink({ base, count }: { base: string; count: number }) {
  const t = useT();
  return (
    <AdminLink
      href={`${base}/trash`}
      className="inline-flex h-10 items-center rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] px-3 text-[13px] font-medium text-black/50 admin:text-ink/50 transition-colors hover:bg-black/[0.04] admin:hover:bg-ink/[0.04] hover:text-black/80 admin:hover:text-ink/80"
    >
      {count > 0 ? t("trash.linkCount", { count }) : t("trash.link")}
    </AdminLink>
  );
}
