import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentPageHref } from "../src/ext/agent-page-request";
import { readSelection, storeSelection } from "../src/components/admin/agent/page-handoff";
import { AGENT_SELECTION_KEY, clearAllStoredTranscripts } from "../src/components/admin/agent/persist-keys";

// 選取的字從別頁帶到助理面板:只認同一頁、剛剛選的;登出時清掉。

const PATH = "/admin/ext/blog/edit?id=a";
let items: Map<string, string>;

beforeEach(() => {
  items = new Map();
  const localStorage = {
    get length() { return items.size; },
    key: (i: number) => [...items.keys()][i] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
  vi.stubGlobal("window", { localStorage });
});
afterEach(() => vi.unstubAllGlobals());

describe("選取的字", () => {
  it("同一頁讀得回來;別頁的、一小時以前的、讀不懂的都沒有", () => {
    storeSelection(PATH, "一段字");
    expect(readSelection(PATH)).toBe("一段字");
    expect(readSelection("/admin/media")).toBeNull();
    expect(readSelection(PATH, Date.now() + 61 * 60_000)).toBeNull();
    items.set(AGENT_SELECTION_KEY, "{broken");
    expect(readSelection(PATH)).toBeNull();
    items.set(AGENT_SELECTION_KEY, "null");
    expect(readSelection(PATH)).toBeNull();
  });

  it("沒有選取就清掉上一次的;登出也清掉", () => {
    storeSelection(PATH, "一段字");
    storeSelection(PATH, "");
    expect(items.size).toBe(0);
    storeSelection(PATH, "一段字");
    clearAllStoredTranscripts();
    expect(items.size).toBe(0);
  });
});

it("路徑整段編碼,裡面的 ? 與 & 不會變成面板自己的參數", () => {
  expect(new URL(agentPageHref(`${PATH}&x=1`), "http://x").searchParams.get("page")).toBe(`${PATH}&x=1`);
});
