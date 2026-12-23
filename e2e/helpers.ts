import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { MODEL_URL, SITE_URL } from "./env";

/** 寫入的 API 要同源;page.request 不會自己帶 Origin。 */
const headers = { origin: SITE_URL };

export async function putSettings(request: APIRequestContext, entries: Record<string, unknown>): Promise<void> {
  const res = await request.put("/api/settings", { headers, data: { entries } });
  expect(res.status(), await res.text()).toBe(200);
}

export interface Post {
  id: string;
  slug: string;
  status: string;
  data: Record<string, unknown>;
}

/** 直接用 API 鋪一篇文章:那個測試要看的不是編輯器時用。 */
export async function createPost(request: APIRequestContext, data: Record<string, unknown>): Promise<Post> {
  const res = await request.post("/api/ext/blog/post", { headers, data });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { entry: Post }).entry;
}

export async function readPost(request: APIRequestContext, id: string): Promise<Post> {
  const res = await request.get(`/api/ext/blog/post/${id}`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { entry: Post }).entry;
}

/** 放行假模型停住的地方(e2e/model.mjs 的 gate)。 */
export async function release(request: APIRequestContext, gate: string): Promise<void> {
  await request.post(`${MODEL_URL}/release/${encodeURIComponent(gate)}`);
}

export const composer = (page: Page) => page.getByPlaceholder(/^Ask something/);
export const conversation = (page: Page) => page.getByRole("log");

export async function openAssistant(page: Page): Promise<void> {
  await page.goto("/admin/agent");
  // 工具數量是 hydrate 之後的面板才有的字。
  await expect(page.getByText(/\d+ tools available/)).toBeVisible();
}

export async function ask(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await page.keyboard.press("Enter");
}
