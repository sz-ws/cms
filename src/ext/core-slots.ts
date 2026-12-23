import type { AdminMenuItem, AdminNavSection } from "./admin-menu";
import type { CollectionViewProps } from "./dx/views/CollectionView";
import type { FormViewPageProps } from "./dx/views/FormViewPage";
import type { ContentEntry } from "./capabilities";
import type { PublicFrameProps, PublicMetadataStep, PublicViewportStep } from "./public-pages";
import type { ResolvedStatusSets } from "./record-status";
import { defineSlot, defineValueSlot, type ViewSlot } from "./slots";

// 本體自己宣告的插槽(機制見 slots.ts)。插件宣告的插槽放在插件自己的資料夾裡。
// 另外三個本體的插槽連同它們的讀法各放一個檔:account-entries.ts 的 AccountEntries(「我的帳戶」裡各插件的項目)、
// after-sign-in.ts 的 AfterSignIn(登入後插件要會員先走的一步,1.76.0)、
// admin-attention.ts 的 AdminAttention(後台哪一頁現在有事在等人處理,側欄在那一頁旁邊畫一個點,1.77.0)。

/**
 * 後台側欄的分區(預設五區:workspace、content、commerce、shop、system)。填的人可以改名、加區、
 * 排序、決定收合方式;項目再用 AdminSidebarItems 的 `section` 指過去。輸出經 normalizeAdminSections
 * 收斂(ext/admin-menu.ts)。
 */
export const AdminSidebarSections = defineValueSlot<AdminNavSection[]>("admin.sidebar.sections");

/** 後台側欄的項目:固定項加上每個啟用中插件的後台頁。填的人可以增刪、改名、換分區、排序。 */
export const AdminSidebarItems = defineValueSlot<AdminMenuItem[]>("admin.sidebar.items");

/**
 * 後台的狀態組(`<extId>:<setId>` → 狀態 → 名稱、色調、說明)。填的人可以改名(label)或補說明
 * (addon);系統狀態本身不變,只影響後台怎麼講。輸出經 normalizeStatusSets 收斂(ext/record-status.ts)。
 */
export const AdminStatusSets = defineValueSlot<ResolvedStatusSets>("admin.status-sets");

/**
 * sitemap 另外要列的公開網址(1.75.0)。內容型別的頁面與它們的列表頁、首頁,核心自己會列;站台或插件自己寫的頁面
 * (核心不知道它們存在)從這裡報。一項是一個站內路徑,或回傳幾個路徑的函式(那一頁在不在要查設定才知道時用;
 * 函式丟錯就當作它沒有報)。只收站內路徑,重複的只列一次(ext/dx/seo-cache.ts)。
 */
export type SitemapSource = string | (() => readonly string[] | Promise<readonly string[]>);
export const SitemapPaths = defineValueSlot<SitemapSource[]>("seo.sitemap.paths");

/**
 * 後台優惠碼表單(commerce-kit 的 PromosAdmin)裡,核心欄位之後、「啟用」之前的位置(1.76.0)。預設什麼都沒有;別的插件在這裡
 * 多放一格跟這個優惠碼有關的欄位(例如把代碼指定給某個人)。
 *
 * 這個位置在 client 元件裡:畫優惠碼頁的那一方(伺服器元件)先 `await slotParts(AdminPromoFormFields, {})`,當作
 * PromosAdmin 的 formFields 傳進去。填的元件是 client 元件,用 commerce-kit/promo-form.tsx 的 usePromoForm() 知道
 * 表單上是哪個代碼,並登記「這個代碼存好之後要一起做的事」。
 */
export const AdminPromoFormFields = defineSlot("admin.promo-form.fields");

// ---- 後台的內容頁:每個內容型別各有一個插槽 ----
// key 是完整的型別代號 `<extId>.<type>`(例如 "catalog.product")。預設內容是泛用的列表或編輯頁
// (或 overrides.ts 登記的整頁替換);別的插件在它前後加一塊(例如商品列表上方的缺貨提醒、
// 商品編輯頁下方的庫存),不必把整頁換掉。填的元件拿到的 props 跟那一頁一樣。

/** 後台某個內容型別的列表頁。 */
export function adminCollectionSlot(contentType: string): ViewSlot<CollectionViewProps> {
  return defineSlot<CollectionViewProps>(`admin.collection.${contentType}`);
}

/** 後台某個內容型別的新增／編輯頁。props.entryId:編輯中的那一筆,新增時沒有。 */
export function adminFormSlot(contentType: string): ViewSlot<FormViewPageProps> {
  return defineSlot<FormViewPageProps>(`admin.form.${contentType}`);
}

// ---- 公開頁(2.x;怎麼用見 src/ext/META.md「A site supplies its own public pages」與 ext/public-pages.ts) ----

/**
 * 每一頁的 metadata 最後流過的步驟(PublicMetadataStep)。route 自己的 metadata 先算,再照填的先後一步一步改:
 * 站台的標題後綴、分享圖、不收錄某些網址…。預設沒有步驟 = metadata 就是 route 給的(沒給就什麼都不加)。
 * 一定要 append:`fill(PublicMetadata, (steps) => [...steps, myStep])`。
 */
export const PublicMetadata = defineValueSlot<PublicMetadataStep[]>("public.metadata");

/** 每一頁的 viewport(themeColor、colorScheme…),規矩同 PublicMetadata。預設沒有步驟。 */
export const PublicViewport = defineValueSlot<PublicViewportStep[]>("public.viewport");

/**
 * 公開頁的外框,由 (public)/layout.tsx 畫:換頁時不重新掛載。props:{ notice, children }(layout 不知道網址;
 * 照網址換樣子的外框在 client 元件裡用 usePathname(),見 src/ext/META.md)。預設是公告列 + filter:publicHeader +
 * 內容 + filter:publicFooter + filter:publicWidgets。換掉(replace)的話整個外框由填的元件畫,公告放不放、放哪裡
 * 也由它決定;filter:publicWidgets 的浮層照樣由核心畫在外框後面。包起來(wrap)的拿到的 children 是預設的外框。
 */
export const PublicFrame = defineSlot<PublicFrameProps>("public.frame");

/** 404 的內容((public)/not-found.tsx,在外框裡)。預設是核心的 404:大字 404、一句話、回首頁。 */
export const PublicNotFound = defineSlot("public.not-found");

export interface PublicDetailFieldProps {
  /** 這一頁已經讀好的那一筆(草稿預覽時可能是草稿,看 status)。client 元件不要整筆往下傳。 */
  entry: ContentEntry;
  /** 欄位的 key(例如 "price")。 */
  field: string;
}

/**
 * 泛用公開詳情頁(DetailView)的每一個欄位,一個內容型別一個插槽(2.4.0)。預設內容是那一欄的值;別的插件在某一欄
 * 前後加東西,例如商店在商品的價格底下放「加入購物車」。填的元件每一欄都會被叫到,看 `field` 決定畫不畫;沒有值、
 * 不顯示的欄位不會叫到。
 *
 * 只有泛用頁有:站台用 overrideRegistry 或自己的 publicRoutes 換掉那一頁時,核心不放這個插槽,加上去的東西不會和
 * 站台自己的重複。自己的頁面裡畫 <DetailView {...props} /> 也一樣沒有,要的話自己給 fieldSlot。
 * 這一頁存起來給每個訪客:填的元件不能讀 cookies、不能照訪客換內容。
 */
export function publicDetailFieldSlot(contentType: string): ViewSlot<PublicDetailFieldProps> {
  return defineSlot<PublicDetailFieldProps>(`public.detail-field.${contentType}`);
}

/**
 * 後台儀表板(/admin)整頁。預設是核心的儀表板(插件卡片、各類型卡片、近期活動、洞察)。站台換掉(replace)
 * 的話整頁由填的元件畫,核心不再查儀表板的資料;沒有儀表板權限的角色照舊先被送到它打得開的頁(guardDashboard)。
 * 填的元件自己決定顯示什麼,連結的頁面照舊各自檢查權限。前面、後面、包起來(before / after / wrap)在換掉時才生效。
 */
export const AdminDashboard = defineSlot("admin.dashboard");
