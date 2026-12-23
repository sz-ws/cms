import { defineConfig, devices } from "@playwright/test";
import { MODEL_URL, SITE_URL } from "./e2e/env";

// 瀏覽器測試:真的 production build 跑在本機 workerd(e2e/serve.mjs),全新的本機 D1。說明見 e2e/README.md。
// 測試檔叫 *.e2e.ts,vitest 才不會收進去。
export default defineConfig({
  testDir: "e2e",
  testMatch: "*.e2e.ts",
  outputDir: "test-results/e2e",
  workers: 2,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 1,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]],
  use: {
    baseURL: SITE_URL,
    locale: "en-US",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    // 第一次設定只做得了一次,重跑不會成功,所以不重試。
    { name: "setup", testMatch: "setup.e2e.ts", retries: 0, use: devices["Desktop Chrome"] },
    { name: "site", testIgnore: "setup.e2e.ts", dependencies: ["setup"], use: devices["Desktop Chrome"] },
  ],
  webServer: {
    command: "node e2e/serve.mjs",
    // 假模型在 Worker 就緒之後才開始聽,所以它有回應 = 兩個都好了。
    url: `${MODEL_URL}/ready`,
    timeout: 180_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 20_000 },
    stdout: "pipe",
  },
});
