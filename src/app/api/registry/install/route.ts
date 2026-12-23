import { z } from "zod";
import { REGISTRY_VERSION_RE } from "@/lib/registry-versions";
import { requireAuth, authErrorResponse } from "@/lib/auth";
import { assertSameOrigin, originErrorResponse } from "@/lib/security";
import { hitRateLimit } from "@/lib/rate-limit";
import {
  assertKnownRegistrySource,
  fetchManifest,
  fetchExtensionAsset,
  registryErrorResponse,
  sourceAllowsScripts,
  UnknownRegistrySource,
} from "@/lib/registry-client";
import { parseManifest } from "@/ext/dx/manifest";
import {
  hashScripts,
  parseScriptsApproval,
  SCRIPTS_HASH_RE,
} from "@/ext/dx/scripts";
import { scriptsCompiledIn } from "@/ext/dx/scripts-compiled";
import { validateStylesheet } from "@/ext/dx/stylesheet-guard";
import {
  isStaleInstallConflict,
  migrationHistoryChanged,
} from "@/ext/dx/install-contract";
import { contentContractChanges, hashContentChanges } from "@/ext/dx/content-contract";
import { missingCapabilities } from "@/ext/features";
import {
  availableServices,
  unmetRequiredServices,
} from "@/ext/service-requirements";
import { validatePromptValues } from "@/ext/dx/install-prompts";
import {
  appliedMigrationCount,
  buildDeclarativeMigrationBatch,
  buildInstallRevisionClaim,
} from "@/ext/dx/declarative-migrate";
import { satisfies } from "@/ext/semver";
import { CORE_API_VERSION } from "@/ext/version";
import {
  incompatibleSettingContract,
  validateSettingValue,
} from "@/lib/setting-validation";
import { db } from "@/lib/db";
import {
  declarativeExtensions as dxTable,
  declarativePrevious,
  extMigrations,
  extensions as extTable,
  settings,
} from "@/lib/schema";
import { desc, eq, like } from "drizzle-orm";
import { getExtRuntime, invalidateExtRuntimeMemo } from "@/ext/loader";
import { isBuiltinDeclarative } from "@/ext/builtin-declaratives";
import { installVerdict, unmetRequirements } from "@/ext/plugin-ref";
import { byId, listInstalledPlugins } from "@/ext/installed-plugins";
import { wrote } from "@/lib/visitor-facing";
import {
  prepareExtensionSettingValues,
  invalidateSettingsCache,
} from "@/lib/settings";
import type { BatchItem } from "drizzle-orm/batch";

// core-v2 §3.4:POST /api/registry/install。admin + Origin 檢查。
// body { id, source, promptValues?, approveScripts?, approveContentChanges? }。install 與 update 共用(upsert semantics)。
// promptValues:對應 manifest.installPrompts 的使用者填值(見 validatePromptValues);
// 未宣告 installPrompts 的 manifest 忽略此欄位(空物件驗證一律通過)。
//
// 開發模式另接受 { id, manifest } —— 直接給 manifest 物件,不經 registry。
// 動機:正式路徑要求 manifest 出現在某個已註冊 source 的 https raw URL 上,
// 於是「寫自己的 manifest」變成每改一次就要 push 一次,沒有本機迭代迴圈。
// 而 manifest 正是這套系統的產品本體,那條迴圈斷掉的代價很高。
//
// 安全性:這條分支由 `process.env.NODE_ENV !== "production"` 守住,而該判斷
// 在 next build 會被靜態求值並做 dead-code elimination —— **這段程式碼不會存在
// 於正式 bundle 裡**,不是執行期檢查。這是刻意的:新增一條繞過 SSRF 護欄的
// 安裝路徑,唯一可接受的閘門就是「它在正式環境根本不存在」。
const DEV_INSTALL = process.env.NODE_ENV !== "production";

const bodySchema = z
  .object({
    id: z.string().min(1),
    source: z.string().min(1).optional(),
    // 未型別化:一律交給下游的 parseManifest 做完整 zod 驗證,與 registry
    // 路徑走同一套驗證,不因為來源不同而放寬。
    manifest: z.unknown().optional(),
    promptValues: z.record(z.string(), z.unknown()).optional(),
    // 1.48.0:管理員在核准畫面看過的 scripts hash(manifest 帶 scripts 時才需要)。
    approveScripts: z.string().regex(SCRIPTS_HASH_RE).optional(),
    // 更新會影響既有內容時,管理員看過的那份清單的 hash(@/ext/dx/content-contract)。
    approveContentChanges: z.string().regex(SCRIPTS_HASH_RE).optional(),
    // 1.50.0:已安裝的版本是從別的來源裝的 —— 管理員確認要改用這個來源時,把當初的來源
    // 原樣送回(證明看過是誰被取代)。1.52.0 起 identity 相同也要確認(付費插件:第二個
    // registry 不能靜悄悄換掉已裝的插件)。見 @/ext/plugin-ref 的 installVerdict。
    confirmSource: z.string().min(1).max(2048).optional(),
    // registry 保留的舊版本(最新版這個站裝不了時,商店給的那一版)。不給 = 最新版。
    version: z.string().regex(REGISTRY_VERSION_RE).optional(),
    // 回到上一版:拿 declarative_previous 存的那一份(migrations/0027),不抓 registry。
    rollback: z.literal(true).optional(),
  })
  .strict()
  .refine(
    (b) =>
      b.rollback
        ? b.source === undefined && b.manifest === undefined && b.version === undefined
        : (b.source === undefined) !== (b.manifest === undefined),
    { message: "provide exactly one of `source` or `manifest`, or `rollback` alone" },
  );

export async function POST(req: Request): Promise<Response> {
  try {
    assertSameOrigin(req);
  } catch (e) {
    const r = originErrorResponse(e);
    if (r) return r;
    throw e;
  }

  let user;
  try {
    user = await requireAuth("admin");
  } catch (e) {
    const r = authErrorResponse(e);
    if (r) return r;
    throw e;
  }

  // Phase E §4: rate limit installs by user (30/min) — this fetches an
  // external manifest per call, worth bounding even for an admin-only route.
  if (
    await hitRateLimit(user.id, {
      namespace: "registry-install",
      limit: 30,
      windowMs: 60_000,
    })
  ) {
    return Response.json({ error: "rate_limited" }, { status: 429 });
  }

  let parsed: z.infer<typeof bodySchema>;
  try {
    parsed = bodySchema.parse(await req.json());
  } catch {
    return Response.json({ error: "invalid_input" }, { status: 400 });
  }

  const { id, promptValues, approveScripts, approveContentChanges, version } = parsed;
  const inlineManifest = parsed.manifest;
  let { source, confirmSource } = parsed;

  // 回到上一版:來源、style.css、scripts 核准都用存下來的那一份;其餘檢查照一般更新走。
  const rollbackRow = parsed.rollback
    ? ((
        await db().select().from(declarativePrevious).where(eq(declarativePrevious.id, id)).limit(1)
      )[0] ?? null)
    : null;
  if (parsed.rollback && !rollbackRow) {
    return Response.json({ error: "no_previous_version" }, { status: 404 });
  }
  if (rollbackRow) {
    source = rollbackRow.source ?? undefined;
  }

  if (inlineManifest !== undefined && !DEV_INSTALL) {
    // 正式 bundle 走不到這裡(整段會被 DCE 掉),留著是為了「萬一」——
    // 語意上等同於「這個欄位不存在」。
    return Response.json({ error: "invalid_input" }, { status: 400 });
  }

  // SSRF guard(§5):source 必須完全等於已設定的 core.registrySources 其中一個,
  // 絕不接受 request body 內任意 URL。inline manifest 沒有遠端來源可抓,略過。
  if (source !== undefined && !rollbackRow) {
    try {
      await assertKnownRegistrySource(source);
    } catch (e) {
      if (e instanceof UnknownRegistrySource) {
        return Response.json({ error: "unknown_source" }, { status: 400 });
      }
      throw e;
    }
  }

  // 1.49.0:底座自帶的(commerce-kit 的商品目錄)由底座管理,任何來源都不能覆寫。
  if (isBuiltinDeclarative(id)) {
    return Response.json({ error: "builtin_extension" }, { status: 409 });
  }

  // id collision with an existing code extension → refuse(declarative 永不覆寫 code)。
  const codeRow = await db()
    .select({ id: extTable.id })
    .from(extTable)
    .where(eq(extTable.id, id))
    .limit(1);
  if (codeRow.length > 0) {
    return Response.json(
      { error: "id_collision_with_code_extension" },
      { status: 409 },
    );
  }

  let rawManifest: unknown;
  if (rollbackRow) {
    try {
      rawManifest = JSON.parse(rollbackRow.manifest);
    } catch {
      return Response.json({ error: "previous_manifest_invalid" }, { status: 409 });
    }
  } else if (inlineManifest !== undefined) {
    rawManifest = inlineManifest;
  } else {
  try {
    rawManifest = await fetchManifest(source as string, id, version);
  } catch (e) {
    // 付費插件:這把金鑰沒開通 → 402 not_entitled;金鑰本身不能用 → 502 source_key_invalid。
    // 商店通常在按鈕之前就擋掉了(索引的 access),這裡接的是畫面資料過時、或直接打 API。
    const known = registryErrorResponse(e);
    if (known) return known;
    return Response.json(
      {
        error: "manifest_fetch_failed",
        message: e instanceof Error ? e.message : "unknown error",
      },
      { status: 502 },
    );
  }
  }

  const result = parseManifest(rawManifest);
  if (!result.ok || !result.manifest) {
    return Response.json(
      { error: "invalid_manifest", message: result.error },
      { status: 400 },
    );
  }
  const manifest = result.manifest;

  // 指定了舊版本:抓回來的 manifest 必須就是那一版。
  if (version !== undefined && manifest.version !== version) {
    return Response.json(
      { error: "invalid_manifest", message: `manifest version "${manifest.version}" does not match requested version "${version}"` },
      { status: 400 },
    );
  }

  // manifest.id must match the requested id (defense: registry entry and manifest agree).
  if (manifest.id !== id) {
    return Response.json(
      {
        error: "invalid_manifest",
        message: `manifest id "${manifest.id}" does not match requested id "${id}"`,
      },
      { status: 400 },
    );
  }

  const existingRows = await db()
    .select({
      manifest: dxTable.manifest,
      version: dxTable.version,
      updatedAt: dxTable.updatedAt,
      scriptsApproval: dxTable.scriptsApproval,
      source: dxTable.source,
      stylesheet: dxTable.stylesheet,
    })
    .from(dxTable)
    .where(eq(dxTable.id, id))
    .limit(1);
  let previousManifest: typeof manifest | undefined;
  // 裝著的那一份讀不懂(JSON 壞了,或核心升級後通不過驗證)。確認不了它是不是同一個插件,
  // 所以一般更新照舊擋下;回到上一版例外 —— 那一份正是被它換掉的,而插件已經不能執行。
  let installedBroken = false;
  if (existingRows[0]) {
    const previousJson = parseJson(existingRows[0].manifest);
    previousManifest = parseManifest(previousJson).manifest;
    if (!previousManifest) {
      if (!rollbackRow) {
        return Response.json(
          { error: "installed_manifest_invalid" },
          { status: 409 },
        );
      }
      installedBroken = true;
      const migrations = (previousJson as { migrations?: unknown } | null)?.migrations;
      const historyChanged = Array.isArray(migrations)
        ? migrationHistoryChanged(migrations.map(String), manifest.migrations ?? [])
        : (await appliedMigrationCount(id)) > (manifest.migrations ?? []).length;
      if (historyChanged) {
        return Response.json(
          {
            error: "migration_history_changed",
            fromVersion: existingRows[0].version,
            toVersion: manifest.version,
          },
          { status: 409 },
        );
      }
    }
  }
  if (existingRows[0] && previousManifest) {
    // 回到上一版是管理員明確的動作:上一版若來自別的來源,當作已確認。
    if (rollbackRow) confirmSource = existingRows[0].source ?? undefined;
    // 1.50.0:同 id 已經裝了東西 —— 先確定是同一個插件,再談版本相容。identity 一旦
    // 裝上就不能換;換來源要管理員確認(1.52.0 起不論有沒有 identity,見 installVerdict)。
    const verdict = installVerdict(
      { identity: previousManifest.identity ?? null, source: existingRows[0].source },
      { identity: manifest.identity ?? null, source: source ?? null },
      confirmSource,
    );
    if (!verdict.ok) {
      return Response.json(
        verdict.error === "identity_mismatch"
          ? {
              error: "identity_mismatch",
              installed: verdict.installed,
              incoming: verdict.incoming,
              message: `"${id}" is already installed as ${verdict.installed}; this manifest is ${verdict.incoming ?? "missing an identity"}. Uninstall the installed one first.`,
            }
          : {
              error: "source_changed",
              installedSource: verdict.installedSource,
              message: `"${id}" was installed from ${verdict.installedSource}; confirm to replace it with the one from ${source}.`,
            },
        { status: 409 },
      );
    }
    const incompatible = incompatibleSettingContract(
      previousManifest.settings ?? [],
      manifest.settings ?? [],
    );
    if (incompatible.length > 0) {
      return Response.json(
        {
          error: "incompatible_setting_contract",
          fields: incompatible,
          fromVersion: existingRows[0].version,
          toVersion: manifest.version,
        },
        { status: 409 },
      );
    }
    const previousMigrations = previousManifest.migrations ?? [];
    const nextMigrations = manifest.migrations ?? [];
    if (migrationHistoryChanged(previousMigrations, nextMigrations)) {
      return Response.json(
        {
          error: "migration_history_changed",
          fromVersion: existingRows[0].version,
          toVersion: manifest.version,
        },
        { status: 409 },
      );
    }
  }

  if (!satisfies(CORE_API_VERSION, manifest.coreApi)) {
    return Response.json(
      {
        error: "incompatible_core_api",
        message: `extension "${id}" requires coreApi "${manifest.coreApi}" but core is ${CORE_API_VERSION}`,
      },
      { status: 409 },
    );
  }

  // roadmap #17:manifest.capabilities 逐一比對 CORE_FEATURES —— 有任何一個這個
  // core 不支援(通常代表 manifest 是給更新版本的 core 寫的)就擋下 install,而不是
  // 讓它裝上去後才在 runtime 悄悄壞掉。
  const missing = missingCapabilities(manifest.capabilities);
  if (missing.length > 0) {
    return Response.json(
      {
        error: "missing_capabilities",
        missing,
        message: `extension "${id}" requires platform features not supported by this core: ${missing.join(", ")}`,
      },
      { status: 409 },
    );
  }

  // manifest.requires(服務需求):非 optional 的 capability 目前無 provider →
  // 擋下(同上哲學:先裝提供該服務的 extension,而不是裝上去 runtime 才爆)。
  // optional 缺席不擋,Browse UI 顯示建議。
  const unmetServices = unmetRequiredServices(
    manifest.requires,
    await availableServices(),
  );
  if (unmetServices.length > 0) {
    return Response.json(
      {
        error: "missing_services",
        missing: unmetServices,
        message: `extension "${id}" requires services with no installed provider: ${unmetServices.join(", ")}`,
      },
      { status: 409 },
    );
  }

  // 1.50.0 manifest.requiresExtensions:非選用、而且沒裝(或停用、或同 id 是別的插件)
  // 的必要插件 → 擋下,回那些 id,商店畫面據此提供「前往」。同上:裝上去才發現缺
  // 東西,不如現在講清楚。
  if (manifest.requiresExtensions?.length) {
    const unmet = unmetRequirements(
      manifest.requiresExtensions,
      byId(await listInstalledPlugins((await getExtRuntime()).all)),
    );
    if (unmet.length > 0) {
      return Response.json(
        {
          error: "missing_extensions",
          missing: unmet.map((u) => u.id),
          details: unmet,
          message: `extension "${id}" requires extensions that are not installed and enabled: ${unmet.map((u) => u.id).join(", ")}`,
        },
        { status: 409 },
      );
    }
  }

  // installPrompts(可選):使用者於安裝表單填的值,對照 manifest.installPrompts
  // 驗證型別 + required。驗證失敗一律 400,不觸碰 migrations / DB(fail fast)。
  const promptValidation = validatePromptValues(manifest.installPrompts, promptValues);
  if (!promptValidation.ok) {
    return Response.json(
      { error: promptValidation.error, fields: promptValidation.fields },
      { status: 400 },
    );
  }
  const promptedValues = promptValidation.values;
  const settingsByKey = new Map(
    (manifest.settings ?? []).map((field) => [field.key, field]),
  );
  const invalidPromptFields: string[] = [];
  for (const [key, value] of Object.entries(promptedValues)) {
    const field = settingsByKey.get(key);
    if (field && validateSettingValue(field, value)) {
      invalidPromptFields.push(key);
    }
  }
  if (invalidPromptFields.length > 0) {
    return Response.json(
      { error: "invalid_prompt_values", fields: invalidPromptFields },
      { status: 400 },
    );
  }

  // 1.48.0 scripts:要在公開頁跑的程式,必須有人看過、核准過這一份內容。
  //   - 來源沒被設成允許 scripts → 403(inline manifest 只存在於開發模式,不看來源)
  //   - 帶了跟這份內容一致的 approveScripts → 寫入新的核准紀錄
  //   - 已安裝的版本核准過同樣的內容(更新但 scripts 沒變)→ 沿用
  //   - 其他 → 409,回 hash 讓前端開核准畫面;hash 對不上代表看過之後內容又變了
  // undefined = 不動欄位(沿用);null = 清掉(新版 manifest 不再帶 scripts)。
  // 1.51.0:這個站把插件的前台編進了網站(public:scripts)→ scripts 永遠不會輸出,
  // 上面兩道關都不適用;核准一律清掉(CSP 只看核准,見 @/ext/dx/scripts-compiled)。
  let scriptsApproval: string | null | undefined = null;
  if (manifest.scripts && !scriptsCompiledIn(id)) {
    if (source !== undefined && !rollbackRow && !(await sourceAllowsScripts(source))) {
      return Response.json({ error: "scripts_not_allowed" }, { status: 403 });
    }
    const hash = await hashScripts(manifest.scripts);
    if (approveScripts === hash) {
      scriptsApproval = JSON.stringify({ hash, by: user.email, at: Date.now() });
    } else if (parseScriptsApproval(existingRows[0]?.scriptsApproval)?.hash === hash) {
      scriptsApproval = undefined;
    } else if (rollbackRow && parseScriptsApproval(rollbackRow.scriptsApproval)?.hash === hash) {
      scriptsApproval = rollbackRow.scriptsApproval;
    } else {
      return Response.json(
        {
          error:
            approveScripts === undefined
              ? "scripts_review_required"
              : "scripts_changed",
          hash,
        },
        { status: 409 },
      );
    }
  }

  // 1.8.0 stylesheet(可選):manifest 宣告 stylesheet:"style.css" → 抓取並驗證。
  // fetch 或 validate 任一失敗 → 400 invalid_stylesheet,且在「任何 DB 寫入之前」
  // (含 migrations)fail fast —— extension 不安裝/不更新。manifest 未宣告 → NULL
  // (update 時清掉先前存的 sheet)。validateStylesheet 是 REJECT-not-rewrite:見
  // stylesheet-guard.ts;第三方 CSS 於本站同源執行,故所有逃逸向量都擋在安裝時。
  let validatedStylesheet: string | null = null;
  if (manifest.stylesheet && rollbackRow) {
    // 存下來的那一份當初已經驗證過。
    validatedStylesheet = rollbackRow.stylesheet;
  } else if (manifest.stylesheet) {
    if (source === undefined) {
      // inline manifest 沒有 registry 來源,style.css 無處可抓。明確拒絕,
      // 不要靜默裝成「沒有 stylesheet」——那會讓 extension 少一塊卻無聲無息。
      return Response.json(
        {
          error: "invalid_stylesheet",
          message:
            "manifest declares `stylesheet` but was installed inline; a registry source is required to fetch it",
        },
        { status: 400 },
      );
    }
    let rawCss: string;
    try {
      rawCss = await fetchExtensionAsset(source, id, manifest.stylesheet, version);
    } catch (e) {
      const known = registryErrorResponse(e);
      if (known) return known;
      return Response.json(
        {
          error: "invalid_stylesheet",
          message: `failed to fetch style.css: ${e instanceof Error ? e.message : "unknown error"}`,
        },
        { status: 400 },
      );
    }
    const verdict = validateStylesheet(rawCss);
    if (!verdict.ok) {
      return Response.json(
        { error: "invalid_stylesheet", message: verdict.reason },
        { status: 400 },
      );
    }
    validatedStylesheet = rawCss;
  }

  // 新版會讓既有內容看不到或存不回去 → 409,列出每一項與影響的筆數;帶回同一份清單的 hash 才裝。
  // 放在所有檢查的最後:管理員確認之後就真的會裝。第一次安裝沒有可比的,影響零筆的不算。
  if (previousManifest) {
    const changes = await contentContractChanges(previousManifest, manifest);
    if (changes.length > 0) {
      const hash = await hashContentChanges(changes);
      if (approveContentChanges !== hash) {
        return Response.json(
          {
            error:
              approveContentChanges === undefined
                ? "content_changes_review_required"
                : "content_changes_changed",
            hash,
            changes,
            fromVersion: existingRows[0].version,
            toVersion: manifest.version,
          },
          { status: 409 },
        );
      }
    }
  }

  // Ensure the committed revision always advances, even for two operations in
  // the same millisecond. The observed revision is claimed inside the batch.
  const tombstones = existingRows[0]
    ? []
    : await db()
        .select({ appliedAt: extMigrations.appliedAt })
        .from(extMigrations)
        .where(like(extMigrations.id, `${id}:install:%`))
        .orderBy(desc(extMigrations.appliedAt))
        .limit(1);
  const previousRevision: number | "new" = existingRows[0]
    ? existingRows[0].updatedAt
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
    return Response.json(
      {
        error: "install_prepare_failed",
        message: e instanceof Error ? e.message : "unknown error",
      },
      { status: 500 },
    );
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
        source: source ?? null,
        stylesheet: validatedStylesheet,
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
          source: source ?? null,
          stylesheet: validatedStylesheet,
          ...(scriptsApproval !== undefined ? { scriptsApproval } : {}),
          updatedAt: now,
        },
      }),
  );
  // 內容真的換了:把被換掉的那一份存起來,給「回到上一版」(migrations/0027)。退回時也一樣,
  // 所以可以再前進回去。
  const replaced = existingRows[0];
  if (installedBroken) {
    // 壞掉的那一份換不回去,不留成「上一版」。
    batch.push(db().delete(declarativePrevious).where(eq(declarativePrevious.id, id)));
  } else if (replaced && replaced.manifest !== JSON.stringify(manifest)) {
    const previous = {
      manifest: replaced.manifest,
      version: replaced.version,
      source: replaced.source,
      stylesheet: replaced.stylesheet,
      scriptsApproval: replaced.scriptsApproval,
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
    const staleClaim = isStaleInstallConflict(e);
    return Response.json(
      {
        error: staleClaim ? "stale_install_conflict" : "install_commit_failed",
        message: e instanceof Error ? e.message : "unknown error",
      },
      { status: staleClaim ? 409 : 500 },
    );
  }

  // Commit 已成功;後續 cache/hook 是 best-effort，失敗不得把已完成的 install
  // 回報成 500(否則 client retry 會面臨 ambiguous committed state)。
  try {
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

  return Response.json({ ok: true, id, version: manifest.version });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
