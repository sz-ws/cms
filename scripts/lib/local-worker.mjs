// 在本機把建置好的 Worker 跑起來(`wrangler dev --local`),用完即刪的 D1/R2。
// 三個地方用:開機檢查(scripts/smoke-worker-boot.mjs)、瀏覽器測試(e2e/)、AI 評測(scripts/eval-agent/)。
//
// 不碰開發者自己的資料:migrations 套到暫存資料夾(--persist-to),遠端 binding 全部關掉(不需要登入)。
// 呼叫端要負責 stop():它停掉 wrangler 與它的 workerd 子程序,再刪掉暫存資料夾。
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { parseEnv } from "node:util";
import { unstable_readConfig } from "wrangler";
import { fingerprintProblem } from "../split-server/fingerprint.mjs";

export const root = path.resolve(import.meta.dirname, "..", "..");
const wrangler = path.join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const READY_TIMEOUT_MS = 180_000;

// 存起來的頁面靠這張表知道自己過期了(open-next.config.ts)。正式站由 `opennextjs-cloudflare deploy` 建,
// 本機沒有那一步;少了它,訪客會一直看到發佈前存下來的 404。內容要跟 OpenNext 的 populate-cache 一樣。
const TAG_TABLE =
  "CREATE TABLE IF NOT EXISTS revalidations (tag TEXT NOT NULL, revalidatedAt INTEGER NOT NULL, stale INTEGER, expire INTEGER, UNIQUE(tag) ON CONFLICT REPLACE)";

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** 本機 `.dev.vars` 的 SETUP_TOKEN(scripts/ensure-dev-env.mjs 產生);wrangler dev 給 Worker 的就是這一份。 */
export function localSetupToken() {
  const file = path.join(root, ".dev.vars");
  const token = existsSync(file) ? parseEnv(readFileSync(file, "utf8")).SETUP_TOKEN : undefined;
  if (!token) throw new Error(".dev.vars 沒有 SETUP_TOKEN。先跑 node scripts/ensure-dev-env.mjs。");
  return token;
}

/**
 * 建置的輸出能不能拿來跑。能跑回 null,不能就回說明。
 * 選用拆分入口時,.open-next/split/ 必須是這一次 build 拆出來的;否則跑起來的是舊的 server 配新的
 * middleware,檢查結果沒有意義。
 */
function buildProblem(configPath) {
  if (!existsSync(path.join(root, ".open-next", "worker.js"))) {
    return "還沒有建置。先跑 pnpm exec opennextjs-cloudflare build。";
  }
  const config = unstable_readConfig({ config: configPath });
  if (path.resolve(config.main ?? "") !== path.join(root, "worker", "split-entry.ts")) return null;
  return fingerprintProblem(path.join(root, ".open-next"));
}

async function waitForReady(logFile, child) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`wrangler dev 提早結束(exit ${child.exitCode})`);
    if (/Ready on/.test(readFileSync(logFile, "utf8"))) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`wrangler dev 在 ${READY_TIMEOUT_MS / 1000} 秒內沒有就緒`);
}

// wrangler 開了自己的子程序(workerd);用獨立的程序群組啟動,停的時候整組一起停,
// 等它真的結束(最多 10 秒,之後強制)再刪暫存資料夾。
async function stopGroup(child) {
  const signalGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // 整組已經不在了。
    }
  };
  const exited = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", resolve);
  });
  signalGroup("SIGTERM");
  const timer = setTimeout(() => signalGroup("SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
  // wrangler 結束之後,workerd 可能還在收尾;再補一次確保整組都停了。
  signalGroup("SIGKILL");
}

/**
 * 準備一個本機 Worker。先拿到物件再 start():啟動到一半被中斷時,呼叫端才有 stop() 可以叫。
 * @param {{ config?: string, port?: number, seedSql?: string[] }} [options]
 *   seedSql:套完 migrations、Worker 啟動之前跑的 SQL。
 */
export function localWorker({ config = path.join(root, "wrangler.jsonc"), port, seedSql = [] } = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "local-worker-"));
  const persistTo = path.join(tmp, "state");
  const logFile = path.join(tmp, "wrangler-dev.log");
  // CI=true:wrangler 不跳互動確認(migrations apply 會問)。
  const env = { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" };
  const local = ["--local", "--config", config, "--persist-to", persistTo];
  const d1 = (args) =>
    execFileSync(process.execPath, [wrangler, "d1", ...args, ...local], { cwd: root, stdio: ["ignore", "ignore", "pipe"], env });
  let child = null;

  return {
    /** 啟動並等它就緒,回傳網址。 */
    async start() {
      const problem = buildProblem(config);
      if (problem) throw new Error(problem);
      d1(["migrations", "apply", "DB"]);
      d1(["execute", "NEXT_TAG_CACHE_D1", "--command", TAG_TABLE]);
      if (seedSql.length > 0) d1(["execute", "DB", "--command", seedSql.join(";\n")]);
      const listen = port ?? (await freePort());
      const log = openSync(logFile, "w");
      child = spawn(
        process.execPath,
        [
          wrangler, "dev", ...local, "--port", String(listen), "--ip", "127.0.0.1", "--test-scheduled",
          "--show-interactive-dev-session=false", "--infer-origin-from-routes=false",
        ],
        { cwd: root, stdio: ["ignore", log, log], env, detached: true },
      );
      await waitForReady(logFile, child);
      return `http://127.0.0.1:${listen}`;
    },
    /** wrangler dev 的 log 最後幾行。 */
    logTail(lines = 60) {
      return existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").slice(-lines).join("\n") : "(沒有 log)";
    },
    async stop() {
      if (child) await stopGroup(child);
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}
