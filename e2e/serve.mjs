// playwright.config.ts 的 webServer:建置好的 Worker + 假模型。收到 SIGTERM / SIGINT 就全部停掉、刪掉暫存資料。
import process from "node:process";
import { localWorker } from "../scripts/lib/local-worker.mjs";
import { siteSql } from "../scripts/lib/sample-site.mjs";
import { startModel } from "./model.mjs";

const port = Number(process.env.E2E_PORT ?? 4193);
const worker = localWorker({ port, seedSql: siteSql });
let model = null;

async function stop(code) {
  await model?.close();
  await worker.stop();
  process.exit(code);
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void stop(0));

try {
  await worker.start();
  model = await startModel(port + 1);
  console.log(`[e2e] ready on http://localhost:${port}`);
} catch (error) {
  console.error(`[e2e] ${error.message}\n${worker.logTail()}`);
  await stop(1);
}
