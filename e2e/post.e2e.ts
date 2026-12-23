import { expect, test } from "@playwright/test";
import { OWNER_STATE } from "./env";

test.use({ storageState: OWNER_STATE });

// 一篇文章從寫到刪除,每一步都從沒登入的訪客那一側看。
test("a post is written, published, taken down and deleted", async ({ page, browser }) => {
  const visitor = await (await browser.newContext({ storageState: undefined })).newPage();
  const row = page.getByRole("row", { name: /Tomato and eggs/ });
  // 存檔之後回到列表,列表上看得到新的狀態。
  const save = async (status: string) => {
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page).toHaveURL(/\/admin\/ext\/blog$/);
    await expect(row.getByText(status, { exact: true }).last()).toBeVisible();
  };
  const setStatus = async (name: "Published" | "Draft") => {
    await row.getByRole("link", { name: "Tomato and eggs" }).click();
    await expect(page.locator(".tiptap")).toContainText("Beat three eggs.");
    await page.getByRole("radio", { name }).click();
    await save(name.toLowerCase());
  };

  await page.goto("/admin/ext/blog/edit");
  // 內文編輯器只在瀏覽器裡畫:它出現 = 頁面已經可以操作。
  await expect(page.locator(".tiptap")).toBeVisible();
  await page.getByPlaceholder("Untitled").fill("Tomato and eggs");
  await page.getByPlaceholder("One or two lines shown in the post list").fill("A weeknight classic.");
  await page.locator(".tiptap").click();
  await page.keyboard.type("Beat three eggs.");
  await save("draft");

  // 草稿:訪客看不到。
  expect((await visitor.goto("/blog/tomato-and-eggs"))?.status()).toBe(404);

  await setStatus("Published");
  expect((await visitor.goto("/blog/tomato-and-eggs"))?.status()).toBe(200);
  await expect(visitor.getByRole("heading", { name: "Tomato and eggs" })).toBeVisible();
  await expect(visitor.getByText("Beat three eggs.")).toBeVisible();
  await visitor.goto("/blog");
  await visitor.getByRole("link", { name: /Tomato and eggs/ }).first().click();
  await expect(visitor).toHaveURL(/\/blog\/tomato-and-eggs$/);

  // 下架:同一個網址馬上就沒有了,列表也沒有。
  await setStatus("Draft");
  expect((await visitor.goto("/blog/tomato-and-eggs"))?.status()).toBe(404);
  await visitor.goto("/blog");
  await expect(visitor.getByText("Tomato and eggs")).toHaveCount(0);

  // 重新發佈,再刪除。
  await setStatus("Published");
  expect((await visitor.goto("/blog/tomato-and-eggs"))?.status()).toBe(200);
  await row.getByRole("checkbox").click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Move to trash" }).click();
  await expect(row).toHaveCount(0);
  expect((await visitor.goto("/blog/tomato-and-eggs"))?.status()).toBe(404);
  await visitor.context().close();
});

// 網路慢:頁面先看得到,程式晚一點才到。這段時間打的字不能不見。
test("words typed before the page is ready are kept", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/_next/static/**/*.js*", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/admin/ext/blog/edit", { waitUntil: "commit" });
  const title = page.getByPlaceholder("Untitled");
  const excerpt = page.getByPlaceholder("One or two lines shown in the post list");
  await title.fill("Typed early");
  await excerpt.fill("Before the scripts arrived.");
  release();

  await page.locator(".tiptap").click();
  await page.keyboard.type("Then the body.");
  await expect(title).toHaveValue("Typed early");
  await expect(excerpt).toHaveValue("Before the scripts arrived.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("row", { name: /Typed early/ })).toBeVisible();
});
