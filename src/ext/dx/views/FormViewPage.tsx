import { PageTitle } from "@/components/ui/legacy";
import { getContentProvider, toTypeDef } from "../runtime";
import { getContentPublishAt } from "../content-provider";
import type { DeclarativeContentType } from "../manifest";
import { AdminFormSurface, DuplicateButton, RevisionHistory, StatusBadge } from "./lazy";
import type { RevisionRowDTO } from "./RevisionHistory";
import { listRevisions } from "@/lib/revisions";
import { inferCardConfig } from "./collection/card-config";
import { inlineLabel } from "./field-utils";
import { getLocale, getMessages } from "@/lib/i18n/server";
import { format } from "@/lib/i18n/index";
import { resolveLocalizedString } from "@/lib/i18n/localized";
import type { LocalizedString } from "@/lib/i18n/localized";
import { canEditCurrentPage } from "@/lib/access-guards";
import { getSessionUser } from "@/lib/auth";
import { getExtraFieldDefs } from "@/lib/extra-fields-server";
import { buttonVariants } from "@/components/ui/button";
import { draftPreviewHref } from "../preview-link";

// admin create/edit 頁(server component)。edit 模式(?id=…)先載入既有 entry,
// 再交給 client surface。Surface 先嘗試固定入口 layout.tsx 註冊的元件,
// 沒有就用 generic FormView(走 contentType.layout 的 auto2col/single/manual)。

// Date.now() 抽成獨立函式呼叫 —— 直接寫在元件 body / JSX 裡會被 react-hooks/purity
// 判定為「元件內呼叫 impure function」而擋下(即使這是 Server Component,linter 仍用
// 「PascalCase + 回傳 JSX」的啟發式判斷是元件)。同一手法見
// src/app/(admin)/admin/account/page.tsx 的 requestTimestamp()。
function requestTimestamp(): number {
  return Date.now();
}

export interface FormViewPageProps {
  extId: string;
  // §1 #12:interpret 透傳原始 adminPage.title(LocalizedString);此 server view resolve。
  title: LocalizedString;
  adminSlug: string;
  contentType: DeclarativeContentType;
  entryId?: string;
  /** manifest 的公開路由:草稿有公開網址時,編輯頁顯示「預覽草稿」(2.0)。 */
  publicRoutes?: readonly { pattern: string; view: string; contentType: string }[];
}

export async function FormViewPage({
  extId,
  title,
  adminSlug,
  contentType,
  entryId,
  publicRoutes,
}: FormViewPageProps) {
  const def = toTypeDef(extId, contentType);
  // 1.50.0:只能檢視這一頁的角色看得到內容,改不了(API 另外守門)。
  // 額外欄位的定義在設定頁(lib/extra-fields.ts),跟 locale 一起讀。
  const [locale, canEdit, extraFields, viewer] = await Promise.all([
    getLocale(),
    canEditCurrentPage(),
    getExtraFieldDefs(def.type),
    getSessionUser(),
  ]);
  const m = getMessages(locale);
  const resolvedTitle = resolveLocalizedString(title, locale) ?? contentType.name;
  const base = `/admin/ext/${extId}${adminSlug ? `/${adminSlug}` : ""}`;

  let initialData: Record<string, unknown> = {};
  let initialStatus: "draft" | "published" = "draft";
  let initialPublishAt: number | null = null;
  let initialUpdatedAt: number | undefined;
  let found = false;
  let previewHref: string | null = null;
  // 版本紀錄在 server 就查好(client 不再為了首屏打一次自己的 API)。歷史表讀不到
  // (0010 migration 尚未套用)時退回空陣列 —— 編輯頁本身絕不能因為附屬面板而 500。
  let revisions: RevisionRowDTO[] = [];
  if (entryId) {
    const provider = await getContentProvider();
    const existing = await provider.get(def.type, entryId);
    if (existing) {
      found = true;
      initialData = existing.data;
      initialStatus = existing.status;
      initialUpdatedAt = existing.updatedAt;
      previewHref = draftPreviewHref(publicRoutes, contentType.name, existing);
      // publishAt 為 row 欄位,不在 ContentEntry 上(見 content-provider.ts)。
      initialPublishAt = await getContentPublishAt(entryId);
      try {
        revisions = await listRevisions(entryId);
      } catch (e) {
        console.error("[dx:form] revision history unavailable", entryId, e);
      }
    }
  }

  // 編輯頁標題:ap.title 是 nav/collection 用的複數 label(如 "Posts"),直接接
  // `Edit ${title}` 在單筆編輯頁會變成「Edit Posts」這種單複數不一致的字眼。
  // 改用該筆 entry 自己的標題欄(復用 grid 卡片同一套 inferCardConfig 推斷,
  // 對所有 declarative type 一致,無需額外設定);拿不到值(新建 entry 或該欄
  // 為空)才回退到原本的 `Edit ${title}`。
  const card = inferCardConfig(contentType.fields, contentType.slugField);
  const entryTitleRaw = card.titleKey ? initialData[card.titleKey] : undefined;
  const entryTitle =
    typeof entryTitleRaw === "string" && entryTitleRaw.trim().length > 0
      ? entryTitleRaw
      : undefined;

  return (
    <div className="flex flex-col gap-6">
      <PageTitle>
        {entryId
          ? entryTitle
            ? format(m["extForm.admin.editEntry"], { title: entryTitle })
            : format(m["extForm.admin.editType"], { type: resolvedTitle })
          : // 跟列表上的「新增…」按鈕同一個字:一筆的名稱,不是選單上的複數(英文會變成「New Posts」)。
            format(m["collection.new"], {
              type: inlineLabel(resolveLocalizedString(contentType.label, locale) ?? resolvedTitle, locale),
            })}
      </PageTitle>
      {/* 這一筆存著的狀態(已排程帶時間)、複製、草稿預覽。
          2.0 預覽:草稿在網站上的樣子。打開 Next 的 draft mode(只對這位編輯),另開分頁看那一篇;
          訪客看到的照舊是存起來的頁面。已發佈或沒有網址的草稿不顯示。 */}
      {found && entryId && (
        <div className="-mt-3 flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
          <StatusBadge status={initialStatus} publishAt={initialPublishAt} />
          {canEdit && (
            <DuplicateButton extId={extId} typeName={contentType.name} entryId={entryId} editBase={`${base}/edit`} />
          )}
          {previewHref && (
            <>
              <a
                href={previewHref}
                target="_blank"
                rel="noopener"
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                {m["extForm.admin.previewDraft"]}
              </a>
              <span>{m["extForm.admin.previewDraftHint"]}</span>
            </>
          )}
        </div>
      )}
      {/* key:換到另一筆(複製之後開複本)只換 ?id=,不重掛的話表單還留著上一筆的內容。 */}
      <AdminFormSurface
        key={entryId ?? "new"}
        extId={extId}
        typeName={contentType.name}
        fields={contentType.fields}
        slugField={contentType.slugField}
        backHref={base}
        initialId={entryId}
        initialData={initialData}
        initialStatus={initialStatus}
        initialPublishAt={initialPublishAt}
        contentType={contentType}
        locale={locale}
        readOnly={!canEdit}
        extraFields={extraFields}
        initialUpdatedAt={initialUpdatedAt}
        viewerId={viewer?.id}
      />
      {/* 版本紀錄只在編輯既有 entry 時出現(新建頁沒有 id,自然沒有歷史)。放在表單
          之後、留出下緣間距,避免被 FormView 那條 fixed 底部儲存列蓋住。 */}
      {entryId && (
        <div className="max-w-3xl pt-2 pb-28">
          <RevisionHistory
            extId={extId}
            typeName={contentType.name}
            entryId={entryId}
            fields={[
              ...contentType.fields,
              ...extraFields.map((f) => ({ key: `extra.${f.key}`, label: f.label, type: f.type === "boolean" ? ("boolean" as const) : ("text" as const) })),
            ]}
            revisions={revisions}
            now={requestTimestamp()}
            readOnly={!canEdit}
          />
        </div>
      )}
    </div>
  );
}
