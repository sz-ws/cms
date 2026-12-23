import { AdminLink } from "@/components/admin/AdminLink";
import { ArrowLeft } from "lucide-react";
import { guardAdminPage } from "@/lib/access-guards";
import { getLocale, getMessages } from "@/lib/i18n/server";
import type { Locale } from "@/lib/i18n/index";
import { format as fmt } from "@/lib/i18n/format";
import { AGENT_AUDIT_KEEP_DAYS, listAgentAudit, formatAuditCursor, type AgentAuditRow } from "@/ext/agent-audit";
import { plainCall } from "@/ext/agent-tool-results";
import { buildAgentToolRegistry } from "@/ext/agent-tools-runtime";
import { AuditLog } from "./AuditLog";
import { AuditFilters } from "./AuditFilters";
import { readAuditQuery, auditHref, type SearchParams } from "./audit-filter";

export const dynamic = "force-dynamic";

// docs/spec-admin-agent.md §1.3「admin 可在面板查看」與 §8 開放問題 2(「audit 表
// 要不要進 admin UI 的獨立頁」)—— 答案是要,而且是這一頁。理由:面板內折疊只看
// 得到**這一段對話**跑了什麼,而稽核要回答的是「這個站上助理做過什麼」,跨對話、
// 跨使用者、跨時間。那是另一種閱讀方式,塞進對話流裡只會兩邊都難用。
//
// admin-only 兩道關,同 /admin/agent:sidebar 入口本來就只給 admin(這一頁掛在
// 助理底下,連結在助理頁首),這裡再 guardAdminPage()。
//
// 讀取只有一種形狀(最近 N 列 + 篩選,見 src/ext/agent-audit.ts 的說明);篩選與
// 翻頁全走 URL(audit-filter.ts),沒有新的 API 端點。

// Date.now() 抽成函式呼叫:直接寫在元件 body 會被 react-hooks/purity 擋
// (同 /admin/users/page.tsx)。
function requestTimestamp(): number {
  return Date.now();
}

/**
 * 0033 之前的列沒有存那句話:用 tool 名與參數推一句。標題推不出來(內容可能已經改名或刪掉),
 * 參數被截斷、tool 已經移除的就維持 null,列表顯示 tool 名。
 */
async function withSummaries(rows: AgentAuditRow[], locale: Locale): Promise<AgentAuditRow[]> {
  if (rows.every((row) => row.summary !== null)) return rows;
  const registry = await buildAgentToolRegistry();
  return rows.map((row) => {
    const tool = row.summary === null ? registry.get(row.tool) : null;
    if (!tool) return row;
    let args: unknown = {};
    try {
      args = JSON.parse(row.args);
    } catch {
      // 截斷過的參數:說得出做了什麼動作就好。
    }
    return { ...row, summary: plainCall(tool, args, locale) ?? null };
  });
}

interface AgentAuditPageProps {
  searchParams: Promise<SearchParams>;
}

export default async function AgentAuditPage({ searchParams }: AgentAuditPageProps) {
  await guardAdminPage();
  const query = readAuditQuery(await searchParams);
  const [page, locale] = await Promise.all([listAgentAudit(query.filter), getLocale()]);
  const m = getMessages(locale);
  const now = requestTimestamp();
  const rows = await withSummaries(page.rows, locale);

  const filtered = query.view !== "all" || query.tool !== null;
  const olderHref = page.nextCursor
    ? auditHref(query, formatAuditCursor(page.nextCursor))
    : null;

  return (
    <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-5 pb-6">
      <div className="flex flex-col gap-1.5">
        <AdminLink
          href="/admin/agent"
          className="-ml-0.5 inline-flex w-fit items-center gap-1 text-[11.5px] text-ink/35 transition-colors duration-150 hover:text-ink/70"
        >
          <ArrowLeft className="size-3" />
          {m["agent.audit.back"]}
        </AdminLink>
        <h1 className="text-[21px] font-semibold tracking-[-0.015em] text-ink/90">
          {m["agent.audit.title"]}
        </h1>
        <p className="text-[13px] leading-relaxed text-ink/40">
          {fmt(m["agent.audit.subtitle"], { days: AGENT_AUDIT_KEEP_DAYS })}
        </p>
      </div>

      <AuditFilters view={query.view} tool={query.tool} />

      <AuditLog
        rows={rows}
        now={now}
        view={query.view}
        tool={query.tool}
        empty={filtered ? m["agent.audit.emptyFiltered"] : m["agent.audit.empty"]}
      />

      {olderHref && (
        <div className="flex justify-center">
          <AdminLink
            href={olderHref}
            className="inline-flex h-9 items-center rounded-[calc(8px*var(--admin-radius-scale,1))] bg-surface px-3.5 text-[13px] font-medium text-ink/70 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.06),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04))] transition-[color,box-shadow] duration-150 hover:text-ink/90 hover:shadow-[0_0_0_1px_rgba(0,0,0,0.1),0_1px_2px_-1px_rgba(0,0,0,0.06),0_2px_4px_0_rgba(0,0,0,0.04)] active:scale-[0.98]"
          >
            {m["agent.audit.older"]}
          </AdminLink>
        </div>
      )}
    </div>
  );
}
