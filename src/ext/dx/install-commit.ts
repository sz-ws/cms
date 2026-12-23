import { desc, eq, like } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { db } from "@/lib/db";
import {
  declarativeExtensions as dxTable,
  declarativePrevious,
  extMigrations,
  settings,
} from "@/lib/schema";
import { invalidateSettingsCache, prepareExtensionSettingValues } from "@/lib/settings";
import { wrote } from "@/lib/visitor-facing";
import { buildDeclarativeMigrationBatch, buildInstallRevisionClaim } from "./declarative-migrate";
import { isStaleInstallConflict } from "./install-contract";
import type { DeclarativeManifest } from "./manifest";

// 宣告式插件「寫進去」的那一步:版號 claim、migrations、manifest、上一版、設定預設值放在同一個
// D1 batch,寫完重算 runtime 與公開頁。安裝與更新(/api/registry/install)和站上自製的區塊
// (site-section-store.ts)共用這一份。
//
// 這裡**不做任何檢查** —— 能不能裝(來源、相容、identity、核准、限制)是呼叫端先確定的事。
//
// loader 只在函式裡 dynamic import(同 agent-tools-core.ts 檔頭:靜態 import 會讓測試載不起來)。

/** 更新時,呼叫端檢查時看到的那一列。 */
export interface InstalledDeclarativeRow {
  manifest: string;
  version: string;
  updatedAt: number;
  scriptsApproval: string | null;
  source: string | null;
  stylesheet: string | null;
}

export interface DeclarativeInstall {
  id: string;
  manifest: DeclarativeManifest;
  /** registry 網址、"site"(站上自製),或 null(開發模式的 inline)。 */
  source: string | null;
  stylesheet: string | null;
  /** undefined = 沿用現有的核准;null = 清掉。 */
  scriptsApproval: string | null | undefined;
  /** 安裝表單填的值(已經驗過)。 */
  promptedValues: Record<string, unknown>;
  /** 沒裝過 = undefined。 */
  existing: InstalledDeclarativeRow | undefined;
  /** 被換掉的那一份是壞的:不留成「上一版」,連原本存的上一版也清掉。 */
  discardReplaced?: boolean;
}

export type DeclarativeInstallResult =
  | { ok: true }
  | {
      ok: false;
      error: "install_prepare_failed" | "stale_install_conflict" | "install_commit_failed";
      message: string;
    };

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : "unknown error";
}

export async function commitDeclarativeInstall(
  install: DeclarativeInstall,
): Promise<DeclarativeInstallResult> {
  const { id, manifest, source, stylesheet, scriptsApproval, promptedValues, existing } = install;
  // Ensure the committed revision always advances, even for two operations in
  // the same millisecond. The observed revision is claimed inside the batch.
  const tombstones = existing
    ? []
    : await db()
        .select({ appliedAt: extMigrations.appliedAt })
        .from(extMigrations)
        .where(like(extMigrations.id, `${id}:install:%`))
        .orderBy(desc(extMigrations.appliedAt))
        .limit(1);
  const previousRevision: number | "new" = existing
    ? existing.updatedAt
    : (tombstones[0]?.appliedAt ?? "new");
  const now =
    typeof previousRevision === "number"
      ? Math.max(Date.now(), previousRevision + 1)
      : Date.now();
  const promptedKeys = new Set(Object.keys(promptedValues));
  const secretKeys = new Set(
    (manifest.settings ?? [])
      .filter((field) => field.secret)
      .map((field) => `ext.${id}.${field.key}`),
  );
  const promptedEntries: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(promptedValues)) {
    promptedEntries[`ext.${id}.${key}`] = value;
  }

  const defaultEntries: Record<string, unknown> = {};
  for (const field of manifest.settings ?? []) {
    if (!promptedKeys.has(field.key)) {
      defaultEntries[`ext.${id}.${field.key}`] = field.default;
    }
  }

  let preparedPrompted: Record<string, string>;
  let preparedDefaults: Record<string, string>;
  let migrationItems: BatchItem<"sqlite">[];
  try {
    preparedPrompted = await prepareExtensionSettingValues(
      promptedEntries,
      secretKeys,
    );
    preparedDefaults = await prepareExtensionSettingValues(
      defaultEntries,
      secretKeys,
    );
    migrationItems = await buildDeclarativeMigrationBatch(
      id,
      manifest.migrations ?? [],
      now,
    );
  } catch (e) {
    return { ok: false, error: "install_prepare_failed", message: errorMessage(e) };
  }

  // D1 batch has transaction semantics. Migrations + markers, manifest enable,
  // defaults and prompted settings now commit or roll back as one unit.
  const batch: BatchItem<"sqlite">[] = [
    buildInstallRevisionClaim(id, previousRevision, now),
    ...migrationItems,
  ];
  batch.push(
    db()
      .insert(dxTable)
      .values({
        id,
        manifest: JSON.stringify(manifest),
        version: manifest.version,
        enabled: 1,
        source,
        stylesheet,
        scriptsApproval: scriptsApproval ?? null,
        installedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: dxTable.id,
        set: {
          manifest: JSON.stringify(manifest),
          version: manifest.version,
          enabled: 1,
          source,
          stylesheet,
          ...(scriptsApproval !== undefined ? { scriptsApproval } : {}),
          updatedAt: now,
        },
      }),
  );
  // 內容真的換了:把被換掉的那一份存起來,給「回到上一版」(migrations/0027)。退回時也一樣,
  // 所以可以再前進回去。
  if (install.discardReplaced) {
    batch.push(db().delete(declarativePrevious).where(eq(declarativePrevious.id, id)));
  } else if (existing && existing.manifest !== JSON.stringify(manifest)) {
    const previous = {
      manifest: existing.manifest,
      version: existing.version,
      source: existing.source,
      stylesheet: existing.stylesheet,
      scriptsApproval: existing.scriptsApproval,
      replacedAt: now,
    };
    batch.push(
      db()
        .insert(declarativePrevious)
        .values({ id, ...previous })
        .onConflictDoUpdate({ target: declarativePrevious.id, set: previous }),
    );
  }
  for (const [key, value] of Object.entries(preparedDefaults)) {
    batch.push(
      db()
        .insert(settings)
        .values({
          key,
          value,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: settings.key }),
    );
  }
  for (const [key, value] of Object.entries(preparedPrompted)) {
    batch.push(
      db()
        .insert(settings)
        .values({ key, value, updatedAt: now })
        .onConflictDoUpdate({
          target: settings.key,
          set: { value, updatedAt: now },
        }),
    );
  }

  try {
    await db().batch(
      batch as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
    );
  } catch (e) {
    return {
      ok: false,
      error: isStaleInstallConflict(e) ? "stale_install_conflict" : "install_commit_failed",
      message: errorMessage(e),
    };
  }

  // Commit 已成功;後續 cache/hook 是 best-effort，失敗不得把已完成的 install
  // 回報成 500(否則 client retry 會面臨 ambiguous committed state)。
  try {
    const { getExtRuntime, invalidateExtRuntimeMemo } = await import("../loader");
    invalidateExtRuntimeMemo();
    invalidateSettingsCache();
    const rt = await getExtRuntime();
    await rt.hooks.doAction("ext:enabled", id);
  } catch (e) {
    console.error(`[registry-install] post-commit refresh failed ext="${id}"`, e);
  }
  // 2.0:安裝、重裝、更新、回到上一版都在這裡寫完 —— 存起來的公開頁全部重算。放在 try 外面:
  // hook 失敗也要通知(寫入已經成立);publicContentChanged 自己永不 throw。
  wrote("extension", id);
  return { ok: true };
}
