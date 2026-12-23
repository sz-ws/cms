import type { DeclarativeManifest } from "./manifest";

// 宣告式插件的 webhook(manifest.on)會把什麼送到哪裡。純邏輯,安裝路由、確認畫面與插件詳情共用,
// 講的才會是同一件事。
//
// 為什麼要講:makeWebhookHandler(./webhook.ts)送的是整個站的事件,不只這個插件自己的 —— 掛了
// content:created 的插件會收到每一筆內容,包括訪客寄到別的插件表單的訊息;掛了 user:created 的會
// 收到每個新帳號的名稱與 Email。看 manifest 的名稱與說明看不出這件事。
//
// 要管理員同意的只有新的組合(哪一種事件送到哪個網址):第一次安裝、更新多了一個、或換了網址。
// 已經在送的沿用,不停掉;詳情頁看得到。

/** 送出去的東西,照人看得懂的方式分類(文字在 i18n 的 webhooks.sends.*)。 */
export type WebhookData = "content" | "accounts" | "payments" | "files" | "extraction" | "settings" | "plugins";

export interface WebhookTarget {
  url: string;
  host: string;
  sends: WebhookData[];
}

const DATA: Record<string, WebhookData> = {
  "content:created": "content",
  "content:updated": "content",
  "content:deleted": "content",
  "user:created": "accounts",
  "payment:succeeded": "payments",
  "storage:uploaded": "files",
  "extraction:completed": "extraction",
  "settings:saved": "settings",
  "ext:enabled": "plugins",
  "ext:disabled": "plugins",
};

type Hooks = Pick<DeclarativeManifest, "on">;

/** [事件, 網址] 的每一組,排好、不重複。 */
function pairs(manifest: Hooks | undefined): [hook: string, url: string][] {
  const seen = new Map<string, [string, string]>();
  for (const [hook, actions] of Object.entries(manifest?.on ?? {})) {
    for (const { url } of actions) seen.set(JSON.stringify([hook, url]), [hook, url]);
  }
  return [...seen.keys()].sort().map((key) => seen.get(key)!);
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function targets(list: readonly [string, string][]): WebhookTarget[] {
  const byUrl = new Map<string, WebhookTarget>();
  for (const [hook, url] of list) {
    const target = byUrl.get(url) ?? { url, host: hostOf(url), sends: [] };
    const data = DATA[hook];
    if (data && !target.sends.includes(data)) target.sends.push(data);
    byUrl.set(url, target);
  }
  return [...byUrl.values()];
}

/** 這個插件會送去的每個網址,與各送什麼。 */
export function webhookTargets(manifest: Hooks | undefined): WebhookTarget[] {
  return targets(pairs(manifest));
}

/** 跟裝著的那一版比,新出現的組合與它們的 hash;沒有新的就是 null。 */
export async function newWebhookTargets(
  installed: Hooks | undefined,
  next: Hooks,
): Promise<{ hash: string; targets: WebhookTarget[] } | null> {
  const known = new Set(pairs(installed).map((pair) => JSON.stringify(pair)));
  const added = pairs(next).filter((pair) => !known.has(JSON.stringify(pair)));
  if (added.length === 0) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(added)));
  const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return { hash, targets: targets(added) };
}
