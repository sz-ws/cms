// 測試棧:@cloudflare/vitest-pool-workers v0.18(vitest 4)。
// 用 dynamic import 載入 pool-workers(ESM-only);resolve.alias 讓 vitest 認得 `@/*`。
// d1Databases 接上 D1 binding —— binding-backed 整合測試(env.DB)靠它,證明 workerd + D1
// 真的跑(environment time > 0),不只是純邏輯。R2/secret 按需再擴。
import { defineConfig, configDefaults } from "vitest/config";
import path from "node:path";

export default defineConfig(async () => {
  const { cloudflareTest } = await import("@cloudflare/vitest-pool-workers");
  return {
    plugins: [
      cloudflareTest({
        miniflare: {
          // 必須固定(對齊 wrangler.jsonc):不設的話 pool 預設用「今天」,
          // 一旦超過安裝的 workerd binary 支援上限,整個 suite 會在某天
          // 無人改動的情況下自動起不來(ERR_RUNTIME_FAILURE)。
          // 必須與 wrangler.jsonc 一致,見該檔對這個日期的說明。
          compatibilityDate: "2026-07-01",
          // 必須與 wrangler.jsonc 的 compatibility_flags 一致 —— 不一致的話測試
          // 跑在一個「和正式站不同的 runtime」上。例外是 new_module_registry:它只決定
          // Worker 怎麼載入另外上傳的模組(拆分入口用,見 worker/README.md),測試的模組由
          // pool 自己載入,不受它影響。
          compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
          bindings: {
            // 與 .dev.vars 同值(32-byte base64);供 AES-GCM secret 加密測試用。
            SECRETS_KEY: "GQ+clWLADtK1luUJYOxMfq6KBbzZL40jyjGQ3fYlwvY="  /* TEST-ONLY key, generated for public repo; never used anywhere real */,
          },
          d1Databases: {
            DB: "test-db",
            // migration-parity.test.ts 專用:DB 是跨測試檔共用的(各檔用
            // CREATE TABLE IF NOT EXISTS 鋪自己的最小鏡像),在上面從零套用
            // migrations/ 會撞名。獨立一顆才能證明「全新 D1 + 全部 migration」
            // 這條 fresh-install 路徑,不與任何其他檔案互相汙染。
            MIGRATIONS_DB: "migrations-test-db",
          },
        },
      }),
    ],
    resolve: {
      alias: {
        "@": path.resolve(process.cwd(), "src"),
        // next/dynamic 是 CJS,在 workers pool 裡載不起來(它的 _interop_require_default 拿到 undefined)。
        // 測試用同一個意思的替身:先載入、再畫。
        "next/dynamic": path.resolve(process.cwd(), "test/helpers/next-dynamic.tsx"),
        // 測試輸出裡那串「Failed to import …/@opentelemetry/api/build/esm/baggage/utils」
        // 的來源:next/dist/server/lib/trace/tracer.js 會 `require("@opentelemetry/api")`
        // (包在 try/catch 裡,失敗就退到 next 自帶的打包副本)。pool-workers 的模組
        // fallback 用 Vite 的解析器處理這個 require,挑到 package.json 的 "module"
        // 條件 —— 那份 ESM 產物用**無副檔名**的相對 import,workerd 不做副檔名推測,
        // 於是每個碰到 next server 程式碼的測試檔都噴兩行。測試照樣全綠(next 退到
        // 自己那份副本),但 40 秒的輸出裡有一半是這個,真正的失敗訊息被淹在裡面。
        //
        // 解法:直接 alias 到 next 退路上的那份 CJS 副本,等於把「先失敗再退」縮成
        // 「直接拿」,語意與原本失敗後的狀態完全相同。Cloudflare 文件建議的
        // deps.optimizer.ssr.include 與 server.deps.inline 在這個組合(vitest 4 +
        // pool-workers 0.18)實測**都無效**:importer 是外部 CJS 模組,Vite 的
        // transform 根本輪不到它。
        "@opentelemetry/api": path.resolve(
          process.cwd(),
          "node_modules/next/dist/compiled/@opentelemetry/api/index.js",
        ),
      },
    },
    // CLI 測試(cli/**)與建置腳本測試(scripts/**)是純 Node,走 vitest.cli.config.ts;絕不進 workers pool。
    test: {
      // .claude/worktrees/ 底下是別的分支的整份 checkout,不是這個 repo 的測試。前面不加 **/:在 worktree 裡跑
      // 測試時,根目錄本身的路徑就含 .claude/worktrees,不能把自己也排掉。
      exclude: [...configDefaults.exclude, "cli/**", "scripts/**", ".claude/**"],
    },
  };
});
