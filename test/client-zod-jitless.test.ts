import { afterEach, describe, expect, it, vi } from "vitest";

// instrumentation-client.ts 在瀏覽器打開 zod 的 jitless,讓 zod 4 不跑 `new Function("")` 的 eval 探測
// (公開頁的 CSP 不放行 eval,每次探測都會讓瀏覽器對兩份 policy 各送一份回報;見 src/lib/csp.ts)。
//
// 測試跑在 workerd 上:zod 看到 navigator.userAgent 是 Cloudflare 就不探測,所以這裡把 navigator
// 換成瀏覽器的,並把全域的 Function 包一層,數 zod 有沒有 `new` 它。zod 把探測結果快取在模組裡,
// 每一段都用 vi.resetModules() 拿一份沒探測過的 zod。

const BROWSER = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15" };

function countFunctionConstructs(): unknown[][] {
  const calls: unknown[][] = [];
  const RealFunction = globalThis.Function;
  vi.stubGlobal(
    "Function",
    new Proxy(RealFunction, {
      construct(target, args, newTarget) {
        calls.push(args);
        return Reflect.construct(target, args, newTarget === globalThis.Function ? target : newTarget);
      },
    }),
  );
  return calls;
}

async function buildAndParseWithFreshZod(): Promise<void> {
  vi.resetModules();
  const { z } = await import("zod");
  const schema = z.object({ name: z.string(), qty: z.number().int().min(1) });
  expect(schema.parse({ name: "碗粿", qty: 2 })).toEqual({ name: "碗粿", qty: 2 });
}

const zodConfig = () => (globalThis as { __zod_globalConfig?: { jitless?: boolean } }).__zod_globalConfig ?? {};
let jitlessBefore: boolean | undefined;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  Object.assign(zodConfig(), { jitless: jitlessBefore });
});

describe("zod in the browser", () => {
  it("probes eval when jitless is off (the reports this change stops)", async () => {
    jitlessBefore = zodConfig().jitless;
    Object.assign(zodConfig(), { jitless: false });
    vi.stubGlobal("navigator", BROWSER);
    const calls = countFunctionConstructs();

    await buildAndParseWithFreshZod();

    expect(calls).toContainEqual([""]);
  });

  it("instrumentation-client turns on jitless, so building and parsing a schema never runs new Function", async () => {
    jitlessBefore = zodConfig().jitless;
    Object.assign(zodConfig(), { jitless: false });
    vi.stubGlobal("navigator", BROWSER);
    const calls = countFunctionConstructs();

    vi.resetModules();
    await import("../instrumentation-client");
    expect(zodConfig().jitless).toBe(true);
    await buildAndParseWithFreshZod();

    expect(calls).toEqual([]);
  });
});
