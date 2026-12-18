import { describe, it, expect, vi } from "vitest";

// 公開頁的 CSP(2.0):公開頁整頁存起來給每個訪客,所以 CSP 是 next.config.ts 的固定標頭
// (publicPolicy + publicReportOnlyPolicy),沒有逐請求的 nonce,也沒有逐站的主機白名單;
// middleware 只跑在 /admin;scripts-widget 不讀請求標頭。後台那份 Report-Only 一字不變。

const headerState = vi.hoisted(() => ({ nonce: null as string | null }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(headerState.nonce ? { "x-nonce": headerState.nonce } : {}),
}));
vi.mock("@/lib/settings", () => ({ getSetting: async (_key: string, fallback: unknown) => fallback }));
vi.mock("@/lib/db", () => ({ db: () => ({}) }));
vi.mock("@/ext/dx/runtime", () => ({
  getContentProvider: async () => ({ query: async () => ({ items: [], total: 0 }) }),
}));

import { NextRequest } from "next/server";
import {
  PUBLIC_PAGES_SOURCE,
  REPORT_ONLY_PATHS,
  publicPolicy,
  publicReportOnlyPolicy,
  reportOnlyPolicy,
} from "../src/lib/csp";
import { hashScripts } from "../src/ext/dx/scripts";
import { middleware, config as middlewareConfig } from "../src/middleware";
import { makeScriptsWidget } from "../src/ext/dx/scripts-widget";
import type { DeclarativeManifest } from "../src/ext/dx/manifest";

// 1.50.0 之前 next.config.ts 對全站送的那一份,後台與 API 必須一字不差地繼續收到。
const PREVIOUS_POLICY =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob:; font-src 'self' https://fonts.gstatic.com; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests; report-uri /api/csp-report";

const GA = [
  { src: "https://www.googletagmanager.com/gtag/js?id={{settings.id}}" },
  { inline: "window.dataLayer=window.dataLayer||[];", domains: ["www.google-analytics.com", "*.doubleclick.net"] },
];

describe("policy strings", () => {
  it("admin and API keep the previous Report-Only policy exactly", () => {
    expect(reportOnlyPolicy()).toBe(PREVIOUS_POLICY);
  });

  it("knows which paths get the public policy", () => {
    // next.config.ts 的 source 寫法是 "/:path(<regex>)";把括號裡的 regex 拿出來比對。
    const pattern = new RegExp(`^/${PUBLIC_PAGES_SOURCE.slice("/:path(".length, -1)}$`);
    for (const path of ["/", "/products", "/blog/hello-world", "/login/extra", "/blog/v1.2-release", "/robots.txt", "/oauth/authorize"]) {
      expect(pattern.test(path)).toBe(true);
    }
    for (const path of ["/admin", "/admin/settings", "/login", "/setup", "/api/files/x", "/_next/static/a.js"]) {
      expect(pattern.test(path)).toBe(false);
    }
    expect(REPORT_ONLY_PATHS).toContain("/admin/:path*");
  });
});

describe("middleware", () => {
  const request = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) =>
    new NextRequest(`https://site.test${path}`, init);

  // 2.0 phase 2:middleware 只跑在 /admin。公開頁(包含 OpenNext 快取命中的那些)、/login、/setup、
  // /api、robots.txt 這類檔案都不經過它 —— CSP 全部是 next.config.ts 的固定標頭。
  // 例外:帶著 draft mode cookie 的公開頁請求(草稿預覽,每次驗編輯身分,見 test/preview-access.test.ts)。
  it("only runs for the admin area, and for public pages only with the draft mode cookie", () => {
    expect(middlewareConfig.matcher).toEqual([
      "/admin",
      "/admin/:path*",
      { source: PUBLIC_PAGES_SOURCE, has: [{ type: "cookie", key: "__prerender_bypass" }] },
    ]);
  });

  it("sends a visitor without a session cookie to the login page, and sets no CSP", async () => {
    const admin = await middleware(request("/admin/settings"));
    expect(admin.status).toBe(307);
    expect(admin.headers.get("location")).toBe("https://site.test/login?next=%2Fadmin%2Fsettings");
    expect(admin.headers.get("content-security-policy")).toBeNull();
  });

  it("passes the path to the admin layout when there is a session cookie", async () => {
    const res = await middleware(request("/admin/users", { headers: { cookie: "session=x" } }));
    expect(res.headers.get("x-middleware-request-x-pathname")).toBe("/admin/users");
  });
});

describe("static public policy (2.0)", () => {
  it("allows inline scripts and https hosts, keeps object-src, base-uri and frame-ancestors", () => {
    expect(publicPolicy()).toBe(
      "script-src 'self' 'unsafe-inline' https:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; report-uri /api/csp-report",
    );
    expect(publicPolicy(true)).toMatch(/^script-src 'self' 'unsafe-inline' https: 'unsafe-eval';/);
  });

  it("the public Report-Only policy is the admin one with the public script rule and https: for images, connections, frames and forms", () => {
    expect(publicReportOnlyPolicy()).toBe(
      "default-src 'self'; script-src 'self' 'unsafe-inline' https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob: https:; font-src 'self' https://fonts.gstatic.com; connect-src 'self' https:; frame-src 'self' https:; object-src 'none'; base-uri 'self'; form-action 'self' https:; frame-ancestors 'none'; upgrade-insecure-requests; report-uri /api/csp-report",
    );
    expect(publicReportOnlyPolicy()).not.toContain("wasm-unsafe-eval");
  });
});

// 2026-12-18:分析工具送事件到自己的主機,不該讓瀏覽器每一筆都 POST 一份回報(src/lib/csp.ts 檔頭
// 「公開頁的 Report-Only 放行 https:」)。這裡用一個最小的 CSP 比對器,拿真實的請求形狀去比
// 公開頁的兩份 policy:誰會回報、誰不會。
describe("what the public policies still report (2026-12-18)", () => {
  type Directive = "script-src" | "img-src" | "connect-src" | "frame-src" | "form-action" | "style-src" | "font-src";

  /** 一份 policy 的某個指令(沒有就落到 default-src;都沒有就不限制)。 */
  const sourcesFor = (policy: string, directive: Directive): string[] | null => {
    const entries = policy.split("; ").map((part) => part.split(" "));
    const byName = new Map(entries.map(([name, ...rest]) => [name, rest]));
    return byName.get(directive) ?? byName.get("default-src") ?? null;
  };

  /** 只處理這些測試用得到的來源表示式:'self'、scheme(https: data: blob:)、完整的 https 主機。 */
  const allows = (sources: string[] | null, url: string): boolean => {
    if (sources === null) return true;
    const target = new URL(url, "https://site.test/");
    return sources.some((source) => {
      if (source === "'self'") return target.origin === "https://site.test";
      if (/^[a-z][a-z0-9+.-]*:$/.test(source)) return target.protocol === source;
      if (source.startsWith("https://")) return target.origin === new URL(source).origin;
      return false;
    });
  };

  const reports = (policy: string, directive: Directive, url: string) => !allows(sourcesFor(policy, directive), url);
  const reportOnly = publicReportOnlyPolicy();

  it("lets GA4 and a Meta pixel send their hits without a report", () => {
    const hits: [Directive, string][] = [
      ["script-src", "https://www.googletagmanager.com/gtag/js?id=G-TEST"],
      ["connect-src", "https://region1.google-analytics.com/g/collect?v=2"],
      ["img-src", "https://www.google-analytics.com/g/collect?v=2"],
      ["frame-src", "https://www.googletagmanager.com/static/service_worker/5c30/sw_iframe.html"],
      ["script-src", "https://connect.facebook.net/en_US/fbevents.js"],
      ["img-src", "https://www.facebook.com/tr/?id=1&ev=PageView"],
      ["connect-src", "https://www.facebook.com/tr/"],
      ["frame-src", "https://www.facebook.com/"],
      ["form-action", "https://www.facebook.com/tr/"],
    ];
    for (const [directive, url] of hits) {
      expect(reports(reportOnly, directive, url), `${directive} ${url}`).toBe(false);
      expect(reports(publicPolicy(), directive, url), `${directive} ${url} (enforced)`).toBe(false);
    }
  });

  it("still allows what it allowed before: same-origin, data: and blob: images, the map frame", () => {
    expect(reports(reportOnly, "img-src", "/api/files/a.webp")).toBe(false);
    expect(reports(reportOnly, "img-src", "data:image/svg+xml,<svg/>")).toBe(false);
    expect(reports(reportOnly, "img-src", "blob:https://site.test/1")).toBe(false);
    expect(reports(reportOnly, "frame-src", "https://www.google.com/maps/embed?pb=1")).toBe(false);
    expect(reports(reportOnly, "form-action", "/api/forms/contact")).toBe(false);
  });

  it("still reports plain http addresses, other hosts' styles and fonts", () => {
    expect(reports(reportOnly, "img-src", "http://tracker.example/p.gif")).toBe(true);
    expect(reports(reportOnly, "connect-src", "http://tracker.example/collect")).toBe(true);
    expect(reports(reportOnly, "frame-src", "http://widget.example/")).toBe(true);
    expect(reports(reportOnly, "form-action", "http://pay.example/checkout")).toBe(true);
    expect(reports(reportOnly, "style-src", "https://cdn.example/widget.css")).toBe(true);
    expect(reports(reportOnly, "font-src", "https://cdn.example/font.woff2")).toBe(true);
  });

  it("neither public policy allows eval", () => {
    for (const policy of [publicPolicy(), reportOnly]) {
      expect(sourcesFor(policy, "script-src")).not.toContain("'unsafe-eval'");
    }
  });

  it("the admin Report-Only policy is unchanged: third-party images, connections, frames and forms still report", () => {
    const admin = reportOnlyPolicy();
    expect(reports(admin, "img-src", "https://www.google-analytics.com/g/collect")).toBe(true);
    expect(reports(admin, "connect-src", "https://www.facebook.com/tr/")).toBe(true);
    expect(reports(admin, "frame-src", "https://www.google.com/maps/embed")).toBe(true);
    expect(reports(admin, "form-action", "https://pay.example/checkout")).toBe(true);
  });
});

describe("scripts widget (2.0)", () => {
  it("renders scripts without a nonce and without reading request headers", async () => {
    headerState.nonce = "abcdefghijklmnopqrstuv==";
    const manifest = {
      kind: "declarative",
      id: "ga",
      name: "GA",
      version: "1.0.0",
      coreApi: ">=1.48.0",
      settings: [{ key: "id", label: "ID", type: "text", default: "G-1" }],
      scripts: GA,
    } as unknown as DeclarativeManifest;
    const Widget = makeScriptsWidget("ga", manifest, { hash: await hashScripts(GA), by: "a", at: 1 });
    const out = (await (Widget as unknown as () => Promise<{ props: { children: { props: Record<string, unknown> }[] } }>)())!;
    const [external, inline] = out.props.children;
    expect(external.props.src).toBe("https://www.googletagmanager.com/gtag/js?id=G-1");
    expect(external.props.nonce).toBeUndefined();
    expect(inline.props.nonce).toBeUndefined();
  });
});
