import { createElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AdminDashboard } from "@/ext/core-slots";
import { fill, SlotRegistry, slotSources, type SlotFill } from "@/ext/slots";
import { Slot } from "@/components/Slot";

// 插槽 AdminDashboard:站台換掉的話,/admin 整頁交給它,核心的儀表板資料一筆都不查。

const state = vi.hoisted(() => ({ fills: [] as unknown[], aggregateCalls: 0 }));

vi.mock("@/ext/loader", () => ({
  getExtRuntime: async () => ({
    enabled: [],
    slots: new SlotRegistry(slotSources([{ id: "site", layer: "site", fills: state.fills as SlotFill[] }])),
  }),
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: () => unknown) => fn }));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => createElement("a", { href }, children),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {}, push: () => {}, prefetch: () => {} }),
  usePathname: () => "/admin",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/access-guards", () => ({ guardDashboard: async () => {} }));
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  getSessionAccess: async () => null,
}));
vi.mock("@/components/admin/dashboard/aggregate", () => ({
  getDashboardData: async () => {
    state.aggregateCalls += 1;
    throw new Error("core dashboard data should not be read");
  },
}));

const { default: DashboardPage } = await import("@/app/(admin)/admin/page");

describe("AdminDashboard slot", () => {
  beforeEach(() => {
    state.aggregateCalls = 0;
  });

  it("hands the whole page to a site that replaces it", async () => {
    const SiteDashboard = () => null;
    state.fills = [fill(AdminDashboard, { replace: SiteDashboard })];
    const element = (await DashboardPage({ searchParams: Promise.resolve({}) })) as ReactElement<{ of: unknown }>;
    expect(element.type).toBe(Slot);
    expect(element.props.of).toBe(AdminDashboard);
    expect(state.aggregateCalls).toBe(0);
  });

  it("draws the core dashboard when nobody replaces it", async () => {
    state.fills = [];
    await expect(DashboardPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("core dashboard data should not be read");
    expect(state.aggregateCalls).toBe(1);
  });
});
