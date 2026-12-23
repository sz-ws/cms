import { expect, test } from "@playwright/test";
import { MODEL_URL, OWNER, OWNER_STATE, setupToken } from "./env";
import { putSettings } from "./helpers";

// 全新的站:建立第一個管理員、登出、用密碼登入。其他測試都從這裡存下來的登入狀態開始。
test("a new site is set up, and the owner signs in with the password", async ({ page }) => {
  await page.goto("/login");
  await expect(page).toHaveURL(/\/setup$/);
  await page.getByLabel("Site title").fill("Home Cooking");
  await page.getByLabel("Admin name").fill(OWNER.name);
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel(/^Password/).fill(OWNER.password);
  await page.getByLabel("Setup token").fill("not-the-token");
  await page.getByRole("button", { name: "Create admin & continue" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "setup token is not correct" })).toBeVisible();

  await page.getByLabel("Setup token").fill(setupToken());
  await page.getByRole("button", { name: "Create admin & continue" }).click();
  await expect(page).toHaveURL(/\/admin$/);

  // 設定完成之後,/setup 不再開放;登出後 /admin 要重新登入。
  await page.context().clearCookies();
  await page.goto("/setup");
  await expect(page).not.toHaveURL(/\/setup$/);
  await page.goto("/admin");
  await expect(page).toHaveURL(/\/login/);

  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill("wrong-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: /\S/ })).toBeVisible();
  await expect(page).toHaveURL(/\/login/);

  await page.getByLabel("Password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);

  await putSettings(page.request, {
    "core.ai.mode": "openai",
    "core.ai.baseUrl": MODEL_URL,
    "core.ai.apiKey": "scripted",
    "core.ai.model": "scripted",
  });
  await page.context().storageState({ path: OWNER_STATE });
});
