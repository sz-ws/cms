import { ChevronLeft } from "lucide-react";
import { AdminLink } from "@/components/admin/AdminLink";
import { canEditCurrentPage } from "@/lib/access-guards";
import { listTrash } from "@/lib/content-trash";
import { getSiteTimeZone } from "@/lib/datetime-server";
import { getLocale } from "@/lib/i18n/server";
import { format, getMessages } from "@/lib/i18n/index";
import { resolveLocalizedString } from "@/lib/i18n/localized";
import type { LocalizedString } from "@/lib/i18n/localized";
import { TRASH_KEEP_DAYS, trashExpiry } from "@/lib/trash-window";
import type { DeclarativeContentType } from "../manifest";
import { displayValue, pickTitleField } from "./field-utils";
import { TrashTable } from "./lazy";
import type { TrashRowDTO } from "./TrashTable";

// 一種內容的垃圾桶(`<列表>/trash`;一般內容與收件匣共用)。只有這一頁與 src/lib/content-trash.ts
// 看得到刪掉的內容;每一列講清楚哪一天會真的刪掉。

const PER_PAGE = 50;

export interface TrashViewProps {
  extId: string;
  title: LocalizedString;
  adminSlug: string;
  contentType: DeclarativeContentType;
  searchParams: Record<string, string>;
  /** 收件匣型別:沒有編輯頁,還原後回收件匣。 */
  inbox?: boolean;
}

export async function TrashView({ extId, title, adminSlug, contentType, searchParams, inbox = false }: TrashViewProps) {
  const page = Math.max(1, Math.floor(Number(searchParams.page ?? "1")) || 1);
  const [locale, timeZone, canEdit, { items, total }] = await Promise.all([
    getLocale(),
    getSiteTimeZone(),
    canEditCurrentPage(),
    listTrash(`${extId}.${contentType.name}`, { page, perPage: PER_PAGE }),
  ]);
  const m = getMessages(locale);
  const type = resolveLocalizedString(title, locale) ?? contentType.name;
  const base = `/admin/ext/${extId}${adminSlug ? `/${adminSlug}` : ""}`;
  const titleField = pickTitleField(contentType.fields, contentType.slugField);
  const rows: TrashRowDTO[] = items.map((entry) => ({
    id: entry.id,
    title:
      (titleField ? displayValue(titleField, entry.data[titleField.key], timeZone) : "").trim() || entry.slug || entry.id,
    slug: entry.slug,
    status: entry.status,
    deletedAt: entry.deletedAt,
    expiresAt: trashExpiry(entry.deletedAt),
    deletedByName: entry.deletedByName,
    byAgent: entry.deletedOrigin === "assistant" || entry.deletedOrigin === "mcp",
  }));

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-1.5">
        <AdminLink
          href={base}
          className="inline-flex w-fit items-center gap-1 text-[12.5px] text-black/50 admin:text-ink/50 transition-colors hover:text-black/80 admin:hover:text-ink/80"
        >
          <ChevronLeft className="size-3.5" aria-hidden />
          {type}
        </AdminLink>
        <h1 className="text-[20px] font-semibold tracking-[-0.01em] text-black/90 admin:text-ink/90">
          {format(m["trash.title"], { type })}
        </h1>
        <p className="max-w-2xl text-[13px] text-black/50 admin:text-ink/50">
          {format(m["trash.explain"], { days: TRASH_KEEP_DAYS })}
        </p>
      </header>
      <TrashTable
        extId={extId}
        typeName={contentType.name}
        rows={rows}
        base={base}
        editable={canEdit}
        page={page}
        lastPage={Math.max(1, Math.ceil(total / PER_PAGE))}
        // 收件匣沒有編輯頁:還原後只連回列表。
        editHref={inbox ? undefined : `${base}/edit`}
      />
    </div>
  );
}
