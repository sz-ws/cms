"use client";

import { useState, type ComponentType } from "react";
import { getAdminFormLayout } from "../layout-registry";
import { FormView, type AdminFormViewProps } from "./FormView";
import type { DeclarativeContentType } from "../manifest";
import type { StoredEntry } from "../edit-conflict";

// Client surface that decides between a fixed-entry layout.tsx (registered
// at module load) and the generic FormView baseline.
//
// The layout registry is populated synchronously at module-load time (each
// extension's layout.tsx calls registerAdminFormLayout when its module is
// evaluated). By the time this component renders, the registry is already
// populated — so we do a plain synchronous Map lookup, no hooks needed.
//
// Missing layout → generic FormView (auto2col / single / manual via
// contentType.layout).

export interface AdminFormSurfaceProps extends AdminFormViewProps {
  contentType?: DeclarativeContentType;
}

function storedEntry(props: AdminFormSurfaceProps): StoredEntry {
  return {
    data: props.initialData ?? {},
    status: props.initialStatus ?? "draft",
    publishAt: props.initialPublishAt ?? null,
    updatedAt: props.initialUpdatedAt,
    changedBy: null,
  };
}

/**
 * 表單的初始值只在掛載時讀一次,所以「換一份內容」= 換 key 重新掛載。兩種時候會換:
 *   · 頁面重新整理帶來比較新的一份(在版本紀錄按了還原),而表單沒有未存的內容。以前表單
 *     留著舊的,下一次存檔就把剛還原的蓋回去。
 *   · 使用者在衝突時選了「改用新版本」。
 * 有未存的內容就不動,只告訴表單有比較新的(editing.newer)。
 */
function useStoredEntry(props: AdminFormSurfaceProps) {
  const [entry, setEntry] = useState(() => storedEntry(props));
  const [version, setVersion] = useState(props.initialUpdatedAt);
  /** null = 表單沒有回報過:插件自己的版面不認得這套,照舊只吃 props,不替它重新掛載。 */
  const [dirty, setDirty] = useState<boolean | null>(null);
  const [generation, setGeneration] = useState(0);

  const incoming = props.initialUpdatedAt;
  const isNewer = incoming !== undefined && version !== undefined && incoming > version;

  function load(next: StoredEntry) {
    setEntry(next);
    setVersion(next.updatedAt);
    setDirty(false);
    setGeneration((g) => g + 1);
  }
  if (isNewer && dirty === false) load(storedEntry(props));

  const editing = {
    reportDirty: setDirty,
    reportSaved: setVersion,
    newer: isNewer && dirty ? storedEntry(props) : null,
    loadNewer: load,
  };
  return { shown: dirty === null ? storedEntry(props) : entry, generation, editing };
}

export function AdminFormSurface(given: AdminFormSurfaceProps) {
  const { shown, generation, editing } = useStoredEntry(given);
  const props: AdminFormSurfaceProps = {
    ...given,
    initialData: shown.data,
    initialStatus: shown.status,
    initialPublishAt: shown.publishAt,
    initialUpdatedAt: shown.updatedAt,
    editing,
  };
  const layout = getAdminFormLayout(props.extId);

  if (layout) {
    const Layout = layout as unknown as ComponentType<AdminFormViewProps>;
    return <Layout key={generation} {...props} />;
  }

  return (
    <FormView
      key={generation}
      extId={props.extId}
      typeName={props.typeName}
      fields={props.fields}
      slugField={props.slugField}
      mode={props.mode}
      backHref={props.backHref}
      initialId={props.initialId}
      initialData={props.initialData}
      initialStatus={props.initialStatus}
      initialPublishAt={props.initialPublishAt}
      layout={props.contentType?.layout}
      locale={props.locale}
      readOnly={props.readOnly}
      extraFields={props.extraFields}
      initialUpdatedAt={props.initialUpdatedAt}
      viewerId={props.viewerId}
      editing={props.editing}
    />
  );
}
