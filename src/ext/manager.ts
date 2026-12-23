import { getDB } from "@/lib/cf";
import {
  ExtensionLifecycleConflict,
  NO_GUARD,
  assertCanUninstall,
  assertCodeDependencies,
  assertNotLayer,
  noDeclarativeDependents,
  requiredPluginsEnabled,
  writeCodeEnabled,
  writeCodeDisabled,
  type WriteGuard,
} from "./code-lifecycle";
import { and, eq, like, notLike, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { db } from "@/lib/db";
import { purgeExtensionTrash } from "@/lib/content-trash";
import { removeExtensionIndex } from "@/lib/search";
import {
  extensions,
  extMigrations,
  settings,
  heartbeats,
  userFields,
  declarativeExtensions,
  declarativePrevious,
  contents,
} from "@/lib/schema";
import { registry } from "@/../extensions/registry";
import { invalidateSettingsCache } from "@/lib/settings";
import { SETTINGS_REMOVED_SQL } from "@/lib/stamps";
import { getExtRuntime, invalidateExtRuntimeMemo } from "./loader";
import { wrote } from "@/lib/visitor-facing";
import { CORE_API_VERSION } from "./version";
import { satisfies } from "./semver";
import type { Extension, ExtMigration } from "./types";
import { CODE_SIGNATURE_KEY } from "./code-signature";
import { buildInstallRevisionClaim, installRevisionClaimId } from "./dx/declarative-migrate";
import { byId, listInstalledPlugins } from "./installed-plugins";
import { requiredBy, unmetRequirements, type PluginRequirement } from "./plugin-ref";
import { parseManifest } from "./dx/manifest";
import { getLocale } from "@/lib/i18n/server";
import { resolveLocalizedString } from "@/lib/i18n/localized";

// 03 §5:Manager — 啟用/停用/migrations。

export class ExtNotFound extends Error {
  constructor(extId: string) {
    super(`extension not found: ${extId}`);
  }
}

/** core-v2 §1:coreApi range 不相容 CORE_API_VERSION 時拒絕啟用。 */
export class CoreApiIncompatible extends Error {
  constructor(extId: string, range: string) {
    super(
      `extension "${extId}" requires coreApi "${range}" but core is ${CORE_API_VERSION}`,
    );
  }
}

function findManifest(extId: string): Extension {
  const ext = registry.find((e) => e.id === extId);
  if (!ext) throw new ExtNotFound(extId);
  return ext;
}

// ---- 1.45.0:啟用／套用更新的進度 ----
//
// 啟用一個 code extension 是四步:檢查相容與相依 → 套用還沒跑過的 migration → 寫入新設定
// 的預設值 → 記錄版本並通知其他插件。以前 API 全部做完才回一個 200,後台只能轉圈等。
// 現在四步各自是一個函式(enableStep*),後台一步打一次 API(api/extensions/[extId] 的
// action "enable-step"),畫面照實顯示走到哪一步、卡在哪一步。每一步都是完整的一個請求,
// D1、快取失效(publicContentChanged)都在請求裡做完 —— 不用串流,也就沒有「回應送出後才執行」的問題。
//
// 已啟用的 extension 再跑一次 = 套用更新:已套用的 migration 會跳過、已存在的設定不覆寫,
// 所以中途失敗後重按一次是安全的。

export type EnableStepId = "check" | "migrate" | "settings" | "record";

export interface EnableStepEvent {
  step: EnableStepId;
  status: "running" | "done" | "skipped";
  /** migrate:正在套用／套用完的 migration id(每個 migration 各一組 running/done)。 */
  migration?: string;
  /** settings:這次新寫入幾個預設值。 */
  count?: number;
}

export type EnableProgress = (event: EnableStepEvent) => void;

/** 已啟用、但程式碼版本與資料庫紀錄不同,或有 migration 還沒套用的 code extension。 */
export interface PendingUpgrade {
  /** 資料庫記錄的版本(上次啟用時的版本)。 */
  from: string;
  /** 目前程式碼裡的版本。 */
  to: string;
  /** 還沒套用的 migration id,依宣告順序。 */
  migrations: string[];
}

/**
 * 1.45.0:列出待套用的更新。code extension 是編進程式碼的,部署新版後資料庫還停在舊版;
 * migration 只在 enable 時跑,所以要有人按「套用更新」(= 再 enable 一次)。
 */
export async function pendingCodeUpgrades(
  /** 呼叫端已經讀過 extensions 表就傳進來(省一次查詢)。 */
  known?: readonly { id: string; enabled: number; version: string }[],
): Promise<Map<string, PendingUpgrade>> {
  const [rows, applied] = await Promise.all([
    known ?? db().select({ id: extensions.id, enabled: extensions.enabled, version: extensions.version }).from(extensions),
    db().select({ id: extMigrations.id }).from(extMigrations),
  ]);
  const appliedIds = new Set(applied.map((r) => r.id));
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const out = new Map<string, PendingUpgrade>();
  for (const ext of registry) {
    const row = rowById.get(ext.id);
    const enabled = row?.enabled === 1;
    // 1.74.0:網站本身的一層(Extension.layer)不看 extensions 表就在跑,所以沒有列也要看它的 migration。
    if (!enabled && !ext.layer) continue;
    const migrations = (ext.migrations ?? [])
      .map((m) => m.id)
      .filter((id) => !appliedIds.has(`${ext.id}:${id}`));
    // 層沒有「啟用」這一步,表裡記的版號只是上次套用時的;只有還有 migration 沒跑才需要人按。
    const versionBehind = !ext.layer && row !== undefined && row.version !== ext.version;
    if (migrations.length === 0 && !versionBehind) continue;
    out.set(ext.id, { from: row?.version ?? ext.version, to: ext.version, migrations });
  }
  return out;
}

/** migration sql 以 ";" 切分,忽略空白 statement(03 §1:statement 內不得出現字面值分號)。 */
function splitStatements(sqlText: string): string[] {
  return sqlText
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** 還沒套用的 migration id(<extId>:<migId> 不在 ext_migrations 裡),依宣告順序。 */
async function pendingMigrationIds(extId: string, migs: ExtMigration[]): Promise<string[]> {
  const applied = await db()
    .select({ id: extMigrations.id })
    .from(extMigrations)
    .where(eq(extMigrations.extId, extId));
  const appliedIds = new Set(applied.map((r) => r.id));
  return migs.filter((mig) => !appliedIds.has(`${extId}:${mig.id}`)).map((mig) => mig.id);
}

/**
 * 套用一個 migration(原子性,03 §5 步驟 2):sql 以 ";" 切分,連同「寫入 ext_migrations
 * 記錄」的 INSERT 一起組成一個 db.batch([...]) —— D1 batch 具交易語意,任一失敗整批 rollback。
 * 已套用過回 "skipped"。
 */
async function applyMigration(extId: string, mig: ExtMigration): Promise<"applied" | "skipped"> {
  const migKey = `${extId}:${mig.id}`;
  const done = await db()
    .select({ id: extMigrations.id })
    .from(extMigrations)
    .where(eq(extMigrations.id, migKey));
  if (done.length > 0) return "skipped";
  const items: BatchItem<"sqlite">[] = splitStatements(mig.sql).map((stmt) =>
    db().run(sql.raw(stmt)),
  );
  items.push(db().insert(extMigrations).values({ id: migKey, extId, appliedAt: Date.now() }));
  try {
    // batch 需要非空 tuple 型別。
    await db().batch(items as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  } catch (e) {
    // 幾個 isolate 同時套用同一個 migration 時,晚到的那一批會因主鍵衝突或 DDL 已存在而整批
    // rollback;紀錄已經在了就代表別的 isolate 套用完了。
    const raced = await db()
      .select({ id: extMigrations.id })
      .from(extMigrations)
      .where(eq(extMigrations.id, migKey));
    if (raced.length > 0) return "skipped";
    throw e;
  }
  return "applied";
}

// ---- 啟用的四步(1.45.0 起各自獨立,後台一步打一次 API;enableExtension 依序全跑)----

/** 1. 相容性與相依檢查;回傳還沒套用的 migration(後台據此列出要跑哪些)。 */
export async function enableStepCheck(extId: string): Promise<{ migrations: string[] }> {
  const ext = findManifest(extId);
  // core-v2 §1:coreApi 相容性檢查,不相容 → 拒絕(訊息可於 /admin/extensions 呈現)。
  if (!satisfies(CORE_API_VERSION, ext.coreApi)) {
    throw new CoreApiIncompatible(extId, ext.coreApi);
  }
  await assertCodeDependencies(getDB(), ext, registry);
  return { migrations: await pendingMigrationIds(extId, ext.migrations ?? []) };
}

/** 2. 套用一個 migration。id 必須是這個 extension 宣告過的。 */
export async function enableStepMigrate(
  extId: string,
  migrationId: string,
): Promise<"applied" | "skipped"> {
  const ext = findManifest(extId);
  const mig = (ext.migrations ?? []).find((m) => m.id === migrationId);
  if (!mig) throw new ExtNotFound(`${extId}:${migrationId}`);
  return applyMigration(extId, mig);
}

/** 3. 寫入預設 settings:settings 表還沒有的 ext.<extId>.<key> 才寫。回傳新寫入幾個。 */
export async function enableStepSettings(extId: string): Promise<number> {
  const ext = findManifest(extId);
  const now = Date.now();
  const existing = new Set(
    (
      await db()
        .select({ key: settings.key })
        .from(settings)
        .where(like(settings.key, `ext.${extId}.%`))
    ).map((r) => r.key),
  );
  let added = 0;
  for (const field of ext.settings ?? []) {
    const key = `ext.${extId}.${field.key}`;
    if (existing.has(key)) continue;
    await db()
      .insert(settings)
      .values({ key, value: JSON.stringify(field.default), updatedAt: now })
      .onConflictDoNothing({ target: settings.key });
    added += 1;
  }
  // 寫了預設 settings,失效 isolate settings 快取(同 isolate 立即生效)。
  if (added > 0) invalidateSettingsCache();
  return added;
}

/** 4. 記錄啟用與版本,失效快取,通知其他 extension。 */
export async function enableStepRecord(extId: string): Promise<void> {
  const ext = findManifest(extId);
  // upsert extensions 表:enabled=1, version, updated_at=now(首次同時填 installed_at)。
  // 硬規則:ON CONFLICT DO UPDATE 的 SET 子句不得包含 installed_at。
  await writeCodeEnabled(getDB(), ext, registry, Date.now());

  // memo 主動失效(belt-and-braces;跨 isolate 靠 stamp)。
  invalidateExtRuntimeMemo();
  invalidateSettingsCache();

  // hooks.doAction("ext:enabled", extId)
  // 已知行為(03 §5):此 HookBus 是「更新前」建好的(per-request cache),
  // 剛啟用的 extension 收不到自己的 ext:enabled;其他原本 enabled 的收得到。
  const rt = await getExtRuntime();
  await rt.hooks.doAction("ext:enabled", extId);
  // 2.0:存起來的公開頁全部重算。放在最後:上面的 getExtRuntime 會順便對齊內建插件(有寫入),
  // hook 也可能寫東西,全部寫完才通知,重算出來的頁面才不會讀到一半的狀態。
  wrote("extension", extId);
}

/**
 * 部署後由 loader 在程式碼簽名(code-signature.ts)變了時呼叫。做的事同「套用更新」:跑還沒跑的
 * migration、補設定預設值、記下新版號;不發 ext:enabled,不讀 runtime(呼叫端正在建 runtime,
 * 讀了會等自己)。一個插件失敗不中斷其他插件,失敗的留在 /admin/extensions 由人重試。
 */
export async function applyPendingCodeUpgrades(): Promise<{ applied: string[]; failed: string[] }> {
  const pending = await pendingCodeUpgrades();
  const applied: string[] = [];
  const failed: string[] = [];
  for (const [extId, upgrade] of pending) {
    try {
      const ext = findManifest(extId);
      if (!satisfies(CORE_API_VERSION, ext.coreApi)) {
        throw new CoreApiIncompatible(extId, ext.coreApi);
      }
      for (const migrationId of upgrade.migrations) {
        const mig = (ext.migrations ?? []).find((m) => m.id === migrationId);
        if (mig) await applyMigration(extId, mig);
      }
      await enableStepSettings(extId);
      // 站台的層沒有 extensions 列,版號不用記(pendingCodeUpgrades 對層只看 migration)。
      if (!ext.layer) await writeCodeEnabled(getDB(), ext, registry, Date.now());
      // 2.0:不通知頁面快取。這裡只在部署後第一次載入時跑(常常就在某個公開頁的渲染裡,Next 不准在
      // 渲染途中失效);而部署換了 build id,存起來的頁面本來就全部作廢(OpenNext 的快取鍵帶 build id)。
      applied.push(extId);
    } catch (e) {
      console.error(`[ext] auto-upgrade of "${extId}" failed`, e);
      failed.push(extId);
    }
  }
  return { applied, failed };
}

/** 記下「這一版程式碼的插件已經套用過」。之後的 isolate 簽名相同就不必再檢查。 */
export async function recordCodeSignature(signature: string): Promise<void> {
  const now = Date.now();
  const value = JSON.stringify(signature);
  await db()
    .insert(settings)
    .values({ key: CODE_SIGNATURE_KEY, value, updatedAt: now })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now } });
  invalidateSettingsCache();
}

/** 一次跑完四步(安裝流程、agent tool 等不需要逐步顯示的呼叫端)。onStep 可旁聽每一步。 */
export async function enableExtension(
  extId: string,
  onStep: EnableProgress = () => {},
): Promise<void> {
  onStep({ step: "check", status: "running" });
  const { migrations } = await enableStepCheck(extId);
  onStep({ step: "check", status: "done" });

  if (migrations.length === 0) onStep({ step: "migrate", status: "skipped" });
  for (const id of migrations) {
    onStep({ step: "migrate", status: "running", migration: id });
    await enableStepMigrate(extId, id);
    onStep({ step: "migrate", status: "done", migration: id });
  }

  onStep({ step: "settings", status: "running" });
  const count = await enableStepSettings(extId);
  onStep({ step: "settings", status: "done", count });

  onStep({ step: "record", status: "running" });
  await enableStepRecord(extId);
  onStep({ step: "record", status: "done" });
}

export async function disableExtension(extId: string): Promise<void> {
  // update enabled=0 → doAction("ext:disabled")。不動資料表、不動 settings。
  const ext = findManifest(extId);
  assertNotLayer(ext, "停用");
  // 1.50.0:需要它的插件(兩種都算)先擋一次、給名稱;writeCodeDisabled 的條件再擋一次競態。
  await assertNotRequired("code", extId);
  await writeCodeDisabled(getDB(), ext, registry, Date.now());

  invalidateExtRuntimeMemo();

  const rt = await getExtRuntime();
  await rt.hooks.doAction("ext:disabled", extId);
  // 2.0:存起來的公開頁全部重算(它的路由、外框、插槽都不能再出現)。寫完、hook 跑完才通知。
  wrote("extension", extId);
}

export async function uninstallExtension(extId: string): Promise<void> {
  const ext = findManifest(extId);
  assertNotLayer(ext, "移除");
  // 1.65.0:先檢查再停用(code-lifecycle.ts),擋下來時插件照原樣。
  await assertCanUninstall(getDB(), ext);

  // 先 disable
  await disableExtension(extId);

  // 執行 ext.uninstall migrations(若有)
  for (const mig of ext.uninstall ?? []) {
    for (const stmt of splitStatements(mig.sql)) {
      await db().run(sql.raw(stmt));
    }
  }

  // 刪除該 ext 的 ext_migrations 記錄、settings 中 ext.<extId>.% 的 keys、extensions 列。
  await db().delete(extMigrations).where(eq(extMigrations.extId, extId));
  await db()
    .delete(settings)
    .where(like(settings.key, `ext.${extId}.%`));
  await db().run(sql.raw(SETTINGS_REMOVED_SQL));
  // 心跳(migrations/0018,如 cron 的 ext.cron.lastTick)以前跟著 settings 一起刪,
  // 搬家後照樣要刪。best-effort:觀測值刪不掉不該讓解除安裝半途失敗。
  try {
    await db()
      .delete(heartbeats)
      .where(like(heartbeats.key, `ext.${extId}.%`));
  } catch (e) {
    console.error("[ext] heartbeat cleanup failed", extId, e);
  }
  // 1.81.0:插件記在會員身上的資料(user_fields 的 `<extId>.*`,src/lib/user-fields.ts)一併刪,插件不用自己寫。
  // 同心跳,best-effort。
  try {
    await db()
      .delete(userFields)
      .where(like(userFields.key, `${extId}.%`));
  } catch (e) {
    console.error("[ext] user fields cleanup failed", extId, e);
  }
  await db().delete(extensions).where(eq(extensions.id, extId));

  // disableExtension 已失效過一次,但其後的 getExtRuntime(fire hook)會用「僅停用」
  // 的狀態回填 memo;此處刪除 row 後需再失效一次。
  invalidateExtRuntimeMemo();
  // 上面刪了 ext.<id>.% 的 settings 列,失效 isolate settings 快取。
  invalidateSettingsCache();
  // 2.0:disableExtension 已經通知過一次;這裡刪掉了它的設定與資料,再通知一次。
  wrote("extension", extId);
}

// ---- declarative extensions(core-v2 §3.2/§3.3)----
// Phase C:僅 enable/disable 現有列(install/uninstall 的完整 registry 流程屬 Phase D)。
// declarative extension 無 DDL、無 migrations,啟停即切 enabled 欄位。

async function findDeclarativeRow(
  extId: string,
): Promise<{ id: string; updatedAt: number } | undefined> {
  const rows = await db()
    .select({
      id: declarativeExtensions.id,
      updatedAt: declarativeExtensions.updatedAt,
    })
    .from(declarativeExtensions)
    .where(eq(declarativeExtensions.id, extId))
    .limit(1);
  return rows[0];
}

/**
 * 切換 enabled。guard(1.50.0)是相依的最後一道檢查:它同時加在 revision claim 與
 * UPDATE 上,在同一個 batch 裡 —— 條件不成立時兩個都不寫。只擋 UPDATE 的話 claim 會
 * 留下來,之後同一個 revision 的每一次寫入都撞主鍵。回傳有沒有寫入。
 */
async function setDeclarativeEnabled(
  extId: string,
  enabled: 0 | 1,
  guard: WriteGuard = NO_GUARD,
): Promise<boolean> {
  const row = await findDeclarativeRow(extId);
  if (!row) throw new ExtNotFound(extId);
  const now = Math.max(Date.now(), row.updatedAt + 1);
  const d1 = getDB();
  const [, update] = await d1.batch([
    d1
      .prepare(`INSERT INTO ext_migrations (id, ext_id, applied_at) SELECT ?, ?, ? WHERE ${guard.sql}`)
      .bind(installRevisionClaimId(extId, row.updatedAt), extId, now, ...guard.binds),
    d1
      .prepare(`UPDATE declarative_extensions SET enabled = ?, updated_at = ? WHERE id = ? AND ${guard.sql}`)
      .bind(enabled, now, extId, ...guard.binds),
  ]);
  return update.meta.changes === 1;
}

// 讀出來的資料說可以、寫入時條件卻不成立:中間有人(另一個分頁)改了相關的插件。
const REQUIRED_JUST_DISABLED = "必要的擴充功能剛被停用，請重新整理後再試一次";
const DEPENDENT_JUST_ENABLED = "有其他擴充功能剛啟用並需要它，請重新整理後再試一次";

/**
 * 1.50.0:停用或移除一個插件之前,啟用中、非選用地需要它的插件要先停用(與程式碼插件
 * 之間本來就有的規則相同,現在宣告式插件也算)。先用讀出來的資料擋,訊息給名稱;
 * 寫入時的條件(noDeclarativeDependents / writeCodeDisabled)再擋一次競態。
 * 回傳這個插件的 identity(寫入條件要用)。
 */
async function assertNotRequired(kind: "code" | "declarative", extId: string): Promise<string | null> {
  const plugins = await listInstalledPlugins(registry);
  const self = plugins.find((p) => p.kind === kind && p.id === extId);
  const identity = self?.identity ?? null;
  const dependents = requiredBy(plugins, { id: extId, identity });
  if (dependents.length === 0) return identity;
  const locale = await getLocale();
  const names = dependents.map((p) => resolveLocalizedString(p.name, locale) ?? p.id);
  throw new ExtensionLifecycleConflict(`這些插件需要它，請先停用：${names.join("、")}`);
}

/**
 * 1.50.0:宣告式插件 manifest.requiresExtensions 裡非選用的插件都要裝好、啟用。
 * 與程式碼插件的 assertCodeDependencies 同一種擋法(ExtensionLifecycleConflict → 409,
 * 訊息原樣顯示在擴充功能頁),但訊息用名稱 —— 已安裝列表上看得到的是名稱不是 id。
 * 回傳必要插件依種類分好的 id,給寫入時的條件(requiredPluginsEnabled)用。
 */
async function assertDeclarativeDependencies(
  extId: string,
): Promise<{ code: string[]; declarative: string[] }> {
  const rows = await db()
    .select({ manifest: declarativeExtensions.manifest })
    .from(declarativeExtensions)
    .where(eq(declarativeExtensions.id, extId))
    .limit(1);
  let requires: PluginRequirement[] = [];
  try {
    requires = parseManifest(JSON.parse(rows[0]?.manifest ?? "null")).manifest?.requiresExtensions ?? [];
  } catch {
    // manifest 讀不到:交給 loader 的健康檢查,這裡不擋啟用。
  }
  const none = { code: [], declarative: [] };
  if (!requires.some((req) => !req.optional)) return none;
  const installed = await listInstalledPlugins(registry);
  const installedById = byId(installed);
  const unmet = unmetRequirements(requires, installedById);
  if (unmet.length === 0) {
    const required = [...new Set(requires.filter((req) => !req.optional).map((req) => req.id))];
    return {
      code: required.filter((id) => installedById.get(id)?.kind === "code"),
      declarative: required.filter((id) => installedById.get(id)?.kind === "declarative"),
    };
  }
  const locale = await getLocale();
  const nameOf = (id: string) =>
    resolveLocalizedString(installed.find((p) => p.id === id)?.name, locale) ?? id;
  // 沒裝(或同 id 是別的插件)只能給 id;停用的插件看得到名稱。
  const toInstall = unmet.filter((u) => u.state !== "disabled").map((u) => u.id);
  const toEnable = unmet.filter((u) => u.state === "disabled").map((u) => nameOf(u.id));
  throw new ExtensionLifecycleConflict(
    [
      toInstall.length > 0 ? `請先安裝必要插件：${toInstall.join("、")}` : null,
      toEnable.length > 0 ? `請先啟用必要插件：${toEnable.join("、")}` : null,
    ]
      .filter(Boolean)
      .join("；"),
  );
}

export async function enableDeclarative(extId: string): Promise<void> {
  const required = await assertDeclarativeDependencies(extId);
  if (!(await setDeclarativeEnabled(extId, 1, requiredPluginsEnabled(required)))) {
    throw new ExtensionLifecycleConflict(REQUIRED_JUST_DISABLED);
  }
  invalidateExtRuntimeMemo();
  const rt = await getExtRuntime();
  await rt.hooks.doAction("ext:enabled", extId);
  // 2.0:存起來的公開頁全部重算(它的公開路由、樣式、script 出現了)。
  wrote("extension", extId);
}

/** 停用,條件是沒有啟用中的插件需要它(先擋一次給名稱,寫入時再擋一次)。 */
async function disableDeclarativeGuarded(extId: string): Promise<void> {
  const identity = await assertNotRequired("declarative", extId);
  if (!(await setDeclarativeEnabled(extId, 0, noDeclarativeDependents(extId, identity)))) {
    throw new ExtensionLifecycleConflict(DEPENDENT_JUST_ENABLED);
  }
  // 寫完就失效:兩個呼叫端接下來都要拿「停用之後」的 runtime,不能靠它自己重算戳才發現
  // (同一個請求裡戳只算一次,見 @/lib/request-stamps)。
  invalidateExtRuntimeMemo();
}

export async function disableDeclarative(extId: string): Promise<void> {
  await disableDeclarativeGuarded(extId);
  const rt = await getExtRuntime();
  await rt.hooks.doAction("ext:disabled", extId);
  // 2.0:存起來的公開頁全部重算(它的路由與 script 不能再出現)。
  wrote("extension", extId);
}

/**
 * core-v2 §3.4 Phase D:declarative uninstall。刪除 declarative_extensions 列 +
 * 其 settings(ext.<extId>.%),purgeContent=true 時一併刪除 contents 中
 * type LIKE "<extId>.%" 的列(該 extension 的所有 content type)。
 * 先 disable(fire ext:disabled)再刪除,與 code uninstallExtension 對稱。
 *
 * 1.50.0:先停用這一步帶著「沒有啟用中的插件需要它」的條件。停用之後,需要它的插件
 * 就啟用不了(它們啟用的條件是它啟用中),所以接下來的刪除不會剛好碰上有人又用上它。
 */
export async function uninstallDeclarative(
  extId: string,
  purgeContent: boolean,
): Promise<void> {
  await disableDeclarativeGuarded(extId);
  const row = await findDeclarativeRow(extId);
  if (!row) throw new ExtNotFound(extId);
  const rt = await getExtRuntime();
  const now = Math.max(Date.now(), row.updatedAt + 1);
  const batch: BatchItem<"sqlite">[] = [
    buildInstallRevisionClaim(extId, row.updatedAt, now),
    db()
      .delete(settings)
      .where(like(settings.key, `ext.${extId}.%`)),
    db().run(sql.raw(SETTINGS_REMOVED_SQL)),
    db()
      .delete(extMigrations)
      .where(
        and(
          eq(extMigrations.extId, extId),
          notLike(extMigrations.id, `${extId}:install:%`),
        ),
      ),
    // 被換掉的上一份(migrations/0027)跟著插件一起刪,重新安裝不會冒出舊的「回到上一版」。
    db().delete(declarativePrevious).where(eq(declarativePrevious.id, extId)),
    db()
      .delete(declarativeExtensions)
      .where(eq(declarativeExtensions.id, extId)),
  ];
  if (purgeContent) {
    batch.splice(
      batch.length - 1,
      0,
      db().delete(contents).where(like(contents.type, `${extId}.%`)),
      purgeExtensionTrash(extId),
    );
  }
  await db().batch(
    batch as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
  );
  // 索引跟平常刪除一樣是 best-effort:插件已經移除了,清不掉也不能說移除失敗。
  if (purgeContent) await removeExtensionIndex(extId).catch((e) => console.error(`[ext] clearing the search index of "${extId}" failed`, e));

  // 同 uninstallExtension:disableDeclarative 後的 getExtRuntime 會回填 memo,刪 row 後再失效。
  invalidateExtRuntimeMemo();
  // 上面刪了 ext.<id>.% 的 settings 列,失效 isolate settings 快取。
  invalidateSettingsCache();
  await rt.hooks.doAction("ext:disabled", extId);
  // 2.0:存起來的公開頁全部重算(插件、設定,選了的話連內容都刪了)。
  wrote("extension", extId);
}
