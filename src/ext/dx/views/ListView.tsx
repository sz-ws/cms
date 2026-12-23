import Link from "next/link";
import { toTypeDef } from "../runtime";
import { DEFAULT_LIST_PAGE_SIZE, loadPublicList } from "../public-list";
import type { DeclarativeContentType, ListLayout } from "../manifest";
import { displayValue } from "./field-utils";
import { inferCardConfig } from "./collection/card-config";
import { LIST_PAGE_MAX, detailPath, listPagePath } from "../route-matcher";
import { StackedList, StackedListItem } from "./lazy";
import { LEAD_IMAGE, MediaImage } from "@/components/ui/media-image";
import { getLocale } from "@/lib/i18n/server";
import { getSiteTimeZone } from "@/lib/datetime-server";
import { resolveLocalizedString } from "@/lib/i18n/localized";
import { format, getMessages, type Locale } from "@/lib/i18n/index";

// core-v2 §3.3/§3.5:generic public list view。列出某 content type 的 published
// entry。layout:"table"(預設,單列連結)、"grid"(響應式卡片格,cover/title/meta)或
// "stacked"(vendored StackedList/StackedListItem sweep-in 動效,同 ExtRecentCard)。
// 三種模式共用 provider.query 結果;grid/stacked 的 card/row anatomy 由 field defs
// 推斷(§3.5,inferCardConfig)。

const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "gif", "webp", "avif", "svg"]);

function isImageKey(key: string): boolean {
  const ext = key.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTS.has(ext);
}

export interface ListViewProps {
  extId: string;
  contentType: DeclarativeContentType;
  detailBase: string | null; // detail route 前綴(如 "/gallery");無 detail route 則 null
  layout?: ListLayout; // §3.5 缺省 → "table"
  /** 第幾頁(從 1 起)。`<列表>/page/<N>` 才會大於 1。 */
  page?: number;
  /** 一頁幾筆。 */
  perPage?: number;
  /** 這個列表自己的站內路徑(第一頁)。有它才畫「上一頁 / 下一頁」。 */
  basePath?: string;
}

export async function ListView({
  extId,
  contentType,
  detailBase,
  layout = "table",
  page = 1,
  perPage = DEFAULT_LIST_PAGE_SIZE,
  basePath,
}: ListViewProps) {
  const def = toTypeDef(extId, contentType);
  // 直接讀 provider:整頁存起來的是這次渲染的結果(2.0 頁面快取)。
  const { items, total } = await loadPublicList(def.type, page, perPage);
  const lastPage = Math.min(Math.max(1, Math.ceil(total / perPage)), LIST_PAGE_MAX);

  const titleField =
    contentType.fields.find((f) => f.key === contentType.slugField) ??
    contentType.fields[0];

  // slug 可能是中文,經 detailPath 編碼(與 sitemap / RSS / relation 連結同一支)。
  const hrefFor = (slug: string | null): string | null =>
    detailBase && slug ? detailPath(detailBase, slug) : null;

  const [locale, timeZone] = await Promise.all([getLocale(), getSiteTimeZone()]);
  const heading =
    resolveLocalizedString(contentType.label, locale) ?? contentType.name;
  const isGrid = layout === "grid";
  const isStacked = layout === "stacked";

  return (
    <main
      className={
        isGrid
          ? "mx-auto flex max-w-5xl flex-col gap-8 px-6 py-12"
          : "mx-auto flex max-w-2xl flex-col gap-6 px-6 py-12"
      }
    >
      <h1 className="text-3xl font-semibold text-gray-900">{heading}</h1>

      {items.length === 0 ? (
        <p className="text-gray-500">{getMessages(locale)["publicList.empty"]}</p>
      ) : isGrid ? (
        <GridBody
          items={items}
          contentType={contentType}
          hrefFor={hrefFor}
          locale={locale}
          timeZone={timeZone}
        />
      ) : isStacked ? (
        <StackedBody
          items={items}
          contentType={contentType}
          hrefFor={hrefFor}
          locale={locale}
          timeZone={timeZone}
        />
      ) : (
        <ul className="flex flex-col gap-4">
          {items.map((entry) => {
            const label =
              displayValue(titleField, entry.data[titleField.key], timeZone) || entry.id;
            const href = hrefFor(entry.slug);
            return (
              <li key={entry.id} className="flex flex-col gap-1">
                {href ? (
                  <Link
                    href={href}
                    // 1.8.0:accent token tint(fallback 為現行 indigo-600)。
                    style={{ color: "var(--ext-accent, #4f46e5)" }}
                    className="text-lg font-medium hover:underline"
                  >
                    {label}
                  </Link>
                ) : (
                  <span className="text-lg font-medium text-gray-900">
                    {label}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {basePath !== undefined && lastPage > 1 && (
        <ListPager basePath={basePath} page={page} lastPage={lastPage} locale={locale} />
      )}
    </main>
  );
}

// ---- 上一頁 / 下一頁 ----
// 每一頁是自己的網址(存起來的頁面讀不到 ?page=),所以就是普通連結,爬蟲也跟得到。

const PAGER_LINK =
  "inline-flex min-h-11 items-center px-1 text-[15px] font-medium text-gray-900 underline-offset-4 hover:underline";

function ListPager({ basePath, page, lastPage, locale }: { basePath: string; page: number; lastPage: number; locale: Locale }) {
  const m = getMessages(locale);
  return (
    <nav aria-label={m["publicList.pages"]} className="grid grid-cols-3 items-center gap-3 pt-2">
      <span>
        {page > 1 && (
          <Link href={listPagePath(basePath, page - 1)} rel="prev" className={PAGER_LINK}>
            {m["publicList.previous"]}
          </Link>
        )}
      </span>
      <span className="text-center text-[13px] tabular-nums text-gray-500">
        {format(m["publicList.position"], { page, total: lastPage })}
      </span>
      <span className="text-right">
        {page < lastPage && (
          <Link href={listPagePath(basePath, page + 1)} rel="next" className={PAGER_LINK}>
            {m["publicList.next"]}
          </Link>
        )}
      </span>
    </nav>
  );
}

// ---- grid body(§3.5 卡片格,cover/title/meta 推斷)----

interface GridEntry {
  id: string;
  slug: string | null;
  data: Record<string, unknown>;
}

function GridBody({
  items,
  contentType,
  hrefFor,
  locale,
  timeZone,
}: {
  items: GridEntry[];
  contentType: DeclarativeContentType;
  hrefFor: (slug: string | null) => string | null;
  locale: Locale;
  timeZone: string;
}) {
  const card = inferCardConfig(contentType.fields, contentType.slugField);
  const metaField = card.metaField;
  // 列表的第一張圖多半就是這一頁最大的元素:先載。其餘照舊捲到才載。
  const leadId = items.find((entry) => {
    const cover = card.coverKey ? entry.data[card.coverKey] : undefined;
    return typeof cover === "string" && isImageKey(cover);
  })?.id;

  return (
    <ul className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((entry) => {
        const titleRaw = card.titleKey ? entry.data[card.titleKey] : undefined;
        const title = typeof titleRaw === "string" ? titleRaw : entry.id;
        const coverRaw = card.coverKey ? entry.data[card.coverKey] : undefined;
        const coverKey =
          typeof coverRaw === "string" && coverRaw.length > 0 ? coverRaw : null;
        const meta = metaField
          ? displayValue(metaField, entry.data[metaField.key], timeZone, locale)
          : "";
        const href = hrefFor(entry.slug);

        const inner = (
          <>
            {coverKey && isImageKey(coverKey) ? (
              // 公開卡:image outline(純黑低透明),8px 圓角坐落 12px 卡 - pad 內。
              // aspect box 已鎖住版位,不需要 width/height 屬性;srcset 只為省頻寬
              // ——— 卡片最寬約 1 欄佈局下的 640px,再高的刻度用不到。
              <MediaImage
                mediaKey={coverKey}
                alt=""
                maxWidth={640}
                sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 320px"
                {...(entry.id === leadId ? LEAD_IMAGE : {})}
                className="aspect-[4/3] w-full rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] object-cover shadow-[inset_0_0_0_1px_rgba(0,0,0,0.1)]"
              />
            ) : (
              <div className="flex aspect-[4/3] w-full items-center justify-center rounded-[8px] admin:rounded-[calc(8px*var(--admin-radius-scale,1))] bg-black/[0.03] admin:bg-ink/[0.03] shadow-[inset_0_0_0_1px_rgba(0,0,0,0.1)]">
                <span className="text-[28px] font-semibold text-black/15 admin:text-ink/15">
                  {title.trim().charAt(0).toUpperCase() || "—"}
                </span>
              </div>
            )}
            <div className="flex flex-col gap-1 px-1 pb-1">
              <span className="text-[15px] font-medium leading-snug text-gray-900">
                {title}
              </span>
              {meta && (
                <span className="text-[13px] tabular-nums text-gray-500">
                  {meta}
                </span>
              )}
            </div>
          </>
        );

        return (
          <li key={entry.id}>
            {href ? (
              <Link
                href={href}
                // 1.8.0:card radius token(fallback 為現行 12px)。
                style={{ borderRadius: "var(--ext-radius, 12px)" }}
                className="flex flex-col gap-3 bg-white admin:bg-surface p-1.5 shadow-[0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04)] admin:shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04))] transition-[transform,box-shadow] duration-150 ease-out will-change-transform hover:-translate-y-0.5 hover:shadow-[0_0_0_1px_rgba(0,0,0,0.08),0_12px_28px_-10px_rgba(30,20,50,0.18)]"
              >
                {inner}
              </Link>
            ) : (
              <div
                style={{ borderRadius: "var(--ext-radius, 12px)" }}
                className="flex flex-col gap-3 bg-white admin:bg-surface p-1.5 shadow-[0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04)] admin:shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04))]"
              >
                {inner}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

// ---- stacked body(§3.5 vendored StackedList,標題 + meta 一行,同 ExtRecentCard)----

function StackedBody({
  items,
  contentType,
  hrefFor,
  locale,
  timeZone,
}: {
  items: GridEntry[];
  contentType: DeclarativeContentType;
  hrefFor: (slug: string | null) => string | null;
  locale: Locale;
  timeZone: string;
}) {
  const card = inferCardConfig(contentType.fields, contentType.slugField);
  const metaField = card.metaField;

  return (
    <div
      // 1.8.0:card radius token(fallback 為現行 14px)。
      style={{ borderRadius: "var(--ext-radius, 14px)" }}
      className="overflow-hidden bg-white admin:bg-surface shadow-[0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04)] admin:shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04))]"
    >
      <StackedList className="divide-y divide-black/[0.05] admin:divide-ink/[0.05]">
        {items.map((entry) => {
          const titleRaw = card.titleKey ? entry.data[card.titleKey] : undefined;
          const title = typeof titleRaw === "string" ? titleRaw : entry.id;
          const meta = metaField
            ? displayValue(metaField, entry.data[metaField.key], timeZone, locale)
            : "";
          const href = hrefFor(entry.slug);

          const inner = (
            <div className="flex items-center justify-between gap-3 px-5 py-3.5">
              <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-gray-900">
                {title}
              </span>
              {meta && (
                <span className="shrink-0 text-[13px] tabular-nums text-gray-500">
                  {meta}
                </span>
              )}
            </div>
          );

          return (
            <StackedListItem key={entry.id}>
              {href ? (
                <Link
                  href={href}
                  className="block transition-colors duration-150 ease-out hover:bg-black/[0.02] admin:hover:bg-ink/[0.02]"
                >
                  {inner}
                </Link>
              ) : (
                inner
              )}
            </StackedListItem>
          );
        })}
      </StackedList>
    </div>
  );
}
