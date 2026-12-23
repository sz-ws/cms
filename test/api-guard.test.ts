import { describe, expect, it, vi } from "vitest";
import { AuthError } from "@/lib/auth";
import { guard, guardMutation, refuseCrossOrigin } from "@/lib/api-guard";

const post = (origin?: string) =>
  new Request("https://site.example/api/x", { method: "POST", headers: origin ? { origin } : {} });
const here = "https://site.example";

describe("API 開頭的檢查", () => {
  it("別的網站送來的:403,而且連身分都不查", async () => {
    const access = vi.fn(async () => ({ id: "u" }));
    for (const req of [post("https://evil.example"), post()]) {
      const refused = await guardMutation(req, access);
      expect(refused).toBeInstanceOf(Response);
      expect((refused as Response).status).toBe(403);
      expect(await (refused as Response).json()).toEqual({ error: "bad_origin" });
    }
    expect(access).not.toHaveBeenCalled();
    expect(refuseCrossOrigin(post(here))).toBeNull();
  });

  it("沒有權限:回 AuthError 自己的狀態碼;有權限就拿到那個人", async () => {
    const refused = (await guardMutation(post(here), async () => {
      throw new AuthError(403);
    })) as Response;
    expect([refused.status, await refused.json()]).toEqual([403, { error: "forbidden" }]);
    expect(await guardMutation(post(here), async () => ({ id: "u" }))).toEqual({ id: "u" });
  });

  it("其他錯誤照樣往外丟,不會變成放行", async () => {
    await expect(guard(async () => Promise.reject(new Error("db down")))).rejects.toThrow("db down");
  });
});
