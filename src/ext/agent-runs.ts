import { and, asc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentChanges, agentRuns } from "@/lib/schema";
import { adminUrlOf } from "./agent-admin-url";
import { AGENT_RUN_KEEP_MS, recordAgentToolRun } from "./agent-audit";
import type { AgentPreview } from "./agent-preview";
import { changePreview, plainCall } from "./agent-tool-results";
import type { Locale } from "@/lib/i18n/index";
import { invokeAgentTool, isRiskier, resolveToolRisk } from "./agent-tools";
import type { AgentTool, AgentToolCtx, AgentToolRegistry, AgentToolRisk, AgentToolSubject } from "./agent-tools";

// 後台助理的一次執行(run)與它準備的一組變更(change set)。表見 migrations/0029。
//
// ── 為什麼這兩樣東西在 server,對話卻不在 ───────────────────────────────────
// 對話由瀏覽器持有、每次整份送來,所以它**不能當證據**:誰都可以送一份寫著「管理員已經
// 核可」的 transcript。會影響站台的兩件事因此記在這裡:
//   · 核可 —— 只認 server 自己發出的 change set。請求只帶「哪一組、哪幾項」,執行的參數
//     從這張表讀,不從請求讀;組屬於發出它的那位管理員;每一項只執行一次。
//   · 上限 —— 一次執行會跨好幾個請求,步數與 token 記在 run 上,模型重開不了。
//
// ── 每一項只執行一次,靠的是 SQL 不是 if ────────────────────────────────────
// 決定(pending → approved / rejected)與領走(approved → running)都是帶條件的 UPDATE。
// 連按兩下、兩個分頁、重送的請求都會走到這裡,只有一個改得動那一列。領走之後要是 worker
// 中途沒了,那一項兩分鐘後標成 failed / interrupted —— 不重跑:它可能已經做到一半。
//
// ── 人核可的是當時看到的那件事 ──────────────────────────────────────────────
// 卡片可能擺了一天才被按下。發出時記著要改的那幾筆是哪一版(ChangeBasis),執行前再看一次:
// 被別人改過、或風險變高,那一項就不做(stale),並告訴模型重讀。同一組裡前面的項目改到同一筆
// 不算別人改的,但預覽得跟卡片上的一樣才繼續。

/** 人在面板上選的工作方式。模型沒有任何管道可以改它。 */
export type AgentMode = "ask" | "draft";

export interface AgentPlanStep {
  text: string;
  status: "pending" | "in_progress" | "done";
}

export interface AgentRun {
  id: string;
  userId: string;
  /** 從人上一次開口、按繼續或核可到現在,打了幾次模型。 */
  steps: number;
  /** 折算後的 token(見 agent-loop.ts 的 weighTokens)。 */
  tokens: number;
  plan: AgentPlanStep[];
  /** 同一個工具配同一組參數叫了幾次(鍵是雜湊)。站上有東西改變時歸零。 */
  calls: Record<string, number>;
  /** 每個 write tool 上一次成功執行的參數(雜湊):同一筆不連做兩次。 */
  writes: Record<string, string>;
  /** 工具太多、改成要用才載入時,這次執行已經載入的那幾個。 */
  loaded: string[];
}

/** 確認卡上的一項。id 是模型與畫面共用的短編號(c1、c2…)。 */
export interface AgentChangeItem {
  id: string;
  toolName: string;
  /** 給人看的參數:太長的字會截短(執行用的是 server 存的完整那一份)。 */
  args: unknown;
  summary: string;
  /** 動的是哪一筆(文章標題)。tool 有說才有。 */
  title?: string;
  /** 動的是哪一筆既有內容。面板用它看這位管理員是不是還有沒存的修改。 */
  entry?: { type: string; id: string };
  risk: AgentToolRisk;
  /** 會改動什麼。tool 有提供才有;沒有時卡片顯示參數。 */
  preview?: AgentPreview;
}

export interface AgentChangeSet {
  id: string;
  items: AgentChangeItem[];
}

export type AgentChangeState =
  | "staged"
  | "pending"
  | "approved"
  | "rejected"
  | "running"
  | "done"
  | "failed"
  | "stale";

/** 一項的結果(卡片用)。 */
export interface AgentChangeResult {
  id: string;
  toolName: string;
  state: AgentChangeState;
  error?: string;
  /** 結果帶著後台網址時(只收站內的 /admin/…)。 */
  adminUrl?: string;
  /** 改之前的版本還在,可以在執行紀錄復原。新增的沒有上一版,不算。 */
  undo?: boolean;
}

export interface AgentChangeDecision {
  approve: string[];
  reject: { id: string; reason?: string }[];
}

export type AgentChangeRow = typeof agentChanges.$inferSelect;

/** 卡片發出時看到的東西:要改的那幾筆的版本,與預覽的雜湊。 */
export interface ChangeBasis {
  versions: Record<string, string | number>;
  preview: string;
}

/** 做完的一項存什麼。`after`:同一組後面的項目也要動同一筆時,記下做完之後的版本。 */
interface StoredOutcome {
  /** 給模型看的結果;太長就是截短的字串。 */
  result: unknown;
  adminUrl?: string;
  undo?: true;
  after?: Record<string, string | number>;
}

/** 一組最多幾項。再多就沒有人會真的看。 */
export const CHANGE_SET_MAX_ITEMS = 25;
/** 一項的參數上限(JSON 字元)。一列要放得進 D1。 */
export const CHANGE_ARGS_MAX_CHARS = 200_000;
/** 一項的結果存多少、給模型看多少。 */
const CHANGE_RESULT_MAX_CHARS = 4_000;
const CHANGE_ERROR_MAX_CHARS = 400;
export const CHANGE_REASON_MAX_CHARS = 1_000;
/** 一個請求最多執行幾項、多久;剩下的由面板再叫一次。 */
const EXECUTE_MAX_ITEMS = 10;
const EXECUTE_MAX_MS = 20_000;
/**
 * 一個請求裡留給這些項目的 D1 查詢數。Free plan 一個請求最多 50 個,端點與開頭收尾用掉十幾個;超過的話連
 * 「這一項失敗了」都寫不進去,整組卡住兩分鐘(test/agent-read-costs.test.ts)。
 */
const EXECUTE_MAX_QUERIES = 36;
/** 一項大約幾個查詢:動站上內容的(tool 說得出動的是哪一筆)要讀、寫、記版本與搜尋索引;其他的只有領走、稽核、結果。 */
const itemQueries = (tool: AgentTool | null): number => (tool?.subject ? 12 : 3);
/** 領走之後這麼久還沒有結果,就當作中斷了。 */
const RUNNING_STALE_MS = 120_000;
/** 暫存資料留多久。 */
const KEEP_MS = AGENT_RUN_KEEP_MS;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** 穩定的短雜湊。 */
export async function shortHash(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest.slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 問 tool 這次要動哪幾筆。沒有宣告或問不到 → null。 */
export async function toolSubject(tool: AgentTool, ctx: AgentToolCtx, args: unknown): Promise<AgentToolSubject | null> {
  if (!tool.subject) return null;
  try {
    return await tool.subject(ctx, args);
  } catch (e) {
    console.error(`[agent-runs] "${tool.name}".subject failed`, e);
    return null;
  }
}

export async function changeBasis(
  subject: AgentToolSubject | null,
  preview: AgentPreview | undefined,
): Promise<ChangeBasis | null> {
  return subject?.versions
    ? { versions: subject.versions, preview: await shortHash(JSON.stringify(preview ?? null)) }
    : null;
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

interface StoredRunState {
  plan: AgentPlanStep[];
  calls: Record<string, number>;
  writes: Record<string, string>;
  loaded: string[];
}

function toRun(row: typeof agentRuns.$inferSelect): AgentRun {
  // 這一欄只有本檔寫得進去,形狀不必再驗;讀不出來就當空的(少的是計數,不是資料)。
  const state = (parseJson(row.state) ?? {}) as Partial<StoredRunState>;
  return {
    id: row.id,
    userId: row.userId,
    steps: row.steps,
    tokens: row.tokens,
    plan: state.plan ?? [],
    calls: state.calls ?? {},
    writes: state.writes ?? {},
    loaded: state.loaded ?? [],
  };
}

function stateText(run: AgentRun): string {
  const state: StoredRunState = {
    plan: run.plan,
    calls: run.calls,
    writes: run.writes,
    loaded: run.loaded,
  };
  return JSON.stringify(state);
}

/**
 * 接續這段對話的執行,或開始新的。id 從瀏覽器來,所以要對得上這位管理員;對不上、太舊、
 * 不存在都安靜地開一個新的。
 *
 * `byPerson`:人說了一句話或按了繼續。上限防的是模型自己停不下來,不是防人,所以重新算,
 * 停止的記號也拿掉。準備好但還沒給人看的變更留著 —— 上一個請求可能斷在半路。
 */
export async function openRun(userId: string, runId: string | undefined, byPerson: boolean): Promise<AgentRun> {
  const now = Date.now();
  if (runId) {
    const [row] = await db()
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), gt(agentRuns.createdAt, now - KEEP_MS)));
    if (row && !byPerson) return toRun(row);
    if (row) {
      const run = toRun(row);
      const fresh: AgentRun = {
        ...run,
        steps: 0,
        tokens: 0,
        calls: {},
        writes: {},
        plan: run.plan.every((step) => step.status === "done") ? [] : run.plan,
      };
      await saveRun(fresh, { stopRequested: 0 });
      return fresh;
    }
  }
  // 順手清掉過期的。後來沒有人再用助理的站,由一天一次的 purgeAgentLogs 清。
  await db().delete(agentRuns).where(lt(agentRuns.createdAt, now - KEEP_MS));
  await db().delete(agentChanges).where(lt(agentChanges.createdAt, now - KEEP_MS));
  const run: AgentRun = {
    id: crypto.randomUUID(),
    userId,
    steps: 0,
    tokens: 0,
    plan: [],
    calls: {},
    writes: {},
    loaded: [],
  };
  await db()
    .insert(agentRuns)
    .values({ id: run.id, userId, createdAt: now, state: stateText(run) });
  return run;
}

export async function saveRun(run: AgentRun, more: { stopRequested?: 0 } = {}): Promise<void> {
  await db()
    .update(agentRuns)
    .set({ steps: run.steps, tokens: run.tokens, state: stateText(run), ...more })
    .where(eq(agentRuns.id, run.id));
}

/** 管理員按了停止。別人的執行停不了(回 false)。 */
export async function requestStop(userId: string, runId: string): Promise<boolean> {
  const rows = await db()
    .update(agentRuns)
    .set({ stopRequested: 1 })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId)))
    .returning({ id: agentRuns.id });
  return rows.length > 0;
}

export async function isStopRequested(runId: string): Promise<boolean> {
  const [row] = await db()
    .select({ stop: agentRuns.stopRequested })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId));
  return row?.stop === 1;
}

// ---------------------------------------------------------------------------
// 準備一組變更
// ---------------------------------------------------------------------------

export const changeItemId = (row: Pick<AgentChangeRow, "seq">): string => `c${row.seq}`;

/** 收下幾項還沒執行的變更,一趟寫完,照順序編號。編號在 SQL 裡算,兩個請求同時寫也不會撞號。 */
export async function stageChanges(
  run: AgentRun,
  changes: readonly { tool: string; args: string; risk: AgentToolRisk }[],
): Promise<AgentChangeRow[]> {
  const conn = db();
  const [first, ...rest] = changes.map((change) =>
    conn.insert(agentChanges).values({
      id: crypto.randomUUID(),
      runId: run.id,
      userId: run.userId,
      seq: sql<number>`(select coalesce(max(${agentChanges.seq}), 0) + 1 from ${agentChanges} where ${agentChanges.runId} = ${run.id})`,
      createdAt: Date.now(),
      tool: change.tool,
      args: change.args,
      risk: change.risk,
      state: "staged",
    }).returning(),
  );
  return first ? (await conn.batch([first, ...rest])).flat() : [];
}

export async function stagedChanges(runId: string): Promise<AgentChangeRow[]> {
  return db()
    .select()
    .from(agentChanges)
    .where(and(eq(agentChanges.runId, runId), eq(agentChanges.state, "staged")))
    .orderBy(asc(agentChanges.seq));
}

/**
 * 把準備好的那幾項發成一組、放上確認卡。風險與 basis 都是發出當下算的 —— 卡片顯示的
 * 與之後複查時比對的,必須是同一份。
 */
export async function issueChangeSet(
  changes: readonly { row: AgentChangeRow; risk: AgentToolRisk; basis: ChangeBasis | null }[],
): Promise<string> {
  const setId = crypto.randomUUID();
  const [first, ...rest] = changes.map(({ row, risk, basis }) =>
    db()
      .update(agentChanges)
      .set({ setId, state: "pending", risk, basis: basis && JSON.stringify(basis) })
      .where(and(eq(agentChanges.id, row.id), eq(agentChanges.state, "staged"))),
  );
  if (first) await db().batch([first, ...rest]);
  return setId;
}

// ---------------------------------------------------------------------------
// 核可與執行
// ---------------------------------------------------------------------------

async function changeSetRows(setId: string, userId: string): Promise<AgentChangeRow[]> {
  return db()
    .select()
    .from(agentChanges)
    .where(and(eq(agentChanges.setId, setId), eq(agentChanges.userId, userId)))
    .orderBy(asc(agentChanges.seq));
}

/**
 * 記下人的決定。只有第一次送出算數:每一句 UPDATE 都要求那一列還是 pending,而整批是一個
 * transaction,所以第二次送出(內容不同也一樣)什麼都改不動。
 * 沒有提到的項目當作沒有核可 —— 少傳一項不能變成多做一項。
 */
async function decide(
  rows: readonly AgentChangeRow[],
  decision: AgentChangeDecision,
): Promise<"ok" | "invalid"> {
  const known = new Set(rows.map(changeItemId));
  const approve = new Set(decision.approve);
  const reasons = new Map(decision.reject.map((item) => [item.id, item.reason]));
  const named = [...approve, ...reasons.keys()];
  if (named.some((id) => !known.has(id)) || [...approve].some((id) => reasons.has(id))) {
    return "invalid";
  }
  const pending = rows.filter((row) => row.state === "pending");
  if (pending.length === 0) return "ok";
  const decidedAt = Date.now();
  const conn = db();
  const decideOn = (ids: string[], set: { state: "approved" | "rejected"; reason?: string | null }) =>
    conn
      .update(agentChanges)
      .set({ ...set, decidedAt })
      .where(and(inArray(agentChanges.id, ids), eq(agentChanges.state, "pending")));
  const isApproved = (row: AgentChangeRow) => approve.has(changeItemId(row));
  const approved = pending.filter(isApproved).map((row) => row.id);
  const [first, ...rest] = [
    // 核可的一句寫完(一組最多 CHANGE_SET_MAX_ITEMS 項);拒絕的各有各的理由。
    ...(approved.length > 0 ? [decideOn(approved, { state: "approved" })] : []),
    ...pending
      .filter((row) => !isApproved(row))
      .map((row) => {
        const reason = reasons.get(changeItemId(row))?.trim();
        return decideOn([row.id], { state: "rejected", reason: reason ? clip(reason, CHANGE_REASON_MAX_CHARS) : null });
      }),
  ];
  await conn.batch([first!, ...rest]);

  // 人看過了,這次執行的步數重新算;站上也即將改變,重複呼叫的計數跟著歸零。
  // token 不歸零:那是花掉的錢。停止的記號拿掉 —— 按停止之後送出來的那張卡,核可就是要做。
  if (approve.size > 0) {
    const [row] = await db().select().from(agentRuns).where(eq(agentRuns.id, pending[0]!.runId));
    if (row) {
      await saveRun({ ...toRun(row), steps: 0, calls: {} }, { stopRequested: 0 });
    }
  }
  return "ok";
}

/**
 * 領走一項。同一組有別項正在執行時不領:項目之間有先後,第二個請求不能插隊。管理員按了停止也不領 ——
 * 寫在同一句裡,不必每一項先另外問一次。
 */
async function claim(row: AgentChangeRow): Promise<boolean> {
  const claimed = await db()
    .update(agentChanges)
    .set({ state: "running", decidedAt: Date.now() })
    .where(
      and(
        eq(agentChanges.id, row.id),
        eq(agentChanges.state, "approved"),
        sql`not exists (select 1 from agent_changes other where other.set_id = ${row.setId} and other.state = 'running')`,
        sql`not exists (select 1 from agent_runs run where run.id = ${row.runId} and run.stop_requested = 1)`,
      ),
    )
    .returning({ id: agentChanges.id });
  return claimed.length > 0;
}

/** 記下結果。`row` 也跟著改:同一組後面的項目要看前面的做了什麼(changedSince)。 */
async function settle(
  row: AgentChangeRow,
  end: { state: "done" | "failed" | "stale"; result?: string; error?: string },
): Promise<void> {
  const outcome = { state: end.state, result: end.result ?? null, error: end.error ?? null };
  await db().update(agentChanges).set(outcome).where(eq(agentChanges.id, row.id));
  Object.assign(row, outcome);
}

const storedOutcome = (row: AgentChangeRow): StoredOutcome | undefined =>
  row.result === null ? undefined : (parseJson(row.result) as StoredOutcome | undefined);

const storedBasis = (row: AgentChangeRow): ChangeBasis | undefined =>
  row.basis === null ? undefined : (parseJson(row.basis) as ChangeBasis | undefined);

/** 卡片發出之後,這一項要動的東西變了沒有。變了就回一句給模型看的原因。 */
async function changedSince(
  row: AgentChangeRow,
  set: readonly AgentChangeRow[],
  tool: AgentTool,
  ctx: AgentToolCtx,
  args: unknown,
  subject: AgentToolSubject | null,
): Promise<string | null> {
  const basis = storedBasis(row);
  if (!basis) return null;
  const again = "Nothing was written. Read it again and prepare the change again if it still makes sense.";
  const now = subject?.versions;
  if (!now) return `could not check whether the entry is still the one the administrator saw. ${again}`;
  const ours: Record<string, string | number> = Object.assign({}, ...set.map((other) => storedOutcome(other)?.after ?? {}));
  const keys = [...new Set([...Object.keys(basis.versions), ...Object.keys(now)])];
  const untouched = keys.every((key) => now[key] === basis.versions[key]);
  if (untouched) return null;
  if (!keys.every((key) => now[key] === (Object.hasOwn(ours, key) ? ours[key] : basis.versions[key]))) {
    return `the entry was changed after this change was put up for approval. ${again}`;
  }
  // 只有同一組前面的項目動過它。各改各的可以接著做;互相影響(同一段內文改兩次)就不行。
  const preview = await shortHash(JSON.stringify((await changePreview(tool, ctx, args)) ?? null));
  return preview === basis.preview
    ? null
    : `an earlier item in the same review changed the same text, so this one would no longer do what the administrator saw. ${again}`;
}

/** 同一組還有別項要動同一筆嗎。有才需要多問一次做完之後的版本。 */
function sharesEntry(row: AgentChangeRow, set: readonly AgentChangeRow[]): boolean {
  const mine = Object.keys(storedBasis(row)?.versions ?? {});
  return set.some(
    (other) => other.id !== row.id && mine.some((key) => Object.hasOwn(storedBasis(other)?.versions ?? {}, key)),
  );
}

/** `set` 是同一組的全部項目。執行中的那一項擋著別的請求,所以這一份就是最新的。 */
async function runChange(
  row: AgentChangeRow,
  set: readonly AgentChangeRow[],
  tool: AgentTool | null,
  ctx: AgentToolCtx,
  locale: Locale,
): Promise<void> {
  const args = parseJson(row.args);
  if (!tool || tool.kind !== "write") {
    return settle(row, { state: "failed", error: "unknown_tool" });
  }
  // 按下核可之後,那一筆可能已經被發布了。比卡片上寫的更重就不做 —— 人核可的是當時看到的
  // 那件事。變輕沒有關係。
  // subject 在動手之前問:刪掉之後就查不到標題了。
  const [risk, subject] = await Promise.all([resolveToolRisk(tool, ctx, args), toolSubject(tool, ctx, args)]);
  if (isRiskier(risk, row.risk)) {
    return settle(row, { state: "stale", error: `risk is now "${risk}", it was "${row.risk}" when approved` });
  }
  const changed = await changedSince(row, set, tool, ctx, args, subject);
  if (changed) return settle(row, { state: "stale", error: changed });
  const summary = plainCall(tool, args, locale, subject);
  const outcome = await invokeAgentTool(tool, ctx, args);
  await recordAgentToolRun({
    actor: ctx.user,
    toolName: tool.name,
    kind: tool.kind,
    source: "execute",
    args,
    outcome,
    summary,
    privateText: tool.privateText,
  });
  if (outcome.ok) {
    const text = JSON.stringify(outcome.result ?? null) ?? "null";
    const adminUrl = adminUrlOf(outcome.result);
    const after = sharesEntry(row, set) ? (await toolSubject(tool, ctx, args))?.versions : undefined;
    const stored: StoredOutcome = {
      result: text.length > CHANGE_RESULT_MAX_CHARS ? clip(text, CHANGE_RESULT_MAX_CHARS) : (outcome.result ?? null),
      ...(adminUrl ? { adminUrl } : {}),
      ...(outcome.revision?.previousId ? { undo: true as const } : {}),
      ...(after ? { after } : {}),
    };
    return settle(row, { state: "done", result: JSON.stringify(stored) });
  }
  return settle(row, {
    state: "failed",
    error: clip([outcome.error, ...(outcome.issues ?? [])].join("; "), CHANGE_ERROR_MAX_CHARS),
  });
}

function toResult(row: AgentChangeRow): AgentChangeResult {
  const { adminUrl, undo } = storedOutcome(row) ?? {};
  return {
    id: changeItemId(row),
    toolName: row.tool,
    state: row.state,
    ...(row.error ? { error: row.error } : {}),
    ...(adminUrl ? { adminUrl } : {}),
    ...(undo ? { undo } : {}),
  };
}

/** 整組的結果 → 接回對話的那一段。每一項都說清楚做了沒有;不執行的理由原樣帶給模型。 */
function modelContent(rows: readonly AgentChangeRow[]): string {
  return JSON.stringify({
    reviewed: true,
    items: rows.map((row) => ({
      item: changeItemId(row),
      tool: row.tool,
      outcome: row.state === "stale" ? "not_run_changed_since_review" : row.state,
      ...(row.result ? { result: storedOutcome(row)?.result ?? null } : {}),
      ...(row.error ? { error: row.error } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
    })),
  });
}

export type ExecuteChangeSetResult =
  | { status: "not_found" }
  | { status: "invalid" }
  | {
      status: "ok";
      /** false = 還有沒做完的,用同一份請求再叫一次。 */
      done: boolean;
      items: AgentChangeResult[];
      /** done 時才有:接回對話的 tool_result。 */
      content?: string;
      /** 至少一項真的做了。 */
      changed: boolean;
    };

/**
 * 核可卡按下之後的唯一執行路徑。可以安全地重複呼叫:已經決定的不會再改,已經領走的不會
 * 再跑,回來的永遠是目前真正的狀態。
 */
export async function executeChangeSet(input: {
  setId: string;
  decision: AgentChangeDecision;
  registry: AgentToolRegistry;
  ctx: AgentToolCtx;
  /** 執行紀錄上那句話的語言。 */
  locale?: Locale;
}): Promise<ExecuteChangeSetResult> {
  const { setId, registry, ctx, locale = "en" } = input;
  const issued = await changeSetRows(setId, ctx.user.id);
  if (issued.length === 0) return { status: "not_found" };
  if ((await decide(issued, input.decision)) === "invalid") return { status: "invalid" };

  const startedAt = Date.now();
  if (issued.some((row) => row.state === "running")) {
    await db()
      .update(agentChanges)
      .set({ state: "failed", error: "interrupted: it may or may not have taken effect" })
      .where(
        and(
          eq(agentChanges.setId, setId),
          eq(agentChanges.state, "running"),
          lt(agentChanges.decidedAt, startedAt - RUNNING_STALE_MS),
        ),
      );
  }

  const set = await changeSetRows(setId, ctx.user.id);
  const approved = set.filter((row) => row.state === "approved");
  let queries = 0;
  for (const row of approved.slice(0, EXECUTE_MAX_ITEMS)) {
    const tool = registry.get(row.tool);
    queries += itemQueries(tool);
    if (Date.now() - startedAt > EXECUTE_MAX_MS || queries > EXECUTE_MAX_QUERIES) break;
    if (!(await claim(row))) {
      if (await isStopRequested(row.runId)) {
        await db()
          .update(agentChanges)
          .set({ state: "rejected", reason: "The administrator pressed stop before this item ran." })
          .where(and(eq(agentChanges.setId, setId), eq(agentChanges.state, "approved")));
      }
      break;
    }
    try {
      await runChange(row, set, tool, ctx, locale);
    } catch (e) {
      // invokeAgentTool 不會丟;走到這裡是資料庫出錯。一項壞掉不能讓其餘的沒有下文。
      console.error(`[agent-runs] change ${row.id} ("${row.tool}") failed`, e);
      await settle(row, { state: "failed", error: "internal_error" });
    }
  }

  const rows = await changeSetRows(setId, ctx.user.id);
  const done = rows.every((row) => row.state !== "approved" && row.state !== "running");
  return {
    status: "ok",
    done,
    items: rows.map(toResult),
    ...(done ? { content: modelContent(rows) } : {}),
    changed: rows.some((row) => row.state === "done"),
  };
}
