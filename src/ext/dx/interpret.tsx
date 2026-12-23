import { parseManifest } from "./manifest";
import { coreApiCompatible } from "./enabled-manifests";
import type {
  DeclarativeContentType,
  DeclarativeManifest,
  DeclarativePublicRoute,
} from "./manifest";
import { toSettingField } from "./setting-field";
import type {
  AdminPage,
  Extension,
  HookHandler,
  HookName,
  PublicRoute,
} from "../types";
import { CollectionView } from "./views/CollectionView";
import type { CollectionViewProps } from "./views/CollectionView";
import { InboxView } from "./views/InboxView";
import type { InboxViewProps } from "./views/InboxView";
import { TrashView } from "./views/TrashView";
import { FormViewPage } from "./views/FormViewPage";
import type { FormViewPageProps } from "./views/FormViewPage";
import { FormView } from "./views/lazy";
import { ListView } from "./views/ListView";
import type { ListViewProps } from "./views/ListView";
import { DetailView } from "./views/DetailView";
import type { DetailViewProps } from "./views/DetailView";
import { ExtThemeScope } from "./theme-scope";
import { Slot } from "@/components/Slot";
import { adminCollectionSlot, adminFormSlot, publicDetailFieldSlot } from "../core-slots";
import { buildCrudRoutes } from "./crud";
import { compilePattern, matchListPage, matchSegments, segmentsPath, templateSegments } from "./route-matcher";
import { loadPublicList, ownsPublicPath, publicPageSize } from "./public-list";
import { EntryJsonLd, ListJsonLd, detailMetadata, typePageMetadata, type DetailSeoRoute } from "./public-seo";
import { makeWebhookHandler } from "./webhook";
import { publicScriptsWidget } from "./scripts-widget";
import { normalizePublicWidgets } from "../public-widgets";
import { declarativeRouteAccess } from "../admin-access";
import { surfaceIds } from "./surfaces";
import { overrideRegistry } from "../overrides";
import { buildScheduleJobs } from "./schedule-jobs";
import { allowedPublicRoutes, submissionTypeNames } from "./submission";
import { getLocale } from "@/lib/i18n/server";
import { resolveLocalizedString } from "@/lib/i18n/localized";
import type { ComponentType } from "react";

// core-v2 §3.3:interpreter。把儲存的 declarative manifest 列轉為 loader 已消費的
// Extension 形狀。install 與 interpret 兩端都重新 parseManifest(§5 防禦手改 DB)。
//
// core-v2 §3.6:progressive override。為每個 surface 產生元件前,先查 overrideRegistry
// —— 有登記(僅在 code 強化層 build 進 bundle 時存在)→ 用自訂元件;無 → 泛用 baseline。
// resolveSurface() 封裝這個「override-else-baseline」選擇,並保持型別安全:override 元件
// 收到與泛用 view 完全相同的 props(§3.6 契約)。
//
// 決策(manifest hint):v1 的解析純看「是否登記了 override」,不 gate 於任何 manifest 旗標。
// 這與 §3.6「baseline is the fallback / a registered override wins」一致,且讓 code 層
// 無需先改 manifest 即可覆寫。manifest 端的 overridableSurfaces hint(文件/意圖)留待需要時
// 再加,不作為 v1 解析條件(spec §3.6 允許此取捨:permissive)。

/**
 * 為某 surface 選出實際渲染元件:overrideRegistry.get(extId, surfaceId) ?? generic。
 * generic 泛型參數 P = 該 surface 的 props;override 元件被登記時已保證同 props,故此處
 * 收斂回 ComponentType<P> 不放寬約束(見 overrides.ts register 的 view-key 綁定)。
 */
function resolveSurface<P>(
  extId: string,
  surfaceId: string,
  generic: ComponentType<P>,
): ComponentType<P> {
  const override = overrideRegistry.get(extId, surfaceId);
  return override
    ? (override as unknown as ComponentType<P>)
    : generic;
}

export interface DeclarativeRow {
  id: string;
  manifest: string; // JSON 字串
  version: string;
  enabled: number;
  /** 1.48.0:manifest.scripts 的核准紀錄(declarative_extensions.scripts_approval)。 */
  scriptsApproval?: string | null;
}

/**
 * Declarative manifest 的 runtime 解讀結果。相容性不是「提示」：不相容的
 * manifest 在產生 routes / hooks / providers 前就停下，交由 loader 記成可見的
 * unavailable 狀態，而不是讓它半套進 runtime。
 */
export type ManifestInterpretation =
  | { status: "ready"; extension: Extension }
  | { status: "incompatible"; coreApi: string }
  | { status: "invalid"; error: string };

/** local content type name → def(供 view/route 查找)。 */
function typeByName(
  manifest: DeclarativeManifest,
): Map<string, DeclarativeContentType> {
  const m = new Map<string, DeclarativeContentType>();
  for (const ct of manifest.contentTypes ?? []) m.set(ct.name, ct);
  return m;
}

// ---- admin pages(collection + edit form)----

/**
 * 垃圾桶頁(不進選單,從列表與收件匣的連結進去)。能開列表的人就能開;能不能還原與永久刪除看
 * CRUD API 的「編輯」。
 */
function trashPage(extId: string, slug: string, title: AdminPage["title"], ct: DeclarativeContentType, inbox: boolean): AdminPage {
  return {
    slug: slug ? `${slug}/trash` : "trash",
    title,
    showInMenu: false,
    accessAs: slug ? `${extId}/${slug}` : extId,
    component: ({ searchParams }) => (
      <TrashView extId={extId} title={title} adminSlug={slug} contentType={ct} searchParams={searchParams} inbox={inbox} />
    ),
  };
}

function buildAdminPages(
  extId: string,
  manifest: DeclarativeManifest,
  types: Map<string, DeclarativeContentType>,
  submissions: Set<string>,
): AdminPage[] {
  const pages: AdminPage[] = [];
  // 排在最後:manifest 自己有一頁叫 trash 的話,先到先贏的是它。
  const trashPages: AdminPage[] = [];
  for (const ap of manifest.adminPages ?? []) {
    const ct = types.get(ap.contentType);
    if (!ct) continue; // 指向不存在的 type:跳過(schema 不強制交叉檢查)。
    const slug = ap.slug;
    const editSlug = slug ? `${slug}/edit` : "edit";
    const contentType = `${extId}.${ct.name}`; // 完整 type key(surface 鍵)

    // 收件匣型別:換成 InboxView,且**不**產生 edit 頁 —— 別人寄來的訊息沒有
    // 「編輯」這個動作(CRUD 的 PUT 也已收窄成 403,見 dx/crud.ts)。
    // collection surface 的 override 機制對它一樣有效:同一個 surface id,
    // 登記了就用登記的,沒登記才用這個 baseline。
    if (submissions.has(ct.name)) {
      const Inbox = resolveSurface<InboxViewProps>(
        extId,
        surfaceIds.adminCollection(contentType),
        InboxView,
      );
      pages.push({
        slug,
        title: ap.title,
        component: ({ searchParams }) => (
          <Inbox
            extId={extId}
            title={ap.title}
            adminSlug={slug}
            contentType={ct}
            searchParams={searchParams}
          />
        ),
      });
      trashPages.push(trashPage(extId, slug, ap.title, ct, true));
      continue;
    }

    // §3.6:collection surface —— override(admin:<type>:collection)或泛用 baseline。
    const Collection = resolveSurface<CollectionViewProps>(
      extId,
      surfaceIds.adminCollection(contentType),
      CollectionView,
    );
    // collection 頁。分頁·排序·filter state 由 searchParams 帶入。
    // 1.74.0:整頁是插槽 adminCollectionSlot(型別)的預設內容,別的插件可以在前後加一塊。
    const collectionSlot = adminCollectionSlot(contentType);
    pages.push({
      slug,
      title: ap.title,
      component: ({ searchParams }) => {
        const props: CollectionViewProps = {
          extId,
          title: ap.title,
          adminSlug: slug,
          contentType: ct,
          searchParams,
          layout: ap.layout, // §3.5 缺省 → table(view 內處理)
        };
        return (
          <Slot of={collectionSlot} props={props}>
            <Collection {...props} />
          </Slot>
        );
      },
    });
    // §3.6:form surface —— override(admin:<type>:form)或泛用 baseline。
    const Form = resolveSurface<FormViewPageProps>(
      extId,
      surfaceIds.adminForm(contentType),
      FormViewPage,
    );
    const formSlot = adminFormSlot(contentType);
    // edit / new 頁(不進 menu)。title 保留原始 LocalizedString(memo-safe);此頁
    // showInMenu:false 且 admin ext route 只用 component、不顯示 title,故不再拼
    // `${title} — Edit`(拼 LocalizedString 物件會壞)——實際編輯頁標題由 FormViewPage
    // 以其 title prop + getLocale() resolve 後渲染。
    pages.push({
      slug: editSlug,
      title: ap.title,
      showInMenu: false,
      // 1.50.0:能開列表的人就能開編輯頁(能不能存檔看 CRUD API 的「編輯」)。
      accessAs: slug ? `${extId}/${slug}` : extId,
      // 1.74.0:整頁是插槽 adminFormSlot(型別)的預設內容。
      component: ({ searchParams }) => {
        const props: FormViewPageProps = {
          extId,
          title: ap.title,
          adminSlug: slug,
          contentType: ct,
          entryId: searchParams.id || undefined,
          publicRoutes: manifest.publicRoutes,
        };
        return (
          <Slot of={formSlot} props={props}>
            <Form {...props} />
          </Slot>
        );
      },
    });
    trashPages.push(trashPage(extId, slug, ap.title, ct, false));
  }
  return [...pages, ...trashPages];
}

// ---- public form body(spec §1 #3/#14:public 頁無 I18nProvider,故 title / success
// message 必須 server-side resolve 後再往下傳)----
// 這是一個 async server component:每 request 以 getLocale() resolve(memo-safe —— ct /
// success 是 interpret 期凍結的原始資料,locale 於此每 request 讀取,不觸 loader memo)。
// 同時把 locale 傳給 FormView,供其 field label / ExtLocaleProvider 使用。
async function PublicFormBody({
  extId,
  ct,
  theme,
  success,
  stepped,
}: {
  extId: string;
  ct: DeclarativeContentType;
  theme: DeclarativeManifest["theme"];
  success: DeclarativePublicRoute["success"];
  stepped: boolean | undefined;
}) {
  const locale = await getLocale();
  return (
    <ExtThemeScope extId={extId} theme={theme}>
      <FormView
        mode="public"
        extId={extId}
        typeName={ct.name}
        title={resolveLocalizedString(ct.label, locale) ?? ct.name}
        fields={ct.fields}
        slugField={ct.slugField}
        successMessage={resolveLocalizedString(success?.message, locale)}
        stepped={stepped} // 1.7.0:≥4 個公開可渲染欄位 + stepped:true → Stepper 多步
        locale={locale}
      />
    </ExtThemeScope>
  );
}

// ---- public routes ----

/** 頁碼放進 params 的鍵。pattern 的參數名只有英數字,不會撞名。 */
const LIST_PAGE_PARAM = "@page";

function buildPublicRoutes(
  extId: string,
  manifest: DeclarativeManifest,
  types: Map<string, DeclarativeContentType>,
): PublicRoute[] {
  const routes: PublicRoute[] = [];
  const pageRoutes: PublicRoute[] = []; // 列表第 2 頁起
  // 隱私硬需求:收件匣型別**永遠**不生成公開可讀路由。判定與過濾住在純模組
  // (dx/submission.ts),因為這是本功能最重要的正確性需求,必須能被測試直接斷言 ——
  // 而本檔經 views 拉進 next/navigation 等相依,在 workers pool 測試環境載不起來
  // (同 schedule-jobs.ts / dashboard-cards.ts 的既有決策)。
  const byType = allowedPublicRoutes(
    manifest,
    manifest.publicRoutes ?? [],
    (route) =>
      console.error(
        `[dx:interpret] ext=${extId} refused public "${route.view}" route for submission type "${route.contentType}"`,
      ),
  );
  // 1.8.0:manifest.theme(若有)包住每個 public view,注入 --ext-* CSS 變數。admin 無視。
  const theme = manifest.theme;

  // 為 detail link 找同 contentType 的 detail route 前綴(去掉尾端 :param 段)。
  const detailBaseFor = (contentType: string): string | null => {
    const detail = byType.find(
      (r: DeclarativePublicRoute) =>
        r.contentType === contentType && r.view === "detail",
    );
    if (!detail) return null;
    const parts = detail.pattern.split("/").filter((s) => s.length > 0);
    parts.pop(); // 去掉 :slug 段
    return `/${parts.join("/")}`;
  };

  // 麵包屑用:同一個型別的列表頁(網址裡有參數的組不出來,不算)。
  const listOf = (ct: DeclarativeContentType): DetailSeoRoute["list"] => {
    const list = byType.find((r) => r.contentType === ct.name && r.view === "list" && !r.pattern.includes(":"));
    return list ? { path: list.pattern, label: ct.label ?? ct.name } : null;
  };

  for (const pr of byType) {
    const ct = types.get(pr.contentType);
    if (!ct) continue;
    const template = compilePattern(pr.pattern);
    const contentType = `${extId}.${ct.name}`; // 完整 type key(surface 鍵)
    const pathOf = (params: Record<string, string>) => segmentsPath(templateSegments(template, params));

    if (pr.view === "list") {
      const detailBase = detailBaseFor(pr.contentType);
      // §3.6:list surface —— override(public:<type>:list)或泛用 baseline。
      const List = resolveSurface<ListViewProps>(
        extId,
        surfaceIds.publicList(contentType),
        ListView,
      );
      const surface = surfaceIds.publicList(contentType);
      const overridden = overrideRegistry.has(extId, surface);
      const renderList = async (params: Record<string, string>, page: number) => {
        const basePath = pathOf(params);
        return (
          <>
            {!overridden && page === 1 && <ListJsonLd contentType={ct} path={basePath} />}
            <ExtThemeScope extId={extId} theme={theme}>
              <List
                extId={extId}
                contentType={ct}
                detailBase={detailBase}
                layout={pr.layout} // §3.5 缺省 → table(view 內處理)
                page={page}
                perPage={await publicPageSize(extId, manifest.settings)}
                basePath={basePath}
              />
            </ExtThemeScope>
          </>
        );
      };
      routes.push({
        match: (segments) => matchSegments(template, segments),
        component: ({ params }) => renderList(params, 1),
        metadata: (params) => typePageMetadata(ct, pathOf(params)),
      });
      // 第 2 頁起。排在這個插件所有的路由後面,manifest 自己寫的網址先比對。
      if (!overridden || overrideRegistry.handlesPages(extId, surface)) {
        /** 這一頁有東西,而且第一頁現在還是由這個插件回答(站台換掉或藏起列表時,後面幾頁也沒有)。 */
        const exists = async (params: Record<string, string>, page: number): Promise<boolean> => {
          if (!(await ownsPublicPath(extId, templateSegments(template, params)))) return false;
          const perPage = await publicPageSize(extId, manifest.settings);
          return (await loadPublicList(contentType, page, perPage)).items.length > 0;
        };
        pageRoutes.push({
          match: (segments) => {
            const hit = matchListPage(template, segments);
            return hit && { ...hit.params, [LIST_PAGE_PARAM]: String(hit.page) };
          },
          component: async ({ params }) => {
            const page = Number(params[LIST_PAGE_PARAM]);
            if (!(await exists(params, page))) {
              const { notFound } = await import("next/navigation"); // 動態載入:這個檔在 workers 測試環境也要載得起來
              notFound();
            }
            return renderList(params, page);
          },
          metadata: async (params) => {
            const page = Number(params[LIST_PAGE_PARAM]);
            return (await exists(params, page)) ? typePageMetadata(ct, pathOf(params), page) : {};
          },
        });
      }
    } else if (pr.view === "form") {
      // 公開表單現在直接共用泛用 FormView,不再維護一個 public-only thin shell。
      // public:true 仍由 dispatch(/api/ext/...) 控制匿名 POST 權限。title / success
      // message 的 locale resolve 移進 async PublicFormBody(public 頁無 provider)。
      const success = pr.success;
      const stepped = pr.stepped;
      routes.push({
        match: (segments) => matchSegments(template, segments),
        component: () => (
          <PublicFormBody
            extId={extId}
            ct={ct}
            theme={theme}
            success={success}
            stepped={stepped}
          />
        ),
        metadata: (params) => typePageMetadata(ct, pathOf(params)),
      });
    } else {
      // §3.6:detail surface —— override(public:<type>:detail)或泛用 baseline。
      const Detail = resolveSurface<DetailViewProps>(
        extId,
        surfaceIds.publicDetail(contentType),
        DetailView,
      );
      // 舊網址轉址用:這一條路由自己的前綴。`:slug` 不在最後一段的 pattern 組不出網址,就不轉。
      const detailBase = /^(.*)\/:slug$/.exec(pr.pattern)?.[1];
      const seo: DetailSeoRoute = {
        extId,
        contentType: ct,
        list: listOf(ct),
        ogTemplate: Boolean(manifest.og?.image?.template),
      };
      const overridden = overrideRegistry.has(extId, surfaceIds.publicDetail(contentType));
      routes.push({
        detailOf: ct.name,
        match: (segments) => matchSegments(template, segments),
        component: ({ params }) => (
          <>
            {!overridden && <EntryJsonLd route={seo} slug={params.slug ?? ""} path={pathOf(params)} />}
            <ExtThemeScope extId={extId} theme={theme}>
              <Detail
                extId={extId}
                contentType={ct}
                slug={params.slug ?? ""}
                detailBase={detailBase !== undefined && !detailBase.includes(":") ? detailBase : undefined}
                // 站台換掉這一頁時不給插槽:別的插件加的東西(例如加入購物車)不會和站台自己的重複。
                {...(overridden ? {} : { fieldSlot: publicDetailFieldSlot(contentType) })}
              />
            </ExtThemeScope>
          </>
        ),
        metadata: (params) => detailMetadata(seo, params.slug ?? "", pathOf(params)),
      });
    }
  }
  return [...routes, ...pageRoutes].map((route) => ({ ...route, siteTitle: true }));
}

// ---- api routes ----

function buildApiRoutes(
  extId: string,
  manifest: DeclarativeManifest,
  submissions: Set<string>,
) {
  // 1.50.0:每個 content type 的 CRUD 跟著顯示它的那一頁的權限(角色與權限;規則在
  // ext/admin-access.ts declarativeRouteAccess)。
  const accessFor = declarativeRouteAccess(extId, manifest.adminPages ?? []);
  return (manifest.contentTypes ?? []).flatMap((ct) =>
    buildCrudRoutes(extId, ct, submissions.has(ct.name)).map((route) => {
      const accessAs = accessFor(ct.name, route.path);
      return accessAs ? { ...route, accessAs } : route;
    }),
  );
}

// ---- hooks(on bindings)----

function buildHooks(
  extId: string,
  manifest: DeclarativeManifest,
  scriptsApproval: string | null | undefined,
): Partial<Record<HookName, HookHandler>> {
  const hooks: Partial<Record<string, HookHandler>> = {};
  for (const [hookName, actions] of Object.entries(manifest.on ?? {})) {
    if (!actions || actions.length === 0) continue;
    hooks[hookName] = makeWebhookHandler(extId, hookName, actions);
  }
  // 1.48.0:核准過的 scripts 掛進公開頁的浮層插槽。沒核准(或已停用)就不掛;
  // hash 對不對在 widget 渲染時比(要 await,這裡是同步的)。`on` 只收宣告式
  // hook 名單,不會跟這個 filter 撞名。
  // 1.51.0:編進網站的程式碼登記了 public:scripts → 改掛它,不輸出 script、不看核准
  // (與上面三個 view surface 同一個「登記了就用登記的」規則;判斷在 publicScriptsWidget)。
  const Widget = publicScriptsWidget(extId, manifest, scriptsApproval);
  if (Widget) {
    hooks["filter:publicWidgets"] = (widgets: unknown) => [
      ...normalizePublicWidgets(widgets),
      Widget,
    ];
  }
  return hooks as Partial<Record<HookName, HookHandler>>;
}

// ---- forms 引擎已撤(declarative 化後,forms/contact 直接走 contentType submission)----
// 過去這裡有 buildForms():為每個 declarative form 產生 admin submissions page + public
// form page。現在 declarative content type(配合 public:true 旗標)走 auto-CRUD + 現成
// CollectionView,不需要 form engine。PublicFormView 改在 collection admin 派發後,本檔
// 已不需要任何 form 路由生成。


/**
 * 把一列 declarative_extensions 轉為 Extension。manifest 於此重新 parseManifest;
 * 無效 → 回傳 invalid(loader 跳過並 log,絕不 crash;§5)。CORE_API 不相容則
 * 在任何 runtime surface 建立前回傳 incompatible。
 */
export function interpretManifest(row: DeclarativeRow): ManifestInterpretation {
  let json: unknown;
  try {
    json = JSON.parse(row.manifest);
  } catch {
    console.error(`[dx:interpret] ext=${row.id} manifest not valid JSON`);
    return { status: "invalid", error: "manifest is not valid JSON" };
  }
  const parsed = parseManifest(json);
  if (!parsed.ok || !parsed.manifest) {
    console.error(`[dx:interpret] ext=${row.id} invalid manifest: ${parsed.error}`);
    return { status: "invalid", error: parsed.error ?? "unknown error" };
  }
  const manifest = parsed.manifest;
  if (!isManifestCompatible(manifest)) {
    return { status: "incompatible", coreApi: manifest.coreApi };
  }
  const types = typeByName(manifest);
  // 1.21.0:哪些 content type 是收件匣。判定一次、往下傳給三個 surface builder,
  // 確保 admin / public / API 三邊對「這是不是私人訊息」的認知不可能分叉。
  const submissions = submissionTypeNames(manifest);

  return {
    status: "ready",
    extension: {
      id: manifest.id,
      identity: manifest.identity,
      name: manifest.name,
      version: manifest.version,
      coreApi: manifest.coreApi,
      description: manifest.description,
      icon: manifest.icon,
      menu: manifest.menu,
      og: manifest.og,
      settings: (manifest.settings ?? []).map(toSettingField),
      adminPages: buildAdminPages(manifest.id, manifest, types, submissions),
      apiRoutes: buildApiRoutes(manifest.id, manifest, submissions),
      publicRoutes: buildPublicRoutes(manifest.id, manifest, types),
      hooks: buildHooks(manifest.id, manifest, row.scriptsApproval),
      // Alpha:讓 dispatch 識別 public type(POST 跳 requireAuth)。
      contentTypes: manifest.contentTypes,
      // roadmap #16:dashboard 卡直接透傳(同 contentTypes;實際查詢與渲染交給
      // dashboard-cards.ts + 卡片元件)。
      dashboardCards: manifest.dashboardCards,
      // 1.57.0:後台預設風格直接透傳(設定 → 風格的選項;admin-theme.ts pluginAdminPresets)。
      appearances: manifest.appearances,
      // 教 AI 助理怎麼做的事,直接透傳(agent-skills.ts)。
      agentSkills: manifest.agentSkills,
      // B(docs/spec-declarative-notify-schedule.md):manifest.schedule[] → jobs,
      // 騎在 ext-jobs 引擎上(src/lib/jobs.ts 既有 reconcile/claim/執行,零引擎改動)。
      jobs: buildScheduleJobs(manifest.id, manifest, types),
    },
  };
}

/** manifest 的 coreApi 是否相容目前 CORE_API_VERSION。 */
export function isManifestCompatible(manifest: DeclarativeManifest): boolean {
  return coreApiCompatible(manifest.coreApi);
}
