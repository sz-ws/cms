"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { ChevronRight } from "lucide-react";
import { SidebarNav, SidebarTrigger } from "@/components/ui/intent/sidebar";
import { useT } from "@/lib/i18n/I18nProvider";
import { PageSearch, type PageSearchConfig } from "@/components/admin/PageSearch";
import { AskAssistantLink } from "@/components/admin/agent/AskAssistantLink";
import { buildBreadcrumbs } from "@/components/admin/breadcrumbs";

// Top nav bar for the admin inset: sidebar toggle + breadcrumbs derived from
// the current pathname. Kept dependency-light; no hardcoded page list.
//
// 麵包屑是自己的 next/link,不是 Intent 的 Breadcrumbs —— 後者底下是 react-aria 的
// Link,沒有 RouterProvider 就是整頁重載(同 AdminNavLink 的說明)。

interface AdminNavProps {
  menuTitles: Record<string, string>;
  /** 側欄資料夾的 href(= 第一個子頁)→ 資料夾名。當「上一層」時顯示資料夾名。 */
  folderTitles?: Record<string, string>;
  /** 1.40.0:宣告了搜尋的插件頁 → 頂欄右側的搜尋框。 */
  pageSearch?: Record<string, PageSearchConfig>;
  /** 側欄頁的 href → 分區 id:上一層在別的分區時不列(規則見 breadcrumbs.ts)。 */
  hrefSections?: Record<string, string>;
  /** AI 小幫手能用(完整管理員,而且設定好了)→ 右側的「請小幫手處理」。 */
  agent?: boolean;
}

/** 儀表板沒有可以帶過去的東西;小幫手自己的頁面不必再打開一次。 */
const canBring = (pathname: string): boolean => pathname !== "/admin" && !pathname.startsWith("/admin/agent");

export function AdminNav({ menuTitles, folderTitles = {}, pageSearch = {}, hrefSections = {}, agent = false }: AdminNavProps) {
  const pathname = usePathname();
  const entryId = useSearchParams().get("id");
  const ask = agent && canBring(pathname);
  const t = useT();
  const crumbs = buildBreadcrumbs(pathname, { menuTitles, folderTitles, hrefSections });

  return (
    <SidebarNav className="h-14 border-b border-ink/[0.07] bg-background/80 backdrop-blur-md">
      <span className="flex items-center gap-x-3">
        <SidebarTrigger className="-ml-1.5 size-8 rounded-[calc(8px*var(--admin-radius-scale,1))] text-ink/50 transition-[background-color,transform] duration-150 ease-out hover:bg-ink/[0.03] active:scale-[0.96] lg:ml-0" />
        <nav
          aria-label={t("admin.breadcrumb")}
          className="hidden items-center gap-2 text-[13px] md:flex"
        >
          {crumbs.map((c, i) => {
            const isLast = i === crumbs.length - 1;
            return (
              <span key={c.href} className="flex items-center gap-2">
                {isLast ? (
                  <span aria-current="page" className="font-medium text-ink/85">
                    {c.label}
                  </span>
                ) : (
                  <Link
                    href={c.href}
                    prefetch={false}
                    className="text-ink/60 transition-colors duration-150 hover:text-ink/85"
                  >
                    {c.label}
                  </Link>
                )}
                {!isLast && (
                  <ChevronRight aria-hidden className="size-3.5 shrink-0 text-ink/25" />
                )}
              </span>
            );
          })}
        </nav>
      </span>
      {pageSearch[pathname] || ask ? (
        <span className="ml-auto flex min-w-0 items-center gap-2">
          {pageSearch[pathname] && <PageSearch {...pageSearch[pathname]} />}
          {ask && (
            <AskAssistantLink
              path={entryId ? `${pathname}?id=${encodeURIComponent(entryId)}` : pathname}
              label={t("agent.page.ask")}
              newTab={pathname.endsWith("/edit")}
              className="h-8 shrink-0 justify-center rounded-[calc(8px*var(--admin-radius-scale,1))] px-2.5 text-[12.5px] text-ink/60 transition-[background-color,color] duration-150 hover:bg-ink/[0.04] hover:text-ink/85"
              labelClassName="hidden md:inline"
            />
          )}
        </span>
      ) : null}
    </SidebarNav>
  );
}
