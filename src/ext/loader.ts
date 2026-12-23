import { cache } from "react";
import { eq } from "drizzle-orm";
import { registry } from "@/../extensions/registry";
import { db } from "@/lib/db";
import {
  extensions as extTable,
  declarativeExtensions as dxTable,
} from "@/lib/schema";
import { HookBus } from "./hooks";
import { SlotRegistry, slotSources, type SlotErrorReporter } from "./slots";
import { reportError } from "@/lib/observe/report";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getEnv } from "@/lib/cf";
import { CORE_API_VERSION } from "./version";
import { satisfies } from "./semver";
import { forgetEnabledManifests } from "./dx/enabled-manifests";
import { interpretManifest } from "./dx/interpret";
import { runDeclarativeMigrations } from "./dx/declarative-migrate";
import { retireReplacedScriptApprovals } from "./dx/scripts-compiled";
import { missingCapabilities } from "./features";
import {
  builtinSignature,
  builtinWanted,
  reconcileBuiltinDeclaratives,
} from "./builtin-declaratives";
import { forgetRequestStamps, getRequestStamps } from "@/lib/request-stamps";
import { dropColdSnapshot, takeColdRuntimeRows } from "@/lib/cold-snapshot";
import { extSetting, getPlainSetting } from "@/lib/settings";
import { CODE_SIGNATURE_KEY, codeSignature } from "./code-signature";
import { setWakeTables } from "@/lib/wake";
import { declareExtensionsVisitorFacing } from "@/lib/visitor-facing";
import type { Extension, HookName } from "./types";

// manifest.migrations 兜底已成功套用的 extId(install route 是主要套用點;這裡
// 涵蓋 seed / 直寫 DB 的 row)。失敗絕不寫入，下一個 request 必須再試；否則
// 一次暫態 D1 錯誤會把 extension 永久困在同一個 isolate 的半完成狀態。
const migrationsEnsured = new Set<string>();

export type ExtensionRuntimeIssue =
  | {
      kind: "core-api-incompatible";
      coreApi: string;
      coreVersion: string;
    }
  | { kind: "missing-core-api" }
  /** 存著的 manifest 讀不懂或通不過驗證;error 是哪裡不對(parseManifest 的訊息)。 */
  | { kind: "manifest-invalid"; error: string }
  | { kind: "migration-failed" }
  | { kind: "load-failed" };

// 跨 request 的 runtime memo。存的是「DB 衍生資料」(interpret 過的 Extension 陣列)
// 而非 request 狀態 —— 03 §3 禁的是把 request 狀態塞進 module 全域;這裡不同:memo
// 只放 DB 內容的解讀結果,沒有任何當次請求的資料。跨 isolate 的新鮮度靠「每個
// request 都重算 stamp 並比對」保證(不是 TTL)。命中就重用解讀結果(省下兩個
// SELECT + 每列 interpretManifest 的 zod parse/component build);未命中才走完整載入。
// HookBus 與回傳的 ExtRuntime 物件仍每 request 重建(HookBus.register 為純寫入、
// 不帶跨 request 狀態,重建成本低且安全)。
let runtimeMemo:
  | {
      stamp: string;
      codeEnabled: Extension[];
      dxEnabled: Extension[];
      unavailableById: ReadonlyMap<string, ExtensionRuntimeIssue>;
      /** 1.49.0:建 memo 時內建宣告式插件的應有狀態(builtinSignature)。 */
      builtinSig: string;
    }
  | null = null;

/**
 * 1.49.0:內建宣告式插件的應有狀態。讀設定失敗回 null —— 讀不到就不對齊、不動資料庫
 * (否則一次暫態錯誤就可能把管理員關掉的東西重新打開)。
 */
async function wantedBuiltins(
  codeEnabled: readonly Extension[],
): Promise<Map<string, boolean> | null> {
  try {
    return await builtinWanted({
      codeEnabled: new Set(codeEnabled.map((ext) => ext.id)),
      setting: (key) => getPlainSetting(key),
    });
  } catch (e) {
    console.error("[loader] reading built-in extension settings failed", e);
    return null;
  }
}

// 部署後自動套用程式碼插件的更新(manager.applyPendingCodeUpgrades)。每個 isolate 只檢查一次:
// 簽名相同什麼都不做,不同才套用,套用過就記下新簽名。個別插件失敗也照記,留在 /admin/extensions
// 給人重試,不然每個冷啟動都會重跑一次失敗的 migration。連待套用清單都讀不到時不記,交給下一個
// isolate。同時進來的請求共用同一個 promise,確保 migration 先跑完。
let codeUpgrade: Promise<boolean> | null = null;
let codeUpgradeSettled = false;

function ensureCodeUpgrades(): Promise<boolean> {
  if (codeUpgradeSettled) return Promise.resolve(false);
  codeUpgrade ??= runCodeUpgrades().finally(() => {
    codeUpgradeSettled = true;
  });
  return codeUpgrade;
}

/** 回傳有沒有寫過資料庫:有的話這個請求開頭算的 stamp 已經過時,不能寫 memo。 */
async function runCodeUpgrades(): Promise<boolean> {
  // 沒有編進來的程式碼插件,就沒有東西要套用,也不必記簽名。
  if (registry.length === 0) return false;
  const current = codeSignature(registry);
  try {
    if ((await getPlainSetting<string | null>(CODE_SIGNATURE_KEY, null)) === current) return false;
    const { applyPendingCodeUpgrades, recordCodeSignature } = await import("./manager");
    await applyPendingCodeUpgrades();
    await recordCodeSignature(current);
    return true;
  } catch (e) {
    console.error("[loader] applying code extension upgrades failed", e);
    return true;
  }
}

/** 測試用:讓下一次載入重新檢查程式碼簽名。 */
export function resetCodeUpgradeCheck(): void {
  codeUpgrade = null;
  codeUpgradeSettled = false;
}

/**
 * 主動失效 memo(belt-and-braces:同 isolate 的 mutation 後立即清,讓下個 request
 * 不必等 stamp 比對就重建)。跨 isolate 的正確性已由每 request 的 stamp 重算涵蓋。
 * 由 manager.ts 的 enable/disable/uninstall 與 install route 於寫入後呼叫。這個請求先前算好的
 * 戳也一起作廢(@/lib/request-stamps)。
 */
export function invalidateExtRuntimeMemo(): void {
  runtimeMemo = null;
  dropColdSnapshot();
  forgetRequestStamps();
  forgetEnabledManifests();
}

// 03 §7:兩個 extension 的 id 重複 → registry 載入時 throw(在 loader 加檢查)。
// 首次 import 本 module 時執行一次。
(function assertUniqueIds(): void {
  const seen = new Set<string>();
  for (const e of registry) {
    if (seen.has(e.id)) {
      throw new Error(`[registry] duplicate extension id: ${e.id}`);
    }
    seen.add(e.id);
  }
})();

/** 完整載入用到的 declarative_extensions 欄位(冷啟動的合併讀取與這裡自己查的同一個形狀)。 */
type DeclarativeRuntimeRow = Pick<
  typeof dxTable.$inferSelect,
  "id" | "manifest" | "version" | "enabled" | "scriptsApproval" | "updatedAt"
>;

export interface ExtRuntime {
  enabled: Extension[]; // 只含 enabled=1 且存在於 registry 的
  all: Extension[]; // registry 全部(admin 的 extensions 頁要列出)
  hooks: HookBus;
  /** 1.74.0:插槽(slots.ts)—— 啟用中的插件與站台各層填了什麼,照層的先後。 */
  slots: SlotRegistry;
  byId: (id: string) => Extension | undefined; // 只查 enabled
  // core-v2 §1:某 extension 的 coreApi 是否相容目前 CORE_API_VERSION
  // (/admin/extensions 用來標示不可啟用者)。
  isCompatible: (ext: Extension) => boolean;
  // enabled row 無法安全加入 runtime 時的管理介面診斷。這是 DB row 的衍生狀態，
  // 不寫回 enabled，修正 manifest / migration 後即可在下一次載入自然恢復。
  unavailableById: ReadonlyMap<string, ExtensionRuntimeIssue>;
}

function coreApiIssue(ext: Extension): ExtensionRuntimeIssue | null {
  // registry 雖由 TypeScript 約束為 Extension[]，仍要防禦手寫 JS / any 繞過
  // defineExtension。沒有契約不能假定相容，否則 CORE_API 又退回 advisory。
  if (typeof ext.coreApi !== "string" || ext.coreApi.trim().length === 0) {
    return { kind: "missing-core-api" };
  }
  return satisfies(CORE_API_VERSION, ext.coreApi)
    ? null
    : {
        kind: "core-api-incompatible",
        coreApi: ext.coreApi,
        coreVersion: CORE_API_VERSION,
      };
}

// 填插槽的函式出錯:印出來並往錯誤收集端報一次(同 HookBus;reportError 絕不 throw)。
// 值的插槽是同步的,等不了回報送完:交給這個請求的 waitUntil,回應送出後它才不會被切掉。
const reportSlotError: SlotErrorReporter = (error, info) => {
  console.error(`[slot:${info.slot}] ext=${info.ext}`, error);
  const sending = reportError(error, { slot: info.slot, ext: info.ext, kind: "slot" });
  try {
    getCloudflareContext().ctx.waitUntil(sending);
  } catch {
    // 沒有請求的地方(測試、建置):reportError 自己不會 throw,放著讓它跑完。
  }
};

/**
 * 緊急開關:Worker 變數 CMS_LAYER_FILLS = "off" 時,代理商與站台那兩層填的插槽都不套用,
 * 畫面回到只有一般插件的樣子(一層填壞了、又來不及改程式重新部署的時候用)。只關「填」:
 * 那兩層的設定、provides、排程照舊。
 *
 * 後台與前台一起關:站台那一層在前台填的東西(例如換成自己的購物車)也會回到插件原本的樣子。
 * 伺服器端的規則(結帳欄位這類 provides)不受影響,所以只是畫面變回通用的,不會放行不該成立的訂單。
 */
function layerFillsOff(): boolean {
  try {
    return (getEnv() as unknown as { CMS_LAYER_FILLS?: string }).CMS_LAYER_FILLS === "off";
  } catch {
    return false;
  }
}

// 03 §4:每個 request 第一次用到 extension 系統時,建立當次 request 的 runtime。
// 用 React cache() 做 per-request 快取,不可用 module 全域變數存 request 狀態。
export const getExtRuntime = cache(async (): Promise<ExtRuntime> => {
  // 1) 取 stamp(與 settings 的指紋同一趟 D1,見 @/lib/request-stamps)。失敗 → null,
  //    強制走完整載入且不寫 memo(§5:絕不 crash)。
  const stamped = (await getRequestStamps()).extensions;
  if (!stamped.ok) {
    console.error(
      "[loader] runtime stamp query failed; falling back to full load",
      stamped.error,
    );
  }
  const stamp = stamped.ok ? stamped.stamp : null;

  let codeEnabled: Extension[];
  let dxEnabled: Extension[];
  let unavailableById: ReadonlyMap<string, ExtensionRuntimeIssue>;

  // 內建插件的應有狀態跟著設定(不在 extension stamp 裡):設定改了、指紋對不上,就當
  // memo 失效,走完整載入去對齊。讀不到設定(null)不算改變。
  let memoUsable =
    stamp !== null && runtimeMemo !== null && runtimeMemo.stamp === stamp;
  if (memoUsable && runtimeMemo !== null) {
    const wanted = await wantedBuiltins(runtimeMemo.codeEnabled);
    if (wanted !== null && builtinSignature(wanted) !== runtimeMemo.builtinSig) {
      memoUsable = false;
    }
  }

  if (memoUsable && runtimeMemo !== null) {
    // 命中:重用解讀過的陣列,省下兩個 SELECT + 每列 interpretManifest。
    codeEnabled = runtimeMemo.codeEnabled;
    dxEnabled = runtimeMemo.dxEnabled;
    unavailableById = runtimeMemo.unavailableById;
  } else {
    // 部署後第一次載入:先把程式碼插件的更新套用完,再讀插件列(migration 要比插件的程式先跑)。
    const upgradesWrote = runtimeMemo === null ? await ensureCodeUpgrades() : false;
    if (upgradesWrote) {
      dropColdSnapshot();
      forgetRequestStamps();
    }
    // 未命中(或 stamp 失敗):完整載入。
    // memo 是空的(冷的 isolate):先看冷啟動的合併讀取(@/lib/cold-snapshot)—— 與整包設定
    // 同一趟 D1,戳對得上這個請求才會拿到。拿到的是整張 declarative_extensions,下面的
    // 內建插件對齊與啟用列都從它來;對齊真的寫了東西才回頭重讀。
    const cold =
      stamp !== null && runtimeMemo === null ? await takeColdRuntimeRows(stamp) : null;
    // --- code extensions(既有機制)---
    const enabledIds = new Set(
      cold
        ? cold.enabledExtensionIds
        : (
            await db()
              .select({ id: extTable.id })
              .from(extTable)
              .where(eq(extTable.enabled, 1))
          ).map((r) => r.id),
    );
    const unavailable = new Map<string, ExtensionRuntimeIssue>();
    codeEnabled = [];
    for (const ext of registry) {
      // 1.74.0:代理商那一層與站台自己那一層(Extension.layer)是站台本身,編進來就生效,
      // 不看 extensions 表;一般插件照舊要在後台啟用。
      if (!enabledIds.has(ext.id) && !ext.layer) continue;
      const issue = coreApiIssue(ext);
      if (issue) {
        unavailable.set(ext.id, issue);
        console.error(
          `[loader] code extension "${ext.id}" is unavailable: ${issue.kind}`,
        );
        continue;
      }
      codeEnabled.push(ext);
    }

    // --- 1.49.0:內建宣告式插件(commerce-kit 的商品目錄)先對齊,下面讀到的就是對的列 ---
    // 有寫入就不寫 memo:這次 request 開頭算的 stamp 已經過時,下一個 request 會重算。
    const wanted = await wantedBuiltins(codeEnabled);
    let builtinsSettled = wanted !== null;
    // 冷啟動讀到的宣告式插件列還能不能用:對齊寫了(或可能寫了)東西就不能。
    let coldDeclaratives = cold?.declaratives ?? null;
    if (wanted !== null) {
      try {
        if (await reconcileBuiltinDeclaratives(wanted, Date.now(), coldDeclaratives ?? undefined)) {
          builtinsSettled = false;
          coldDeclaratives = null;
          // 這是一筆沒經過 manager 的寫入:這個請求先前算的戳不能再用。
          forgetRequestStamps();
        }
      } catch (e) {
        console.error("[loader] reconciling built-in extensions failed", e);
        builtinsSettled = false;
        coldDeclaratives = null;
        // 失敗之前可能已經寫進去一部分:這個請求先前算的戳不能再用。
        forgetRequestStamps();
      }
    }

    // --- declarative extensions(core-v2 §3.3:runtime list = code ∪ interpreted)---
    // ID 與 code 撞 → 跳過 declarative 並 log(§3.3)。無效 manifest 列 → interpret 回 invalid,
    // 記成 manifest-invalid 讓後台看得到,同樣跳過(§5:絕不 crash loader)。code registry id 一律優先。
    const codeIds = new Set(registry.map((e) => e.id));
    const dxRows: DeclarativeRuntimeRow[] = coldDeclaratives
      ? coldDeclaratives.filter((row) => row.enabled === 1)
      : await db()
          .select({
            id: dxTable.id,
            manifest: dxTable.manifest,
            version: dxTable.version,
            enabled: dxTable.enabled,
            scriptsApproval: dxTable.scriptsApproval,
            updatedAt: dxTable.updatedAt,
          })
          .from(dxTable)
          .where(eq(dxTable.enabled, 1));

    // 1.51.0:編進網站的插件,編進去之前留下的 script 核准清掉(理由見
    // dx/scripts-compiled.ts)。同內建插件:有寫入就不寫 memo;失敗只 log。
    let approvalsSettled = true;
    try {
      if (await retireReplacedScriptApprovals(dxRows)) {
        approvalsSettled = false;
        // 同上:核准清掉了,這個請求先前算的戳不能再用。
        forgetRequestStamps();
      }
    } catch (e) {
      console.error("[loader] retiring replaced script approvals failed", e);
      approvalsSettled = false;
      // 一列一個 batch:前面幾列可能已經寫進去了。
      forgetRequestStamps();
    }

    const dx: Extension[] = [];
    const dxSeen = new Set<string>();
    let hasRetryableMigrationFailure = false;
    for (const row of dxRows) {
      if (codeIds.has(row.id)) {
        console.error(
          `[loader] declarative extension "${row.id}" collides with a code extension id; skipped`,
        );
        continue;
      }
      if (dxSeen.has(row.id)) continue;
      const interpreted = interpretManifest({
        id: row.id,
        manifest: row.manifest,
        version: row.version,
        enabled: row.enabled,
        scriptsApproval: row.scriptsApproval,
      });
      if (interpreted.status === "invalid") {
        unavailable.set(row.id, { kind: "manifest-invalid", error: interpreted.error }); // interpret 已 log
        continue;
      }
      if (interpreted.status === "incompatible") {
        const issue: ExtensionRuntimeIssue = {
          kind: "core-api-incompatible",
          coreApi: interpreted.coreApi,
          coreVersion: CORE_API_VERSION,
        };
        unavailable.set(row.id, issue);
        console.error(
          `[loader] declarative extension "${row.id}" requires coreApi "${interpreted.coreApi}" but core is ${CORE_API_VERSION}; excluded from runtime`,
        );
        continue;
      }
      const ext = interpreted.extension;
      if (!migrationsEnsured.has(row.id)) {
        try {
          const m = JSON.parse(row.manifest) as {
            migrations?: unknown;
            capabilities?: unknown;
          };
          if (Array.isArray(m.migrations) && m.migrations.length > 0) {
            await runDeclarativeMigrations(
              row.id,
              m.migrations.filter((s): s is string => typeof s === "string"),
            );
          }
          // roadmap #17:install route 是主要把關點(missing capability → 409 擋
          // 下);這裡是「已經在 DB 裡的 row」的兜底 —— §5:loader 絕不 crash,擋不下
          // 就照樣載入,只把不支援的功能名記進 log,讓功能在 runtime 自然失敗時有跡
          // 可循。reuse 上面已 parse 出的 m,不重複 JSON.parse manifest。
          if (Array.isArray(m.capabilities)) {
            const missing = missingCapabilities(
              m.capabilities.filter((s): s is string => typeof s === "string"),
            );
            if (missing.length > 0) {
              console.error(
                `[loader] declarative extension "${row.id}" requires unsupported features: ${missing.join(", ")}; loading anyway (features may fail at runtime)`,
              );
            }
          }
          migrationsEnsured.add(row.id);
        } catch (e) {
          // §5:絕不 crash loader —— migration 失敗時此 extension 不可用，但其他
          // extension 繼續。刻意不寫 migrationsEnsured，後續 request 能重試。
          console.error(
            `[loader] declarative migrations for "${row.id}" failed:`,
            e,
          );
          unavailable.set(row.id, { kind: "migration-failed" });
          hasRetryableMigrationFailure = true;
          continue;
        }
      }
      dxSeen.add(row.id);
      dx.push(ext);
    }
    dxEnabled = dx;
    unavailableById = unavailable;

    // migration 失敗不能 memo；否則同一個未變的 stamp 會讓下一 request 永遠
    // 命中「已排除」的快取而停止重試。其餘健康／不相容狀態仍可照常 memo。
    if (
      stamp !== null &&
      !upgradesWrote &&
      !hasRetryableMigrationFailure &&
      builtinsSettled &&
      approvalsSettled &&
      wanted !== null
    ) {
      runtimeMemo = {
        stamp,
        codeEnabled,
        dxEnabled,
        unavailableById,
        builtinSig: builtinSignature(wanted),
      };
    }
  }

  // 以下每 request 重建(memo 只存 DB 衍生陣列,不存 HookBus/ExtRuntime)。
  const enabled = [...codeEnabled, ...dxEnabled];

  // 1.80.0:啟用的插件說「這些表有新資料就叫醒排程」(jobs[].wakeOn);ledger-kit 的交易照這份設記號。
  setWakeTables(enabled.flatMap((ext) => (ext.jobs ?? []).flatMap((job) => job.wakeOn ?? [])));
  // 2.0:插件宣告的 visitorFacing 記號(插件本身、設定欄位、表、內容類型、檔案區);寫到帶記號的東西,
  // 存起來的公開頁全部重算(src/lib/visitor-facing.ts)。插件本身的記號查裝著的全部,停用、移除時也查得到。
  declareExtensionsVisitorFacing([...registry, ...dxEnabled], enabled, extSetting);

  const hooks = new HookBus();
  for (const ext of enabled)
    for (const [name, fn] of Object.entries(ext.hooks ?? {}))
      hooks.register(ext.id, name as HookName, fn!);

  const slots = new SlotRegistry(
    slotSources(layerFillsOff() ? enabled.filter((ext) => !ext.layer) : enabled),
    reportSlotError,
  );

  return {
    enabled,
    all: registry,
    hooks,
    slots,
    byId: (id) => enabled.find((e) => e.id === id),
    isCompatible: (ext) => coreApiIssue(ext) === null,
    unavailableById,
  };
});
