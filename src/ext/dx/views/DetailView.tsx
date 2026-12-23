import { notFound, redirect } from "next/navigation";
import { draftMode } from "next/headers";
import Link from "next/link";
import type { ReactNode } from "react";
import { toTypeDef } from "../runtime";
import { publicEntryBySlug } from "../public-entry";
import type { DeclarativeContentType, DeclarativeField } from "../manifest";
import { displayValue, fieldLabel } from "./field-utils";
import { renderRichtext } from "./richtext-render";
import { renderStructural } from "./structural-render";
import { getMessages, type Locale } from "@/lib/i18n/index";
import { getLocale } from "@/lib/i18n/server";
import { getSiteTimeZone } from "@/lib/datetime-server";
import { resolveRelations, type ResolvedRelation } from "../relation-resolve";
import { isMediaKey } from "../media-key";
import { collectMediaKeys, loadMediaDims } from "./media-dims";
import { LEAD_IMAGE, MediaImage } from "@/components/ui/media-image";
import { currentAddress } from "@/lib/forwarding-address";
import { siteOrigins } from "@/lib/site-origins";
import { detailPath } from "../route-matcher";
import { PreviewBar } from "./lazy";
import { Slot } from "@/components/Slot";
import type { PublicDetailFieldProps } from "@/ext/core-slots";
import type { ViewSlot } from "@/ext/slots";
import { publicAuthorName } from "../public-author";

const STRUCTURAL_TYPES = new Set<DeclarativeField["type"]>([
  "group",
  "repeater",
  "blocks",
]);

// core-v2 §3.3:generic public detail view。依 slug 查 published entry,
// 依 field def 順序 render 各欄位。最小語意 HTML。

export interface DetailViewProps {
  extId: string;
  contentType: DeclarativeContentType;
  slug: string;
  /** 這個 detail 路由去掉 :slug 段的前綴(例 "/gallery"),舊網址轉去現在的網址用。 */
  detailBase?: string;
  /** 每一個欄位的插槽(core-slots.ts 的 publicDetailFieldSlot)。這一頁被站台換掉時核心不給。 */
  fieldSlot?: ViewSlot<PublicDetailFieldProps>;
}

/**
 * 這個 slug 沒有已發佈的項目時呼叫,一定會中斷渲染:以前發佈在這個 slug、現在還發佈著的項目
 * → 轉到它現在的網址;沒有就是 404。自訂的 detail 元件(surface override)同樣拿這支代替
 * notFound()。
 *
 * 307(redirect 的預設)而不是永久轉址:瀏覽器會記住永久轉址,那個 slug 之後給別的項目用時,
 * 有些人就再也到不了新的那一頁。轉址跟頁面一樣被存起來(Next 把狀態碼與 Location 存成這一頁的
 * 結果,redirect() 不讀請求,dynamic = "error" 不受影響),也跟頁面一樣在 publicContentChanged()
 * 時失效 —— 項目又改名、下架、刪除,或有人發佈了用這個 slug 的新項目,都會重算。
 */
export async function forwardOrNotFound(
  type: string,
  slug: string,
  detailBase: string | undefined,
): Promise<never> {
  const current = detailBase === undefined ? null : await currentAddress(type, slug);
  if (current !== null && detailBase !== undefined) redirect(detailPath(detailBase, current));
  notFound();
}

/**
 * 主圖是哪一欄:第一個有圖的 media / gallery 欄,而且排在內文前面(排在後面的不在第一個畫面裡,
 * 先載它只會拖慢別的)。沒有就是 null。
 */
function leadImageField(fields: readonly DeclarativeField[], data: Record<string, unknown>): string | null {
  for (const f of fields) {
    const value = data[f.key];
    if (f.type === "media" && isMediaKey(String(value))) return f.key;
    if (f.type === "gallery" && Array.isArray(value) && value.some((key) => isMediaKey(String(key)))) return f.key;
    if (f.type === "richtext" && renderRichtext(value) !== null) return null;
  }
  return null;
}

/** 從 data 值取出 relation/relations 的 id 陣列(單一 → [id],多 → ids)。 */
function relationIds(field: DeclarativeField, value: unknown): string[] {
  if (field.type === "relation") {
    return typeof value === "string" && value.length > 0 ? [value] : [];
  }
  if (field.type === "relations" && Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === "string" && v.length > 0);
  }
  return [];
}

export async function DetailView({
  extId,
  contentType,
  slug,
  detailBase,
  fieldSlot,
}: DetailViewProps) {
  const [locale, timeZone] = await Promise.all([getLocale(), getSiteTimeZone()]);
  const def = toTypeDef(extId, contentType);
  // 直接讀 provider:整頁存起來的是這次渲染的結果(2.0 頁面快取),不必再多一層資料快取。
  // core.locale 是管理介面語言；公開 route 尚未携帶內容 locale，不能用它過濾
  // entry，否則切換後台語言會讓既有文章變成 404。與 ListView 保持同一查詢語意。
  //
  // 2.0 草稿預覽:編輯開了 Next 的 draft mode(/api/preview)時,這一次是逐請求渲染、不會存起來,
  // 草稿也照樣顯示。存起來的那一次渲染裡 draftMode() 一律是關的(Next 在靜態渲染裡給的是空的
  // draft mode,不算讀請求),所以不會把草稿存給訪客。
  const preview = (await draftMode()).isEnabled;
  const entry = await publicEntryBySlug(def.type, slug);
  if (!entry || (!preview && entry.status !== "published")) {
    return forwardOrNotFound(def.type, slug, detailBase);
  }

  const titleField =
    contentType.fields.find((f) => f.key === contentType.slugField) ??
    contentType.fields[0];
  const title =
    displayValue(titleField, entry.data[titleField.key], timeZone) || entry.id;

  // 08 §2:先解析所有 relation/relations 欄位的 id → { title, href }(server-side,
  // 走 provider 直查,無 HTTP)。逐欄位一組,供下方同步 map 顯示。公開頁只列已發佈的
  // 關聯項目;草稿預覽連草稿一起列(見 resolveRelations)。
  const relations = new Map<string, ResolvedRelation[]>();
  await Promise.all(
    contentType.fields.map(async (f) => {
      if (f.type !== "relation" && f.type !== "relations") return;
      if (!f.to) return;
      const ids = relationIds(f, entry.data[f.key]);
      if (ids.length === 0) return;
      relations.set(f.key, await resolveRelations(f.to, ids, { includeDrafts: preview }));
    }),
  );

  // 圖片原生尺寸與替代文字:一次收齊本頁所有 media key(頂層、巢狀、內文裡的圖),平行問 R2 metadata,
  // 讓 <img> 寫得出 width/height(免 CLS)與媒體庫的 alt。查不到的 key 就只是少了那些屬性。
  const [mediaDims, origins] = await Promise.all([
    loadMediaDims(collectMediaKeys(contentType.fields, entry.data)),
    siteOrigins(),
  ]);
  const leadKey = leadImageField(contentType.fields, entry.data);

  // author 只顯示解析出的使用者名稱,查不到就整欄不渲染(理由見 publicAuthorName)。
  const authorName = await publicAuthorName(entry.data["author"]);

  const withSlot = (field: string, value: ReactNode): ReactNode =>
    fieldSlot ? <Slot of={fieldSlot} props={{ entry, field }}>{value}</Slot> : value;

  return (
    <main className="mx-auto flex max-w-2xl flex-col gap-6 px-6 py-12">
      <h1 className="text-3xl font-semibold text-gray-900">{title}</h1>
      <dl className="flex flex-col gap-4">
        {contentType.fields.map((f) => {
          // h1 已顯示過標題欄,dl 內不重複。
          if (f.key === titleField.key) return null;
          // slug 只是路由用的技術性欄位,對訪客無意義。
          if (f.type === "slug") return null;
          const value = entry.data[f.key];
          if (value === undefined || value === null || value === "") return null;
          if (Array.isArray(value) && value.length === 0) return null;
          // 關聯項目全被排除(未發佈或已刪除)→ 整欄不渲染,與沒有關聯一樣。
          if (
            (f.type === "relation" || f.type === "relations") &&
            (relations.get(f.key) ?? []).length === 0
          ) {
            return null;
          }
          // author:只顯示解析出的使用者名稱;查無 user → 整欄不渲染(見上方
          // authorName 解析,不落地內部 user id)。
          if (f.key === "author") {
            if (!authorName) return null;
            return (
              <div key={f.key} className="flex flex-col gap-1">
                <dt className="text-sm font-medium text-gray-500">
                  {fieldLabel(f, locale)}
                </dt>
                <dd className="text-base text-gray-800">{withSlot(f.key, authorName)}</dd>
              </div>
            );
          }
          return (
            <div key={f.key} className="flex flex-col gap-1">
              <dt className="text-sm font-medium text-gray-500">
                {fieldLabel(f, locale)}
              </dt>
              <dd className="text-base text-gray-800">
                {withSlot(f.key, f.type === "richtext" ? (
                  // C.5b §3: safe React-element render of Tiptap JSON (no
                  // dangerouslySetInnerHTML). prose spacing via child styles.
                  <div className="richtext-content flex flex-col gap-3 [&_a]:text-indigo-600 [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:border-gray-200 [&_blockquote]:pl-4 [&_blockquote]:text-gray-600 [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:text-lg [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:pl-6 [&_ul]:list-disc [&_ul]:pl-6">
                    {renderRichtext(value, { dims: mediaDims, origins })}
                  </div>
                ) : f.type === "media" ? (
                  // Phase E §2: render-time allowlist guard mirroring
                  // richtext-render's image src check — a stored value that
                  // doesn't pass isMediaKey (hand-edited row, legacy bad
                  // data) renders nothing rather than an unsafe <img src>.
                  isMediaKey(String(value)) ? (
                    // 版心 max-w-2xl(672px)扣掉 px-6:實際版位 ≤ 624px,srcset
                    // 上限給 640 這一格就夠,不必列到 1920w。
                    <MediaImage
                      mediaKey={String(value)}
                      alt={mediaDims.get(String(value))?.alt ?? title}
                      maxWidth={640}
                      sizes="(max-width: 672px) 100vw, 640px"
                      width={mediaDims.get(String(value))?.width}
                      height={mediaDims.get(String(value))?.height}
                      className="max-w-full rounded"
                      {...(f.key === leadKey ? LEAD_IMAGE : {})}
                    />
                  ) : null
                ) : f.type === "gallery" ? (
                  // 1.66.0:每一張照順序往下排,一樣過 isMediaKey。
                  <span className="flex flex-col gap-3">
                    {(Array.isArray(value) ? value : [])
                      .filter((key): key is string => typeof key === "string" && isMediaKey(key))
                      .map((key, index) => (
                        <MediaImage
                          key={`${key}-${index}`}
                          mediaKey={key}
                          alt={mediaDims.get(key)?.alt ?? (index === 0 ? title : "")}
                          maxWidth={640}
                          sizes="(max-width: 672px) 100vw, 640px"
                          width={mediaDims.get(key)?.width}
                          height={mediaDims.get(key)?.height}
                          className="max-w-full rounded"
                          {...(f.key === leadKey && index === 0 ? LEAD_IMAGE : {})}
                        />
                      ))}
                  </span>
                ) : f.type === "relation" || f.type === "relations" ? (
                  // 08 §2: resolved id → title, linked when the target has a
                  // public detail route + is published (public pages list
                  // published items only; see resolveRelations).
                  <span className="flex flex-wrap items-center gap-2">
                    {(relations.get(f.key) ?? []).map((r) =>
                      r.href ? (
                        <Link
                          key={r.id}
                          href={r.href}
                          // 1.8.0:accent token tint(fallback 為現行 indigo-600)。
                          style={{ color: "var(--ext-accent, #4f46e5)" }}
                          className="underline"
                        >
                          {r.title}
                        </Link>
                      ) : (
                        <span key={r.id}>{r.title}</span>
                      ),
                    )}
                  </span>
                ) : STRUCTURAL_TYPES.has(f.type) ? (
                  // Tier 2 v1.2: group/repeater/blocks → readable nested render.
                  renderStructural(f, value, locale, mediaDims, origins, timeZone)
                ) : (
                  displayValue(f, value, timeZone, locale)
                ))}
              </dd>
            </div>
          );
        })}
      </dl>
      {preview && detailBase !== undefined && <DraftPreviewBar path={detailPath(detailBase, slug)} locale={locale} />}
    </main>
  );
}

function DraftPreviewBar({ path, locale }: { path: string; locale: Locale }) {
  const m = getMessages(locale);
  return (
    <PreviewBar
      path={path}
      labels={{
        label: m["preview.bar.label"],
        note: m["preview.bar.note"],
        edit: m["preview.bar.edit"],
        exit: m["preview.bar.exit"],
        ask: m["agent.page.ask"],
      }}
    />
  );
}
