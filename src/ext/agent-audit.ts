import { and, desc, eq, lt, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentAudit, agentChanges, agentRuns, contentRevisions } from "@/lib/schema";
import type { SessionUser } from "@/lib/auth";
import type { AgentToolKind, AgentToolResult } from "./agent-tools";

// docs/spec-admin-agent.md §1.3(安全模型第三條,不可協商):
// 「每次 tool 執行(read 與 write 都記)寫入 agent_audit 表:who(userId/email)、
//  tool、args(JSON)、result 摘要、成功與否、時間。」
//
// 這支函式住 kit 層而不是 route 層,理由與 invokeAgentTool 相同:兩個端點
// (/chat 內當場執行的、/execute 由人核可後執行的)必須寫出**同一種**
// 紀錄。各寫各的,遲早會有一邊少記一個欄位,而少記的那一邊一定是比較少被看的
// 那一邊。
//
// ── 記的是「執行」,不是「LLM 說了什麼」──────────────────────────────────────
// LLM 準備了一個變更但 admin 還沒核可 —— 那不是執行,不記執行列(它在
// agent_changes,暫存)。kind='write' 而 source='chat' 的列因此只有一種意思:人選了
// 「草稿自己動手」,而那一次的風險是 draft(agent-loop.ts 的 runWrite)。agent_audit 回答的是「站上實際發生了什麼」,
// 把提案混進去會讓這張表變成「AI 想做什麼」的紀錄,兩件事的稽核價值完全不同。
//
// ── 記「讀了哪一筆」,不記「裡面寫了什麼」──────────────────────────────────────
// 結果裡有訪客寫給站方的話(表單訊息)、會員與訂單的資料。原樣記下來,刪掉那則訊息之後它還在
// 這裡,任何看得到這一頁的人也都讀得到。所以 result 只留 resultTrace 挑得出來的東西:id、
// 筆數、數字與後台網址。這是列舉法:認不得的一律不留,插件的 tool 回什麼形狀都一樣。
// 表單型別的 tool(AgentTool.privateText)連參數裡的字也不留:那是人拿來找訊息的字。
//
// ── 留多久 ──────────────────────────────────────────────────────────────────
// AGENT_AUDIT_KEEP_DAYS 天,之後由 purgeAgentLogs 刪掉(src/lib/jobs.ts,一天一次)。

/**
 * 這一列是哪條路徑產生的。spec §4 的兩個端點各對應一個值;"mcp" 是外部 AI App 經
 * /api/mcp 執行(src/ext/mcp-server.ts)—— 那裡的「人工確認」發生在 App 裡,所以要與
 * "execute" 分得開,事後才答得出「這一筆是誰在哪裡按下去的」。
 */
export type AgentAuditSource = "chat" | "execute" | "mcp";

/** args 摘要上限。夠看清「動的是哪一筆」,又不會讓一次大 payload 撐大整張表。 */
export const AGENT_AUDIT_ARGS_MAX = 2_000;
/** 執行紀錄留幾天。 */
export const AGENT_AUDIT_KEEP_DAYS = 90;
/** 助理的一次執行與它準備的變更(agent-runs.ts)留多久。 */
export const AGENT_RUN_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** 清單的結果最多記幾個 id。 */
const TRACE_IDS_MAX = 20;
/** 錯誤摘要上限。同 ai:generate 的 200 字慣例。 */
export const AGENT_AUDIT_ERROR_MAX = 200;
/** App 名稱上限。名字是 App 登記時自己報的(公開登記),截斷只是為了控制表的大小。 */
export const AGENT_AUDIT_APP_MAX = 100;
/** 那一句話的上限(摘要 300 字加標題 200 字)。 */
const AGENT_AUDIT_SUMMARY_MAX = 510;

export interface AgentAuditEntry {
  /** who。只取 id 與 email —— 稽核要的是「誰」,不是整個 session 物件。 */
  actor: Pick<SessionUser, "id" | "email">;
  toolName: string;
  kind: AgentToolKind;
  source: AgentAuditSource;
  /** 已驗證前的原始 args(驗不過也要記:那也是一次嘗試)。 */
  args: unknown;
  /** invokeAgentTool 的結果,成功與失敗都收。 */
  outcome: AgentToolResult;
  /** source = "mcp" 時,連線的 App 名稱。其餘來源省略(寫成 NULL)。 */
  app?: string;
  /** 這次做的是什麼,給人看的一句(agent-tool-results.ts 的 plainCall)。 */
  summary?: string;
  /** tool 的 privateText:參數裡的字也不記。 */
  privateText?: boolean;
}

function truncate(raw: string, max: number): string {
  return raw.length > max ? `${raw.slice(0, max)}…` : raw;
}

/**
 * 任意值 → 截斷後的 JSON 文字。
 *
 * stringify 失敗(循環參照、BigInt、含 toJSON 例外的物件)不讓整次稽核寫入跟著
 * 失敗 —— 記下「有這麼一次執行、但結果無法序列化」仍然比沒有紀錄好。
 */
function jsonSummary(value: unknown, max: number): string {
  let raw: string;
  try {
    raw = JSON.stringify(value ?? null) ?? "null";
  } catch {
    raw = "[unserializable]";
  }
  return truncate(raw, max);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 像 id、代號或站內網址的字串才留:沒有空白、只有網址用得到的英數符號、不長,也不帶查詢字串。 */
const REFERENCE_RE = /^[A-Za-z0-9_./:-]{1,120}$/;
const REFERENCE_KEYS = ["id", "status", "adminUrl"];

function reference(value: unknown): string | undefined {
  return typeof value === "string" && REFERENCE_RE.test(value) ? value : undefined;
}

/**
 * 結果 → 稽核列記的那一點點:頂層的 id 類欄位、數字與真假值;清單記筆數與每一筆的 id。
 * 其餘(標題、內文、欄位的值、巢狀的物件)都不留。什麼都挑不出來就是 null。
 */
function resultTrace(result: unknown): Record<string, unknown> | null {
  const list = (items: readonly unknown[]) => {
    const ids = items.slice(0, TRACE_IDS_MAX).flatMap((item) => (isRecord(item) ? (reference(item.id) ?? []) : []));
    return { count: items.length, ...(ids.length > 0 ? { ids } : {}) };
  };
  if (Array.isArray(result)) return list(result);
  if (!isRecord(result)) return null;
  const trace: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result)) {
    if (typeof value === "number" || typeof value === "boolean") trace[key] = value;
    else if (Array.isArray(value)) trace[key] = list(value);
    else if (REFERENCE_KEYS.includes(key) && reference(value)) trace[key] = value;
  }
  return Object.keys(trace).length > 0 ? trace : null;
}

/** 說「看哪一筆、怎麼排」的參數;其餘的字都可能是訊息裡的話。 */
const STRUCTURAL_ARGS = ["id", "field", "fields", "is", "sort", "dir", "status", "locale"];

function withoutText(value: unknown, key = ""): unknown {
  if (key === "value") return "…";
  if (typeof value === "string") return STRUCTURAL_ARGS.includes(key) && reference(value) ? value : "…";
  if (Array.isArray(value)) return value.map((item) => withoutText(item, key));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutText(v, k)]));
  return value;
}

/** 失敗原因摘要。invalid_args 一定要帶上 issues,否則「invalid_args」這五個字
 *  在事後查不出任何東西。 */
function errorSummary(outcome: Extract<AgentToolResult, { ok: false }>): string {
  const detail = outcome.issues?.length
    ? `${outcome.error}: ${outcome.issues.join("; ")}`
    : outcome.error;
  return truncate(detail, AGENT_AUDIT_ERROR_MAX);
}

/**
 * 寫一列稽核紀錄。寫下之後不再改;只有 purgeAgentLogs 會刪,而且只刪過了期限的。
 *
 * best-effort(失敗只 console.error,不 throw):呼叫端已經執行完了 —— 對一個
 * 已經寫進 DB 的 write 而言,這裡再 throw 只會讓 admin 看到一個錯誤訊息,而動作
 * 其實已經發生,那是比「稽核少一列」更糟的假象。失敗會留在 log 裡(表不存在 =
 * migration 沒套用,那是部署問題,應該在 log 就看得到)。
 */
export async function recordAgentToolRun(entry: AgentAuditEntry): Promise<void> {
  const { outcome } = entry;
  try {
    const trace = outcome.ok ? resultTrace(outcome.result) : null;
    await db()
      .insert(agentAudit)
      .values({
        id: crypto.randomUUID(),
        at: Date.now(),
        userId: entry.actor.id,
        userEmail: entry.actor.email,
        tool: entry.toolName,
        kind: entry.kind,
        source: entry.source,
        args: jsonSummary(entry.privateText ? withoutText(entry.args) : entry.args, AGENT_AUDIT_ARGS_MAX),
        ok: outcome.ok ? 1 : 0,
        result: trace ? JSON.stringify(trace) : null,
        error: outcome.ok ? null : errorSummary(outcome),
        app: entry.app ? truncate(entry.app, AGENT_AUDIT_APP_MAX) : null,
        summary: entry.summary ? truncate(entry.summary, AGENT_AUDIT_SUMMARY_MAX) : null,
        revisionId: outcome.ok ? (outcome.revision?.id ?? null) : null,
        previousRevisionId: outcome.ok ? (outcome.revision?.previousId ?? null) : null,
      });
  } catch (e) {
    console.error(`[agent-audit] failed to record "${entry.toolName}"`, e);
  }
}

/**
 * 刪掉過了期限的:執行紀錄 AGENT_AUDIT_KEEP_DAYS 天,助理的執行與變更 AGENT_RUN_KEEP_MS(平常開新的
 * 執行時就清,這裡管的是後來沒有人再用助理的站)。三句都走時間索引,只讀到要刪的那幾列。回傳刪了幾列。
 */
export async function purgeAgentLogs(now: number): Promise<number> {
  const conn = db();
  const results = await conn.batch([
    conn.delete(agentAudit).where(lt(agentAudit.at, now - AGENT_AUDIT_KEEP_DAYS * 24 * 60 * 60 * 1000)),
    conn.delete(agentRuns).where(lt(agentRuns.createdAt, now - AGENT_RUN_KEEP_MS)),
    conn.delete(agentChanges).where(lt(agentChanges.createdAt, now - AGENT_RUN_KEEP_MS)),
  ]);
  return results.reduce((sum, result) => sum + result.meta.changes, 0);
}

// ── 讀取 ────────────────────────────────────────────────────────────────────
// spec §1.3 的最後一句:「admin 可在面板查看」。這裡是那句話的資料層;頁面在
// src/app/(admin)/admin/agent/audit/。讀取只有這一種形狀 —— **最近 N 列 + 篩選**,
// 走 agent_audit_at_desc 索引。沒有「依 id 取單列」:稽核是拿來翻的,不是拿來
// 連結的;沒有 COUNT:總數這個數字每看一次都要掃全表,
// 而它回答不了任何「發生了什麼」的問題。

/** 篩選條件。全部可省略 = 最近 N 列。 */
export interface AgentAuditFilter {
  kind?: AgentToolKind;
  source?: AgentAuditSource;
  /** true = 只看成功;false = 只看失敗;省略 = 都看。 */
  ok?: boolean;
  /** 精確比對 tool 名稱(面板點某個 tool 進來看它的歷史)。 */
  tool?: string;
  /** keyset 游標:只取比它更早的列。來自上一頁的 `nextCursor`。 */
  cursor?: AgentAuditCursor;
  /** 每頁列數,預設 50,上限 200。 */
  limit?: number;
}

/**
 * keyset 游標。`at` 是 epoch ms,一毫秒內兩次 tool 執行並非不可能(loop 內連續
 * 兩個 read),所以第二個鍵 `id` 負責同毫秒內的順序 —— 沒有它,翻頁會在毫秒邊界
 * 漏列或重複。offset 分頁在這張表上不對:新列一直從頂端進來,offset 會漂。
 */
export interface AgentAuditCursor {
  at: number;
  id: string;
}

/**
 * 復原這一列需要的東西(0028)。復原本身不在這裡:頁面拿它呼叫內容自己的還原端點
 * (dx/crud.ts 的 revisions/:revId/restore),權限與副作用都是那一條的。
 */
export interface AgentAuditUndo {
  /** 內容型別拆成兩段,組端點網址用(`<extId>.<typeName>`)。 */
  extId: string;
  typeName: string;
  contentId: string;
  /** 這次執行寫出的版本。端點用它確認「之後沒有人改過」。 */
  revisionId: string;
  /** 寫入前的那一版。 */
  previousRevisionId: string;
  /** 之後又有新的版本(有人改過,或已經復原過):不給按鈕,說明原因。 */
  changedSince: boolean;
}

export interface AgentAuditRow {
  id: string;
  at: number;
  userId: string;
  userEmail: string;
  tool: string;
  kind: AgentToolKind;
  source: AgentAuditSource;
  args: string;
  ok: boolean;
  result: string | null;
  error: string | null;
  /** source = "mcp" 的列才有:那個 App 的名字。 */
  app: string | null;
  /** 這次做的是什麼。0033 之前的列是 null。 */
  summary: string | null;
  /** 改了一筆既有內容、而且前後兩版都還在才有;其餘(查詢、建立、刪除、版本已修剪)是 null。 */
  undo: AgentAuditUndo | null;
}

export interface AgentAuditPage {
  rows: AgentAuditRow[];
  /** 還有更早的列時給下一頁的游標;沒有就是 null。 */
  nextCursor: AgentAuditCursor | null;
}

export const AGENT_AUDIT_PAGE_DEFAULT = 50;
export const AGENT_AUDIT_PAGE_MAX = 200;

/** URL 用的游標編碼:`<at>.<id>`。id 是 UUID(無「.」),故第一個「.」就是分界。 */
export function formatAuditCursor(cursor: AgentAuditCursor): string {
  return `${cursor.at}.${cursor.id}`;
}

/** 解不開就回 null(當作沒有游標),不 throw —— 這是從 URL 來的字串。 */
export function parseAuditCursor(raw: string | null | undefined): AgentAuditCursor | null {
  if (!raw) return null;
  const dot = raw.indexOf(".");
  if (dot <= 0 || dot === raw.length - 1) return null;
  const at = Number(raw.slice(0, dot));
  const id = raw.slice(dot + 1);
  if (!Number.isSafeInteger(at) || at < 0 || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return { at, id };
}

/**
 * 稽核列 id → 復原需要的東西。另開一次查詢而不是 join 進列表:版本表讀不到時,紀錄照樣看得到,
 * 只是沒有復原。id 用 json_each 傳(D1 一句最多綁 100 個參數,一頁最多 200 列)。
 */
async function undoTargets(auditIds: readonly string[]): Promise<Map<string, AgentAuditUndo>> {
  const targets = new Map<string, AgentAuditUndo>();
  if (auditIds.length === 0) return targets;
  try {
    const rows = await db()
      .select({
        auditId: agentAudit.id,
        revisionId: contentRevisions.id,
        contentId: contentRevisions.contentId,
        type: contentRevisions.type,
        previousRevisionId: agentAudit.previousRevisionId,
        newestId: sql<string>`(SELECT n.id FROM content_revisions n WHERE n.content_id = ${contentRevisions.contentId} ORDER BY n.created_at DESC, n.id DESC LIMIT 1)`,
      })
      .from(agentAudit)
      .innerJoin(contentRevisions, eq(contentRevisions.id, agentAudit.revisionId))
      .where(
        and(
          sql`${agentAudit.id} IN (SELECT value FROM json_each(${JSON.stringify(auditIds)}))`,
          sql`EXISTS (SELECT 1 FROM content_revisions p WHERE p.id = ${agentAudit.previousRevisionId})`,
        ),
      );
    for (const row of rows) {
      const dot = row.type.indexOf(".");
      if (dot <= 0 || !row.previousRevisionId) continue;
      targets.set(row.auditId, {
        extId: row.type.slice(0, dot),
        typeName: row.type.slice(dot + 1),
        contentId: row.contentId,
        revisionId: row.revisionId,
        previousRevisionId: row.previousRevisionId,
        changedSince: row.newestId !== row.revisionId,
      });
    }
  } catch (e) {
    console.error("[agent-audit] undo lookup failed", e);
  }
  return targets;
}

export async function listAgentAudit(
  filter: AgentAuditFilter = {},
): Promise<AgentAuditPage> {
  const limit = Math.min(
    AGENT_AUDIT_PAGE_MAX,
    Math.max(1, Math.floor(filter.limit ?? AGENT_AUDIT_PAGE_DEFAULT)),
  );
  const where: SQL[] = [];
  if (filter.kind) where.push(eq(agentAudit.kind, filter.kind));
  if (filter.source) where.push(eq(agentAudit.source, filter.source));
  // 寫成常數不綁參數:partial index(agent_audit_failed,WHERE ok = 0)要在準備語句時就對得上。
  if (filter.ok !== undefined) where.push(filter.ok ? sql`${agentAudit.ok} = 1` : sql`${agentAudit.ok} = 0`);
  if (filter.tool) where.push(eq(agentAudit.tool, filter.tool));
  if (filter.cursor) {
    const { at, id } = filter.cursor;
    // (at, id) 嚴格小於游標 —— 同毫秒的列以 id 排序決定先後(見 AgentAuditCursor)。
    where.push(
      or(
        lt(agentAudit.at, at),
        and(eq(agentAudit.at, at), lt(agentAudit.id, id)),
      )!,
    );
  }

  // 多取一列判斷「還有沒有下一頁」,比多打一次 COUNT 便宜且不會漂。
  const rows = await db()
    .select()
    .from(agentAudit)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(agentAudit.at), desc(agentAudit.id))
    .limit(limit + 1);

  const shown = rows.slice(0, limit);
  const undo = await undoTargets(shown.filter((r) => r.previousRevisionId !== null).map((r) => r.id));
  const page = shown.map((r) => ({
    id: r.id,
    at: r.at,
    userId: r.userId,
    userEmail: r.userEmail,
    tool: r.tool,
    kind: r.kind,
    source: r.source,
    args: r.args,
    ok: r.ok === 1,
    result: r.result,
    error: r.error,
    app: r.app,
    summary: r.summary,
    undo: undo.get(r.id) ?? null,
  }));
  const last = page[page.length - 1];
  return {
    rows: page,
    nextCursor: rows.length > limit && last ? { at: last.at, id: last.id } : null,
  };
}
