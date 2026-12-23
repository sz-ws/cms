import { expect, test, type Page } from "@playwright/test";
import { OWNER_STATE } from "./env";
import { ask, composer, conversation, createPost, openAssistant, readPost, release } from "./helpers";

test.use({ storageState: OWNER_STATE });

test("the assistant shows its steps, waits for approval, then really changes the post", async ({ page }) => {
  // 重試時換一個名字:上一次的關卡已經放行了。
  const title = `Fried rice ${test.info().retry + 1}`;
  const post = await createPost(page.request, { title, excerpt: "Old words.", status: "published" });
  await openAssistant(page);
  await ask(page, `EXCERPT for "${title}"`);

  // 還在做的時候就看得到:它說的話、用過的工具、做到第幾步。
  await expect(conversation(page).getByText("Looking for the post.")).toBeVisible();
  await expect(page.getByText("0 of 2 done")).toBeVisible();
  await expect(conversation(page).getByText("Used 1 tool")).toBeVisible();
  await release(page.request, title);

  await expect(page.getByText("1 of 2 done")).toBeVisible();
  const approve = page.getByRole("button", { name: "Confirm and run" });
  await expect(approve).toBeVisible();
  await expect(conversation(page).getByText("Dinner in fifteen minutes.").first()).toBeVisible();
  // 核可之前,什麼都還沒發生。
  expect((await readPost(page.request, post.id)).data.excerpt).toBe("Old words.");

  await approve.click();
  await expect(conversation(page).getByText("The new excerpt is live.")).toBeVisible();
  expect((await readPost(page.request, post.id)).data.excerpt).toBe("Dinner in fifteen minutes.");
  await page.goto(`/blog/${post.slug}`);
  await expect(page.getByText("Dinner in fifteen minutes.")).toBeVisible();
});

test("scrolling up while the assistant writes stays where the reader left it", async ({ page }) => {
  await openAssistant(page);
  const { view, position } = scroller(page);
  const gate = `scroll ${test.info().retry + 1}`;
  await ask(page, `LONG "${gate}"`);
  await expect(conversation(page).getByText("Paragraph 25.")).toBeAttached();
  await expect(composer(page)).toBeVisible();

  // 先跟到最下面,再往上捲一段:接下來寫出來的字不可以把畫面拉走。
  await view.hover();
  await page.mouse.wheel(0, 100_000);
  await expect.poll(async () => (await position()).fromEnd).toBeLessThan(5);
  await page.mouse.wheel(0, -600);
  await expect.poll(async () => (await position()).fromEnd).toBeGreaterThan(400);
  await settled(page, position);
  const before = await position();

  await release(page.request, gate);
  await expect(conversation(page).getByText("The end.")).toBeAttached();
  await expect(conversation(page)).toHaveAttribute("aria-busy", "false");
  const after = await position();
  expect(after.height).toBeGreaterThan(before.height);
  expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(1);

  // 要看最新的,按那顆按鈕。
  await page.getByRole("button", { name: "Go to the latest message" }).click();
  await expect.poll(async () => (await position()).fromEnd).toBeLessThan(5);
});

function scroller(page: Page) {
  const view = page.locator("[data-slot=message-scroller-viewport]");
  const position = () =>
    view.evaluate((el) => ({ top: el.scrollTop, height: el.scrollHeight, fromEnd: el.scrollHeight - el.clientHeight - el.scrollTop }));
  return { view, position };
}

/** 等捲動停下來:連續兩個畫面的位置一樣。 */
async function settled(page: Page, position: () => Promise<{ top: number }>): Promise<void> {
  await expect
    .poll(async () => {
      const { top } = await position();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      return (await position()).top - top;
    })
    .toBe(0);
}
