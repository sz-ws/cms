import { beforeEach, describe, expect, it, vi } from "vitest";

// 訪客看到的商店文字用哪一種語言。沒選過語言的舊站,升級之後結帳頁不能忽然變成英文。

const saved: { value?: string; broken?: boolean } = {};
vi.mock("@/lib/settings", () => ({
  getSetting: async (_key: string, fallback?: unknown) => {
    if (saved.broken) throw new Error("D1 down");
    return saved.value ?? fallback;
  },
}));

import { getLocale, getSiteLocale } from "@/lib/i18n/server";

describe("getSiteLocale", () => {
  beforeEach(() => {
    delete saved.value;
    delete saved.broken;
  });

  it("沒選過 → 中文;後台照舊是英文", async () => {
    expect(await getSiteLocale()).toBe("zh-Hant");
    expect(await getLocale()).toBe("en");
  });

  it("選過就照選的", async () => {
    saved.value = "en";
    expect(await getSiteLocale()).toBe("en");
    saved.value = "zh-Hant";
    expect(await getSiteLocale()).toBe("zh-Hant");
  });

  it("讀不到設定 → 中文,不丟錯", async () => {
    saved.broken = true;
    expect(await getSiteLocale()).toBe("zh-Hant");
  });
});
