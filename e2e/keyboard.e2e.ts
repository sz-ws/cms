import { expect, test, type Locator, type Page } from "@playwright/test";
import { OWNER, OWNER_STATE } from "./env";
import { createPost, openAssistant, readPost, release } from "./helpers";

// 不碰滑鼠:每一步都只按鍵盤,而且停下來的地方要看得出來。

/** 按 Tab(或 Shift+Tab)直到焦點在 target 上。 */
async function tabTo(page: Page, target: Locator, key: "Tab" | "Shift+Tab" = "Tab"): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    if (await target.evaluate((el) => el === document.activeElement)) {
      expect(await focusShown(target), "the focused control looks different").toBe(true);
      return;
    }
    await page.keyboard.press(key);
  }
  throw new Error("the keyboard cannot reach this control");
}

/** 有焦點的時候,控制項(或包著它的那一格)跟沒有焦點時長得不一樣。 */
async function focusShown(target: Locator): Promise<boolean> {
  return target.evaluate((el) => {
    const look = () =>
      [el, el.parentElement, el.parentElement?.parentElement]
        .map((node) => {
          if (!node) return "";
          const { outlineStyle, outlineWidth, outlineColor, boxShadow, borderColor, backgroundColor } = getComputedStyle(node);
          return [outlineStyle, outlineWidth, outlineColor, boxShadow, borderColor, backgroundColor].join("|");
        })
        .join("\n");
    // 過場中的值會騙人:先關掉過場再比。
    const still = document.createElement("style");
    still.textContent = "* { transition: none !important; }";
    document.head.appendChild(still);
    const focused = look();
    (el as HTMLElement).blur();
    const plain = look();
    (el as HTMLElement).focus({ focusVisible: true } as FocusOptions);
    still.remove();
    return focused !== plain;
  });
}

test("signing in with the keyboard only", async ({ page }) => {
  await page.goto("/login");
  const email = page.getByLabel("Email");
  await expect(email).toBeVisible();
  await tabTo(page, email);
  await page.keyboard.type(OWNER.email);
  await tabTo(page, page.getByLabel("Password"));
  await page.keyboard.type(OWNER.password);
  await tabTo(page, page.getByRole("button", { name: "Sign in", exact: true }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/admin$/);
});

test.describe("signed in", () => {
  test.use({ storageState: OWNER_STATE });

  test("reading and approving a change with the keyboard only", async ({ page }) => {
    const title = "Scallion pancakes";
    const post = await createPost(page.request, { title, excerpt: "Old words." });
    await release(page.request, title);
    await openAssistant(page);
    await tabTo(page, page.getByPlaceholder(/^Ask something/));
    await page.keyboard.type(`EXCERPT for "${title}"`);
    await page.keyboard.press("Enter");

    const approve = page.getByRole("button", { name: "Confirm and run" });
    await expect(approve).toBeVisible();
    // 先看參數,再改主意說不要,退回來,最後核可。
    const details = page.getByText("See the parameters sent");
    await tabTo(page, details, "Shift+Tab");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("log").getByText("content.blog_post.update")).toBeVisible();
    await tabTo(page, page.getByRole("button", { name: "Don't run it" }));
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Why not? (optional, the assistant reads this)")).toBeFocused();
    await tabTo(page, page.getByRole("button", { name: "Back" }));
    await page.keyboard.press("Enter");
    await tabTo(page, approve);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("log").getByText("The new excerpt is live.")).toBeVisible();
    expect((await readPost(page.request, post.id)).data.excerpt).toBe("Dinner in fifteen minutes.");
  });
});
