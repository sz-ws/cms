import { readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

const root = path.join(__dirname, "..");

// 埠號與登入資料。埠號要換時設 E2E_PORT(假模型用下一號)。serve.mjs 讀同一個變數。
const port = Number(process.env.E2E_PORT ?? 4193);

export const SITE_URL = `http://localhost:${port}`;
export const MODEL_URL = `http://localhost:${port + 1}`;

export const OWNER = { email: "owner@example.com", password: "password-123", name: "Owner" };

/** setup.e2e.ts 登入之後存的 cookie,其他測試從這裡開始。 */
export const OWNER_STATE = path.join(root, "test-results", "owner.json");

/** wrangler dev 給 Worker 的那一把(scripts/ensure-dev-env.mjs 產生)。 */
export const setupToken = (): string => parseEnv(readFileSync(path.join(root, ".dev.vars"), "utf8")).SETUP_TOKEN ?? "";
