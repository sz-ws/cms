#!/usr/bin/env node
// 開機檢查:用 `wrangler dev` 把建置好的 Worker 跑起來,打幾個網址,確認它真的能回應。
//
// 為什麼需要:拆分(scripts/split-server-chunks.mjs)綁在 OpenNext 與 esbuild 的輸出形狀上,
// 而「打包得過」不等於「跑得起來」—— 模組少了一個、接橋少了一個名字,wrangler 照樣打包、
// 照樣上傳,要到第一個需要 Next server 的請求才 500。這支在部署前把那種情況擋下來。
// 兩個入口都適用:它跑的是 wrangler 設定裡的 `main`。
//
// 啟動與收尾在 scripts/lib/local-worker.mjs:暫存的本機 D1、不需要登入、最後一定停掉 wrangler。
//
// 用法:node scripts/smoke-worker-boot.mjs [--config <wrangler 設定檔>]
//   先跑過 opennextjs-cloudflare build(選用拆分入口的站,再跑 scripts/split-server-chunks.mjs)。
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { localWorker, root } from "./lib/local-worker.mjs";

const REQUEST_TIMEOUT_MS = 120_000;

// shop 有沒有編進這個站:看 extensions/registry.ts 最下面 `export const registry` 那一行的陣列
// (那一行的排版是 CLI 的公開契約,所以讀得到)。
const HAS_SHOP = /^export const registry\b[^=]*=\s*\[[^\]]*\bshop\b/m.test(
  readFileSync(path.join(root, "extensions", "registry.ts"), "utf8"),
);

// 每一項:路徑、預期狀態碼、(可選)預期轉址到的路徑。不跟隨轉址。
// - `/`:需要 Next server 的頁面
// - `/admin`:只跑 middleware(沒登入 → 307 到 /login)
// - `/robots.txt`:路由處理器
// - `/api/search`:API 路由;沒登入回 401,而且不會碰到後台資料
// - `/login`:另一個存起來的頁面(後台那一組的 layout 與元件,跟公開頁是不同的模組)
// - `/shop/cart`:插件的公開頁(插件元件是另一批模組)
// - `/api/ext/shop/checkout-visitor`:插件 API 的分派路由(公開;沒登入回 signedIn: false)
//   這兩項看站有沒有把 shop 編進來(HAS_SHOP):有 → 在下面的 SEED 裡啟用,預期 200;
//   沒有(這個 repo 的預設 registry)→ 預期 404。兩種情況都會載入那條路由的模組,5xx 一律算失敗。
// - `/__scheduled`:`scheduled` handler 存在而且跑得完(wrangler dev --test-scheduled)
// 拆分入口每個路由的模組要到第一次被請求才編譯,所以每一項盡量走不同的一組模組。
const CHECKS = [
  { path: "/", status: 200 },
  { path: "/admin", status: 307, location: "/login" },
  { path: "/robots.txt", status: 200 },
  { path: "/api/search?q=smoke", status: 401 },
  { path: "/login", status: 200 },
  { path: "/shop/cart", status: HAS_SHOP ? 200 : 404 },
  { path: "/api/ext/shop/checkout-visitor", status: HAS_SHOP ? 200 : 404 },
  { path: "/__scheduled?cron=*+*+*+*+*", status: 200 },
];

// 站有編 shop 進來時,本機 D1 套完 migrations 之後先啟用它(coreApi ^2.0.0),上面才有插件的頁面與 API 可打。
const SEED = "INSERT INTO extensions (id, enabled, version, installed_at, updated_at) VALUES ('shop', 1, '0.0.0', 0, 0)";

function parseArgs(argv) {
  const args = { config: path.join(root, "wrangler.jsonc") };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--config" && argv[i + 1]) args.config = path.resolve(argv[(i += 1)]);
    else throw new Error(`不認得的參數 ${argv[i]}。用法:node scripts/smoke-worker-boot.mjs [--config <path>]`);
  }
  return args;
}

async function runCheck(base, check) {
  const response = await fetch(new URL(check.path, base), {
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  await response.arrayBuffer();
  const problems = [];
  if (response.status >= 500) problems.push(`伺服器錯誤 ${response.status}`);
  else if (response.status !== check.status) problems.push(`預期 ${check.status},實際 ${response.status}`);
  const location = response.headers.get("location");
  if (check.location) {
    const target = location ? new URL(location, base).pathname : null;
    if (target !== check.location) problems.push(`預期轉址到 ${check.location},實際 ${location ?? "(沒有)"}`);
  }
  return { status: response.status, location, problems };
}

// 執行中被中斷(Ctrl-C、CI 取消)時,照樣停掉 wrangler、刪掉暫存資料夾,以非零結束。
const args = parseArgs(process.argv.slice(2));
const worker = localWorker({ config: args.config, seedSql: HAS_SHOP ? [SEED] : [] });
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    console.error(`\n[boot] 被 ${signal} 中斷`);
    await worker.stop();
    process.exit(1);
  });
}

let failed = false;
try {
  const base = await worker.start();
  for (const check of CHECKS) {
    const result = await runCheck(base, check);
    const mark = result.problems.length === 0 ? "ok  " : "FAIL";
    const redirect = result.location ? ` → ${result.location}` : "";
    console.log(`[boot] ${mark} ${check.path} ${result.status}${redirect}${result.problems.length ? `(${result.problems.join(";")})` : ""}`);
    if (result.problems.length) failed = true;
  }
} catch (error) {
  failed = true;
  console.error(`[boot] FAIL ${error.message}`);
}
if (failed) console.error(`\n[boot] 開機檢查失敗。wrangler dev 的 log 最後 60 行:\n${worker.logTail()}`);
await worker.stop();
process.exit(failed ? 1 : 0);
