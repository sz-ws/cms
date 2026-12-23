import { guardAdminPage } from "@/lib/access-guards";
import { db } from "@/lib/db";
import {
  extensions as extTable,
  declarativeExtensions as dxTable,
  declarativePrevious,
} from "@/lib/schema";
import { getExtRuntime } from "@/ext/loader";
import { pendingCodeUpgrades } from "@/ext/manager";
import { parseManifest } from "@/ext/dx/manifest";
import { webhookTargets } from "@/ext/dx/webhook-targets";
import { installedScriptsState } from "@/ext/dx/scripts-compiled";
import { getLocale, getMessages } from "@/lib/i18n/server";
import { resolveLocalizedString } from "@/lib/i18n/localized";
import {
  ExtensionsManager,
  type ExtensionRow,
} from "./ExtensionsManager";
import { isBaseManaged } from "@/ext/builtin-declaratives";
import { byId, listInstalledPlugins, type InstalledPluginInfo } from "@/ext/installed-plugins";
import { unmetRequirements } from "@/ext/plugin-ref";
import type { Locale } from "@/lib/i18n";

export const dynamic = "force-dynamic";

// 05 §2 / core-v2 §3.3:列出 code registry(rt.all)+ declarative_extensions 列。
// 每列 name/version/description/狀態 Badge + Enable/Disable(declarative 標「Declarative」badge)。
// Phase E §5: guardAdminPage() mirrors admin/media/page.tsx — installing/
// enabling/disabling extensions is admin-only, not just any authenticated
// (editor) session.
export default async function ExtensionsPage() {
  await guardAdminPage();

  const locale = await getLocale();
  const m = getMessages(locale);
  const rt = await getExtRuntime();

  // DB 中的 code extensions 列:判定 enabled(=1)與 installed(存在列)。
  const dbRows = await db().select().from(extTable);
  const enabledIds = new Set(
    dbRows.filter((r) => r.enabled === 1).map((r) => r.id),
  );
  const installedIds = new Set(dbRows.map((r) => r.id));
  // 1.45.0:部署了新版、還沒套用的(migration 沒跑或版號沒更新)。
  const upgrades = await pendingCodeUpgrades(dbRows);
  // 1.50.0:每個插件需要、但沒裝或停用的插件(列表上標出來)。
  const plugins = await listInstalledPlugins(rt.all);
  const needsOf = missingRequirements(plugins, locale);

  // §1 #1/#2:name/description 可為 LocalizedString;此 server 頁以 getLocale() resolve
  // 成純字串後才進 ExtensionsManager(client DTO,ExtensionRow.name/description 為 string)。
  const codeRows: ExtensionRow[] = rt.all.map((e) => ({
    id: e.id,
    name: resolveLocalizedString(e.name, locale) ?? e.id,
    version: e.version,
    description: resolveLocalizedString(e.description, locale),
    // 1.74.0:代理商那一層與站台自己那一層(Extension.layer)編進來就生效,不看 extensions 表。
    enabled: enabledIds.has(e.id) || Boolean(e.layer),
    installed: installedIds.has(e.id) || Boolean(e.layer),
    kind: "code",
    layer: e.layer ?? null,
    issue: enabledIds.has(e.id) || e.layer ? (rt.unavailableById.get(e.id) ?? null) : null,
    upgrade: upgrades.get(e.id) ?? null,
    needs: needsOf("code", e.id),
  }));

  // declarative extensions:name/description 取自 manifest(驗證後)。
  // 1.49.0:底座管的(商品目錄)不列 —— 它沒有版本、不能在這裡啟停,開關在商店設定。
  const dxDbRows = await db().select().from(dxTable);
  const previousById = new Map(
    (await db().select({ id: declarativePrevious.id, version: declarativePrevious.version }).from(declarativePrevious)).map(
      (r) => [r.id, r.version],
    ),
  );
  const dxRows: ExtensionRow[] = await Promise.all(
    dxDbRows.filter((r) => !isBaseManaged(r.id, r.source)).map(async (r) => {
      const parsed = parseManifest(safeJson(r.manifest));
      const dm = parsed.manifest;
      return {
        id: r.id,
        name: resolveLocalizedString(dm?.name, locale) ?? r.id,
        version: r.version,
        description: resolveLocalizedString(dm?.description, locale),
        enabled: r.enabled === 1,
        installed: true,
        kind: "declarative" as const,
        issue: r.enabled === 1 ? (rt.unavailableById.get(r.id) ?? null) : null,
        // 1.48.0 執行中 / 已停用;1.51.0 起多一個「已編進網站」。
        scripts: await installedScriptsState(r.id, dm, r.scriptsApproval),
        webhooks: webhookTargets(dm),
        needs: needsOf("declarative", r.id),
        previousVersion: previousById.get(r.id) ?? null,
      };
    }),
  );

  const rows = [...codeRows, ...dxRows];

  return (
    <div className="flex flex-col gap-6">
      {/* 頁首語彙對齊 users/media/settings:22px h1 + 13px 副標(捨舊 PageTitle)。 */}
      <div className="flex flex-col gap-1.5">
        <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-ink/90">
          {m["extensions.title"]}
        </h1>
        <p className="text-[13px] leading-relaxed text-ink/40">
          {m["extensions.subtitle"]}
        </p>
      </div>
      <ExtensionsManager extensions={rows} />
    </div>
  );
}

/**
 * 1.50.0:插件 → 它需要、但沒裝(或停用、或同 id 是別的插件)的插件。名稱取已安裝的
 * 那一個;沒裝或裝錯的只有 id 可以給。
 */
function missingRequirements(plugins: InstalledPluginInfo[], locale: Locale) {
  const installed = byId(plugins);
  return (kind: InstalledPluginInfo["kind"], id: string): ExtensionRow["needs"] => {
    const self = plugins.find((p) => p.kind === kind && p.id === id);
    const unmet = unmetRequirements(self?.requires, installed);
    if (unmet.length === 0) return undefined;
    return unmet.map((u) => {
      const plugin = u.state === "disabled" ? installed.get(u.id) : undefined;
      return {
        id: u.id,
        name: (plugin && resolveLocalizedString(plugin.name, locale)) || u.id,
        state: u.state,
      };
    });
  };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
