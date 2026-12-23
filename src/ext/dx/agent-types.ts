import type { ExtraFieldDef, ExtraFieldsSetting } from "@/lib/extra-fields";
import { getExtraFieldsSetting } from "@/lib/extra-fields-server";
import { enabledCompatibleManifests, oncePerRequest } from "./enabled-manifests";
import { parseManifest } from "./manifest";
import type { DeclarativeContentType, DeclarativeManifest, DeclarativePublicRoute } from "./manifest";
import { allowedPublicRoutes, submissionTypeNames } from "./submission";

// AI 工具眼中的一個內容型別:欄位、是不是收件匣、後台與前台的網址。啟用中的宣告式插件才有。
// 不跨請求記住(同 listDeclarativeAgentTools 的理由):剛裝好的插件下一次呼叫就要用得到。

export interface AgentContentType {
  /** "<extId>.<typeName>" */
  typeKey: string;
  extId: string;
  ct: DeclarativeContentType;
  /** 收件匣:別人寄來的訊息,工具只讀、不改。 */
  isSubmission: boolean;
  extraFields: readonly ExtraFieldDef[];
  /** 後台編輯頁的路徑(不含 ?id=);沒有後台頁或收件匣是 null。 */
  editPath: string | null;
}

/** 訪客與搜尋結果會看到、空著就少一塊的欄位。只認這幾個常見的名字,其他欄位空著可能是故意的。 */
export const EXPECTED_FIELDS: ReadonlySet<string> = new Set([
  "summary", "excerpt", "description", "cover", "image", "thumbnail", "seoDescription", "metaDescription",
]);

/** 這個型別在後台的編輯頁(規則同 interpret.tsx 的 buildAdminPages:第一個指到它的 adminPage)。 */
export function adminEditPath(manifest: DeclarativeManifest, typeName: string): string | null {
  const page = (manifest.adminPages ?? []).find((p) => p.contentType === typeName);
  return page ? `/admin/ext/${manifest.id}${page.slug ? `/${page.slug}` : ""}/edit` : null;
}

export function manifestTypes(
  manifest: DeclarativeManifest,
  extraFields: ExtraFieldsSetting = {},
): AgentContentType[] {
  const submissions = submissionTypeNames(manifest);
  return (manifest.contentTypes ?? []).map((ct) => {
    const typeKey = `${manifest.id}.${ct.name}`;
    const isSubmission = submissions.has(ct.name);
    return {
      typeKey,
      extId: manifest.id,
      ct,
      isSubmission,
      // 只認自己的 key(同 getExtraFieldDefs:型別名不能摸到原型鏈上)。
      extraFields: Object.prototype.hasOwnProperty.call(extraFields, typeKey) ? extraFields[typeKey]! : [],
      editPath: isSubmission ? null : adminEditPath(manifest, ct.name),
    };
  });
}

/**
 * 啟用中的宣告式 manifest。壞掉的列跳過(loader 已在別處記錄)。給 id 就只讀那一個。
 *
 * 同一個請求裡只讀、只驗證一次:核可一項變更會問好幾次「這是什麼型別」。這個請求自己裝了或停用了插件,
 * invalidateExtRuntimeMemo 會把記住的丟掉(forgetEnabledManifests),下一次呼叫就看得到。
 */
export function enabledManifests(extId?: string): Promise<DeclarativeManifest[]> {
  return oncePerRequest(extId ?? "", () => readManifests(extId));
}

async function readManifests(extId?: string): Promise<DeclarativeManifest[]> {
  const rows = await enabledCompatibleManifests(extId);
  return rows.flatMap((row) => {
    try {
      const parsed = parseManifest(JSON.parse(row.manifest));
      return parsed.ok && parsed.manifest ? [parsed.manifest] : [];
    } catch {
      return [];
    }
  });
}

/** 全部內容型別,照型別名排(分頁的游標靠這個順序)。 */
export async function listAgentTypes(): Promise<AgentContentType[]> {
  const [manifests, extraFields] = await Promise.all([enabledManifests(), getExtraFieldsSetting()]);
  return manifests
    .flatMap((manifest) => manifestTypes(manifest, extraFields))
    .sort((a, b) => (a.typeKey < b.typeKey ? -1 : 1));
}

/** 一個型別;沒有這個型別(或插件停用)是 null。 */
export async function findAgentType(typeKey: string): Promise<AgentContentType | null> {
  const extId = typeKey.slice(0, Math.max(0, typeKey.indexOf(".")));
  if (!extId) return null;
  const [manifests, extraFields] = await Promise.all([enabledManifests(extId), getExtraFieldsSetting()]);
  return manifests.flatMap((manifest) => manifestTypes(manifest, extraFields)).find((t) => t.typeKey === typeKey) ?? null;
}

/** 這份 manifest 真的會生成的前台路由,照比對的順序(收件匣的不生成)。 */
export function publicRoutesOf(manifest: DeclarativeManifest): DeclarativePublicRoute[] {
  return allowedPublicRoutes(manifest, manifest.publicRoutes ?? []);
}
