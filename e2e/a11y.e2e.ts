import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, test, type Page } from "@playwright/test";
import type { AxeResults } from "axe-core";
import { OWNER_STATE } from "./env";
import { ask, createPost, openAssistant, release } from "./helpers";
import { KNOWN_CONTRAST } from "./known-contrast";

// axe 的檢查,只看 serious 與 critical。規則全開,沒有排除任何元素。
// 目前唯一沒過的是淺灰小字的對比,逐頁列在 known-contrast.ts:清單上沒有的就會紅。

const AXE = readFileSync(createRequire(__filename).resolve("axe-core/axe.min.js"), "utf8");

test.use({ contextOptions: { reducedMotion: "reduce" } });

async function check(page: Page, name: keyof typeof KNOWN_CONTRAST): Promise<void> {
  // 淡入到一半的字,顏色不是它真正的顏色。有的淡入由程式改 style,不在 getAnimations() 裡;沒有字的長條圖本來就半透明。
  await page.waitForFunction(
    () =>
      document.getAnimations().every((animation) => animation.playState !== "running") &&
      [...document.querySelectorAll<HTMLElement>('[style*="opacity"]')].every(
        (el) => el.style.opacity === "" || el.style.opacity === "1" || !el.textContent?.trim(),
      ),
  );
  await page.evaluate(AXE);
  const { violations } = (await page.evaluate("axe.run(document)")) as AxeResults;
  const serious = violations.filter(({ impact }) => impact === "serious" || impact === "critical");

  const other = serious.filter(({ id }) => id !== "color-contrast");
  expect(other.flatMap(({ id, nodes }) => nodes.map((node) => `${id}: ${node.target.join(" ")}`))).toEqual([]);

  // 「字色 on 底色: 標籤 class」。列表的每一列都一樣,只算一個,清單才不會跟著內容多少變。
  const pale = serious
    .filter(({ id }) => id === "color-contrast")
    .flatMap(({ nodes }) => nodes)
    .map((node) => {
      const { fgColor, bgColor } = node.any[0]?.data as { fgColor: string; bgColor: string };
      const className = / class="([^"]*)"/.exec(node.html)?.[1] ?? "";
      return `${fgColor} on ${bgColor}: ${/^<(\w+)/.exec(node.html)?.[1]} ${className}`.trim();
    });
  const known: readonly string[] = KNOWN_CONTRAST[name];
  const unlisted = [...new Set(pale)].filter((where) => !known.includes(where));
  expect(unlisted, "text that is too light and not listed in known-contrast.ts").toEqual([]);
}

test("login", async ({ page }) => {
  await page.goto("/login");
  await expect(page.getByLabel("Email")).toBeVisible();
  await check(page, "login");
});

test("a public page", async ({ browser }) => {
  const owner = await browser.newContext({ storageState: OWNER_STATE });
  const post = await createPost(owner.request, { title: "Public check", excerpt: "Short and clear.", status: "published" });
  await owner.close();
  const visitor = await browser.newPage();
  await visitor.goto(`/blog/${post.slug}`);
  await expect(visitor.getByRole("heading", { name: "Public check" })).toBeVisible();
  await check(visitor, "public");
  await visitor.close();
});

test.describe("signed in", () => {
  test.use({ storageState: OWNER_STATE });

  test("dashboard", async ({ page }) => {
    await createPost(page.request, { title: "On the dashboard", status: "published" });
    await page.goto("/admin");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await check(page, "dashboard");
  });

  test("editor", async ({ page }) => {
    const post = await createPost(page.request, { title: "Editor check", excerpt: "Short and clear.", status: "published" });
    await page.goto(`/admin/ext/blog/edit?id=${post.id}`);
    await expect(page.locator(".tiptap")).toBeVisible();
    await check(page, "editor");
  });

  test("assistant, with a change waiting for approval", async ({ page }) => {
    await createPost(page.request, { title: "Pea soup", excerpt: "Old words." });
    await release(page.request, "Pea soup");
    await openAssistant(page);
    await ask(page, 'EXCERPT for "Pea soup"');
    await expect(page.getByRole("button", { name: "Confirm and run" })).toBeVisible();
    await check(page, "assistant");
  });
});
