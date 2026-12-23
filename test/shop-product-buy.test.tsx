import { beforeEach, describe, expect, it, vi } from "vitest";
import { cloneElement, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fill, slotSources, type SlotSource } from "../src/ext/slots";

// 裝好商店與商品目錄就能賣(shop 0.17.0):預設的商品頁有數量與「加入購物車」。從 manifest 走到真的路由:
//   - 買得到的商品有,買不到的(沒有價格、價格不是整數、草稿)沒有;
//   - 站台自己的商品頁(overrideRegistry)不會多出一個,自己的頁面裡畫 <DetailView> 也不會;
//   - 站台可以用插槽 ShopProductBuy 換掉或拿掉;
//   - 不多讀資料庫:那一頁只讀商品那一次。

const state = vi.hoisted(() => ({
  entries: [] as Record<string, unknown>[],
  draft: false,
  locale: "en",
  reads: 0,
  enabled: [] as unknown[],
  sources: [] as unknown[],
}));

vi.mock("@/lib/i18n/server", () => ({ getLocale: async () => state.locale }));
vi.mock("@/ext/dx/views/lazy", async (actual) => ({
  ...(await actual<typeof import("../src/ext/dx/views/lazy")>()),
  PreviewBar: () => null,
}));
vi.mock("@/lib/settings", () => {
  const read = async (_key: string, fallback: unknown) => fallback;
  return { getSetting: read, getPlainSetting: read };
});
vi.mock("@/lib/datetime-server", () => ({ getSiteTimeZone: async () => "Asia/Taipei" }));
vi.mock("@/lib/forwarding-address", () => ({ currentAddress: async () => null }));
vi.mock("next/headers", () => ({ draftMode: async () => ({ isEnabled: state.draft }) }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: () => undefined,
  useRouter: () => ({ refresh: () => {} }),
  usePathname: () => "/",
}));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: ReactNode }) => createElement("a", { href }, children) }));
vi.mock("@/ext/dx/runtime", async (importActual) => ({
  ...(await importActual<typeof import("../src/ext/dx/runtime")>()),
  getContentProvider: async () => ({
    getBySlug: async (type: string, slug: string) => {
      state.reads++;
      return state.entries.find((e) => e.type === type && e.slug === slug) ?? null;
    },
  }),
}));
vi.mock("@/ext/dx/views/media-dims", async (importActual) => ({
  ...(await importActual<typeof import("../src/ext/dx/views/media-dims")>()),
  loadMediaDims: async () => new Map(),
}));
vi.mock("@/ext/loader", async () => {
  const { SlotRegistry: Registry } = await import("../src/ext/slots");
  return {
    getExtRuntime: async () => ({ enabled: state.enabled, unavailableById: new Map(), slots: new Registry(state.sources as SlotSource[]) }),
  };
});
vi.mock("@/ext/dx/theme-scope", () => ({ ExtThemeScope: ({ children }: { children: ReactNode }) => children }));

import { SlotFillBoundary } from "../src/components/SlotFillBoundary";
import { SiteLocaleProvider } from "../src/components/SiteLocaleProvider";
import { publicDetailFieldSlot } from "../src/ext/core-slots";
import { catalogManifest } from "../src/ext/commerce-kit/catalog";
import { interpretManifest } from "../src/ext/dx/interpret";
import { surfaceIds } from "../src/ext/dx/surfaces";
import { DetailView } from "../src/ext/dx/views/DetailView";
import { overrideRegistry } from "../src/ext/overrides";
import type { Locale } from "../src/lib/i18n";
import { shop } from "../extensions/shop";
import { ProductBuyBox } from "../extensions/shop/ProductBuyBox";
import { ShopProductBuy } from "../extensions/shop/slots";

const shopSource = () => slotSources([shop]);

/** 把伺服器元件解開;client 元件(ProductBuyBox、SlotFillBoundary)留給 renderToStaticMarkup。 */
async function resolveTree(node: ReactNode): Promise<ReactNode> {
  if (Array.isArray(node)) {
    // 一個一個來:Slot 用到才 import loader,同時 import 兩次時 vitest 會給真的那一份。
    const done: ReactNode[] = [];
    for (const child of node) done.push(await resolveTree(child));
    return done;
  }
  if (!isValidElement(node)) return node;
  const el = node as ReactElement<{ children?: ReactNode }>;
  if (typeof el.type === "function" && el.type !== ProductBuyBox && el.type !== SlotFillBoundary) {
    return resolveTree(await (el.type as (props: unknown) => ReactNode)(el.props));
  }
  return el.props.children === undefined ? el : cloneElement(el, {}, await resolveTree(el.props.children));
}

async function html(slug: string, locale: Locale = "en"): Promise<string> {
  state.locale = locale;
  const manifest = catalogManifest() as { id: string };
  const out = interpretManifest({ id: manifest.id, manifest: JSON.stringify(manifest), version: "1.0.0", enabled: 1 });
  if (out.status !== "ready") throw new Error(JSON.stringify(out));
  const route = (out.extension.publicRoutes ?? []).find((r) => r.match(["products", slug]) && (r as { detailOf?: string }).detailOf === "product");
  if (!route) throw new Error("no product page");
  const Page = route.component as (props: unknown) => ReactNode;
  const tree = await resolveTree(Page({ params: { slug }, searchParams: {} }));
  return renderToStaticMarkup(<SiteLocaleProvider locale={locale}>{tree}</SiteLocaleProvider>);
}
function product(slug: string, data: Record<string, unknown>, status = "published") {
  state.entries.push({ id: `id-${slug}`, type: "catalog.product", slug, status, data, createdAt: 1, updatedAt: 1 });
}

beforeEach(() => {
  state.entries = [];
  state.draft = false;
  state.reads = 0;
  state.sources = shopSource();
});

describe("the default product page", () => {
  it("has a quantity and one add-to-cart button under the price", async () => {
    product("tea", { name: "Spring tea", price: 480 });
    const page = await html("tea");
    expect(page.match(/Add to cart/g)).toHaveLength(1);
    expect(page).toContain('aria-label="Quantity"');
    expect(page).toContain("NT$ 480");
    expect(page.indexOf("480")).toBeLessThan(page.indexOf("Add to cart"));
    expect(page).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("follows the site language", async () => {
    product("tea", { name: "春茶", price: 480 });
    const page = await html("tea", "zh-Hant");
    expect(page).toContain("加入購物車");
    expect(page).not.toContain("Add to cart");
  });

  it("offers nothing the checkout would refuse", async () => {
    product("ask", { name: "Ask us" });
    product("half", { name: "Half", price: 9.5 });
    product("soon", { name: "Soon", price: 10 }, "draft");
    expect(await html("ask")).not.toContain("Add to cart");
    expect(await html("half")).not.toContain("Add to cart");
    state.draft = true;
    const preview = await html("soon");
    expect(preview).toContain("Soon");
    expect(preview).not.toContain("Add to cart");
  });

  it("reads the product no more often than a page without the shop", async () => {
    product("tea", { name: "Tea", price: 480 });
    state.sources = [];
    expect(await html("tea")).not.toContain("Add to cart");
    const without = state.reads;
    state.sources = shopSource();
    state.reads = 0;
    await html("tea");
    expect(state.reads).toBe(without);
  });

  it("a site can swap the buying block (sold out) or remove it", async () => {
    product("tea", { name: "Tea", price: 480 });
    const site = (replace: () => ReactNode): SlotSource => ({ extId: "site", layer: "site", fills: [fill(ShopProductBuy, { replace })] });
    state.sources = [...shopSource(), site(() => <p>Sold out</p>)];
    const soldOut = await html("tea");
    expect(soldOut).toContain("<p>Sold out</p>");
    expect(soldOut).not.toContain("Add to cart");
    state.sources = [...shopSource(), site(() => null)];
    expect(await html("tea")).not.toContain("Add to cart");
  });
});

describe("the slot", () => {
  it("is asked once per shown field, never for an empty one", async () => {
    product("tea", { name: "Tea", price: 480 });
    const asked: string[] = [];
    const Spy = ({ field }: { field: string }) => {
      asked.push(field);
      return null;
    };
    state.sources = [{ extId: "x", fills: [fill(publicDetailFieldSlot("catalog.product"), { after: Spy })] }];
    await html("tea");
    expect(asked).toContain("price");
    expect(asked).not.toContain("summary");
    expect(new Set(asked).size).toBe(asked.length);
  });
});

// 登記是全域的、拿不掉,所以放最後。
describe("a site with its own product page", () => {
  it("never gets a second button, even when it draws the generic view inside its own", async () => {
    product("tea", { name: "Tea", price: 480 });
    overrideRegistry.register("catalog", surfaceIds.publicDetail("catalog.product"), "detail", (props) => (
      <>
        <DetailView {...props} />
        <button type="button">Own button</button>
      </>
    ));
    const page = await html("tea");
    expect(page).toContain("Own button");
    expect(page).toContain("480");
    expect(page).not.toContain("Add to cart");
  });
});

describe("ProductBuyBox", () => {
  it("starts at one, cannot go below, and has no cart link before anything was added", () => {
    const box = renderToStaticMarkup(
      <SiteLocaleProvider locale="en">
        <ProductBuyBox productId="p" name="Tea" unitPrice={480} />
      </SiteLocaleProvider>,
    );
    expect(box).toMatch(/aria-label="One less"[^>]*disabled/);
    expect(box).toContain(">1</span>");
    expect(box).not.toContain("/shop/cart");
  });
});
