"use client";

import dynamic from "next/dynamic";
import { useEffect } from "react";

// 公開頁不載入後台的編輯器與表格。
//
// 根 layout 讀設定 → loader → interpret.tsx,而 interpret 同時產生後台與公開的畫面。Next 把伺服器進入點
// 碰得到的每一個 "use client" 模組都排進那個進入點要載入的 JS(伺服器端的 `import()` 也一樣),所以直接
// import 這些元件,每一個公開頁都得先下載整個內容編輯表單、收件匣與表格。next/dynamic 寫在 "use client"
// 檔裡時,元件各自成一塊,真的畫到它的頁面才載入;伺服器照樣把它們畫進 HTML。
//
// 規則:server component 的 view 要用下面這些元件,從這裡 import。新增一個大的 client 元件時也加在這裡。
// scripts/public-page-graph.test.ts 守著這件事。

const loaders = {
  form: () => import("./AdminFormSurface"),
  schedule: () => import("./PublishScheduleControl"),
  // AdminFormSurface 裡的欄位元件自己也分塊(../fields/index.ts)。
  fields: () => import("../fields").then((m) => Promise.all(Object.values(m.fieldLoaders).map((load) => load()))),
  publicForm: () => import("./FormView"),
  revisions: () => import("./RevisionHistory"),
  inbox: () => import("./InboxTable"),
  table: () => import("./collection/CollectionTable"),
  grid: () => import("./collection/CollectionGrid"),
  toolbar: () => import("./collection/CollectionToolbar"),
  pagination: () => import("./collection/CollectionPagination"),
  header: () => import("./collection/CollectionHeader"),
  relation: () => import("./collection/RelationCell"),
  duplicate: () => import("./DuplicateButton"),
  check: () => import("./PublishCheck"),
  trash: () => import("./TrashTable"),
  preview: () => import("./PreviewBar"),
  status: () => import("./StatusBadge"),
  list: () => import("@/components/ui/stacked-list"),
};

export const AdminFormSurface = dynamic(() => loaders.form().then((m) => m.AdminFormSurface));
export const FormView = dynamic(() => loaders.publicForm().then((m) => m.FormView));
export const RevisionHistory = dynamic(() => loaders.revisions().then((m) => m.RevisionHistory));
export const InboxTable = dynamic(() => loaders.inbox().then((m) => m.InboxTable));
export const CollectionTable = dynamic(() => loaders.table().then((m) => m.CollectionTable));
export const CollectionGrid = dynamic(() => loaders.grid().then((m) => m.CollectionGrid));
export const CollectionToolbar = dynamic(() => loaders.toolbar().then((m) => m.CollectionToolbar));
export const CollectionPagination = dynamic(() => loaders.pagination().then((m) => m.CollectionPagination));
export const CollectionHeader = dynamic(() => loaders.header().then((m) => m.CollectionHeader));
export const RelationCell = dynamic(() => loaders.relation().then((m) => m.RelationCell));
export const DuplicateButton = dynamic(() => loaders.duplicate().then((m) => m.DuplicateButton));
export const TrashTable = dynamic(() => loaders.trash().then((m) => m.TrashTable));
export const TrashLink = dynamic(() => loaders.trash().then((m) => m.TrashLink));
export const PreviewBar = dynamic(() => loaders.preview().then((m) => m.PreviewBar));
export const StatusBadge = dynamic(() => loaders.status().then((m) => m.StatusBadge));
export const StackedList = dynamic(() => loaders.list().then((m) => m.StackedList));
export const StackedListItem = dynamic(() => loaders.list().then((m) => m.StackedListItem));

/**
 * 後台外框掛載後、瀏覽器閒下來時先把這些元件載好:之後在後台換頁到列表或編輯表單,畫面跟以前一樣一次
 * 出現,不會先空一塊。
 */
export function PreloadAdminViews() {
  useEffect(() => {
    const load = () => void Promise.allSettled(Object.values(loaders).map((loader) => loader()));
    // Safari 沒有 requestIdleCallback。
    if (typeof window.requestIdleCallback !== "function") {
      const timer = setTimeout(load, 1000);
      return () => clearTimeout(timer);
    }
    const handle = window.requestIdleCallback(load, { timeout: 3000 });
    return () => window.cancelIdleCallback(handle);
  }, []);
  return null;
}
