import { z } from "zod";
import type { SessionUser } from "@/lib/auth";
import type { Locale } from "@/lib/i18n/index";
import type { LocalizedString } from "@/lib/i18n/localized";
import { runAsAgentWrite, type AgentWriteScope, type CapturedRevision, type WriteOrigin } from "@/lib/write-origin";
import type { AgentDisplay } from "./agent-display";
import type { AgentPreview } from "./agent-preview";
import type { CoreServices } from "./services";

// docs/spec-admin-agent.md §2:行動層(agent tool registry)。
//
// 這一層存在的理由,是把「AI 能做什麼」變成一份可列舉、可驗證、可標注權限的清單,
// 而不是散在 prompt 裡的口頭約定。registry 形狀照 providers.ts(spec §2 明言同模式):
// 註冊 / 取得 / 列表,重複 name 一律 throw —— 兩個同名 tool 意味著 LLM 呼叫到哪一個
// 取決於註冊順序,那是連測試都寫不出斷言的不確定行為,寧可在載入期就炸掉
// (同 defineExtension 對重複 id、ProviderRegistry 對重複 provider id 的態度)。
//
// `kind` 是 spec §1 安全模型的載體,不是分類標籤:read 可在 agent loop 內直接執行,
// write 要人核可。原本的規則是「write 永遠只能變成提案,自動核可是不存在的功能」;
// 這條規則是**刻意**改窄的:人在面板選了「草稿自己動手」之後,而且 server 當下判定這
// 一次的風險是 `draft`(訪客看不到、改得回來),才會直接執行。`live` 與 `sensitive` 沒有
// 任何模式可以自動執行。理由:一次處理二十篇草稿時,逐張確認只會讓人閉著眼睛按下去,
// 而草稿存檔有稽核、有版本可以退。風險見下面的 AgentToolRisk。

/**
 * tool 執行時拿得到的東西。形狀刻意與 ApiCtx(types.ts)對齊 —— 讓 extension 之後
 * (Phase E)把既有 API handler 的邏輯直接搬進 tool 不必改形狀 —— 但保持獨立宣告,
 * 因為兩者的來源不同:ApiCtx 由 /api/ext 派發器建立、scope 綁在被呼叫的 extension;
 * AgentToolCtx 由 agent 端點建立,而且 Phase C 起會多帶 audit 所需的脈絡。
 */
export interface AgentToolCtx {
  user: SessionUser;
  services: CoreServices;
}

export type AgentToolKind = "read" | "write";

/**
 * 一次 write 的風險,由輕到重:
 *   draft     —— 訪客看不到,而且改得回來(建草稿、改一筆未發布的草稿)
 *   live      —— 訪客看得到(發布、改已發布的內容、一般設定)
 *   sensitive —— 錢、刪除、權限、寄信、腳本
 *
 * **由 server 依當下的資料判定**(resolveToolRisk),不看模型怎麼說。
 */
export type AgentToolRisk = "draft" | "live" | "sensitive";

const RISK_ORDER: Record<AgentToolRisk, number> = { draft: 0, live: 1, sensitive: 2 };

/** a 比 b 更重嗎。 */
export function isRiskier(a: AgentToolRisk, b: AgentToolRisk): boolean {
  return RISK_ORDER[a] > RISK_ORDER[b];
}

/** 一次 write 呼叫要動的是什麼(AgentTool.subject)。 */
export interface AgentToolSubject {
  /** 給人認的名字,例:文章標題。確認卡用它分辨「更新一筆文章」是哪一篇。 */
  title?: string;
  /**
   * 這次呼叫在做什麼(後台語言),蓋過 summarize。給「要查了站上的資料才說得清楚」的 tool 用,例:
   * 參數只有型別代號,畫面上要寫那個型別的名字。
   */
  summary?: string;
  /** 動的是哪一筆既有內容。面板用它看這位管理員是不是正開著那一筆、還有沒存的修改。 */
  entry?: { type: string; id: string };
  /** 會被改到的每一筆 → 它現在的版本(例:id → updatedAt)。新增的不用列。 */
  versions?: Record<string, string | number>;
}

export interface AgentTool {
  /** 全域唯一。慣例見 AGENT_TOOL_NAME_RE 與 spec §2 例子(content.<type>.list)。 */
  name: string;
  /** 給 LLM 看的:何時該用、參數語意。空字串 = 這個 tool 對 LLM 不存在,故拒收。 */
  description: string;
  kind: AgentToolKind;
  /**
   * 給人看的名字,例:「搜尋內容」。面板的進度、用過的工具與執行紀錄顯示它,不顯示 `name`。
   * read tool 用;write tool 有 summarize,說得更清楚。省略 = 顯示 `name`。
   */
  label?: LocalizedString;
  /**
   * write tool 會不會蓋掉或刪掉既有資料(1.59.0)。省略 = 會 —— 保守的那一邊。
   *
   * 只是給外部 AI App 的提示(MCP 的 annotations.destructiveHint,見 mcp-server.ts):
   * App 據此決定要不要在呼叫前多警告一次使用者。**不改變任何執行規則** —— write 照舊只在
   * 面板的確認卡或有寫入權限的連線上執行。只新增資料的 tool(例:content.*.create)寫 false。
   * read tool 忽略這個欄位。
   */
  destructive?: boolean;
  /**
   * write tool 這一次的風險(見 AgentToolRisk)。省略 = `sensitive` —— 沒說的就當最重。
   * 函式版拿得到 ctx 與參數,用來回答「這一筆現在是草稿還是已發布」;它 throw 或回了
   * 不認得的值,一樣當 `sensitive`。read tool 忽略這個欄位。
   */
  risk?: AgentToolRisk | ((ctx: AgentToolCtx, args: unknown) => Promise<AgentToolRisk>);
  /**
   * 只在後台面板提供,AI 連線(MCP)不列出、也不接受呼叫。面板上不論哪一種工作方式、風險
   * 怎麼寫,都一定先出確認卡,給人看完預覽才執行;AI 連線的 write 是叫了就做。預覽是必要的那些動作(裝一個區塊、改設定)標 true。
   */
  panelOnly?: boolean;
  /**
   * 這次呼叫要動的是哪幾筆、各是什麼版本(write tool 用)。**只讀、不寫**。
   *
   * 確認卡發出時記下版本,按下核可、真的執行之前再問一次:中間被別人改過就不執行,並告訴
   * 助理重讀 —— 不然等了十分鐘才核可的那一張,會安靜地蓋掉這十分鐘裡的修改。沒有它的 tool
   * 不做這個檢查。
   */
  subject?(ctx: AgentToolCtx, args: unknown): Promise<AgentToolSubject>;
  /**
   * 一次呼叫改很多筆的 write:拆成一筆一次的參數(同一個 tool 再叫一次的參數)。面板因此能
   * 逐筆預覽、逐筆取消勾選,而且每一筆各有稽核列與版本,可以單獨復原。省略 = 不拆。
   */
  split?(args: unknown): unknown[];
  /** 結果太長被截斷時,多告訴模型一種更好的讀法(read tool 用),例:只讀內文的某一段。 */
  moreHint?: string;
  /**
   * 這個 tool 讀的是別人寄給站方的訊息(公開表單的收件匣)。執行紀錄因此不記參數裡的字與那一筆的
   * 標題,只記是哪一筆(agent-audit.ts)。
   */
  privateText?: true;
  /** args 驗證。Phase B 會轉成 JSON Schema 餵給 LLM。 */
  schema: z.ZodType;
  execute(ctx: AgentToolCtx, args: unknown): Promise<unknown>;
  /**
   * 確認卡的人話摘要(admin 介面語言)。省略 → 退回 description 第一句 + args 預覽。
   *
   * 為什麼要有這個方法:description 是寫給 LLM 看的英文,而確認卡那一行是 admin
   * **按下「確認執行」之前唯一讀到的字**。對一個繁中後台來說,那一行不該是英文。
   *
   * 收到的 args 是 **LLM 送來的原樣** —— agent-loop.ts 收下變更前會先過一次
   * schema,但傳進來的不是 schema 整理過的那一份。
   * 實作必須逐欄防禦性讀取(readStringArg 之類),任何欄位缺失都要生得出一句合理的
   * 話,而且**絕不 throw**:摘要炸掉會讓 admin 面前那張卡失去它唯一的說明。
   * 真的 throw 或回空字串時,loop 會退回推導版摘要 —— 但那是保險絲,不是設計。
   */
  summarize?(args: unknown, locale: Locale): string;
  /**
   * 這份結果長什麼樣(admin 介面語言)。省略 → 只有摺疊的工具清單,沒有卡片。
   *
   * 為什麼呈現由 tool 宣告而不是由模型宣告:給模型一個「畫個圖」的 tool,等於讓
   * 它把自己寫的數字畫成圖表 —— 而圖表最強的一件事就是讓數字看起來像事實。這裡
   * 反過來,是 tool 拿**自己剛跑完的結果**去產生 widget spec,模型從頭到尾碰不到
   * 那些數字(見 agent-display.ts 檔頭)。
   *
   * 與 summarize 的關鍵差別在**收到的東西可不可信**:summarize 拿到的是 LLM 的
   * 原始 input;display
   * 拿到的是**這個 tool 自己 run() 剛回傳的結果** —— 形狀由作者自己決定,已經是
   * 可信的。但**防禦性要求一模一樣**:結果可能因為 DB 沒資料而是空的、可能因為
   * 上游改了形狀而不是預期的樣子,實作必須逐欄防禦性讀取,拿不出東西就回
   * `undefined`,**絕不 throw**。throw 會被 loop 的保險絲吞掉(那筆 log 就沒有
   * display),但那是保險絲,不是設計。
   *
   * 回傳值還要再過 `agentDisplaySchema`(agent-loop):不合法的形狀一律丟掉,
   * 不畫半殘的卡。失敗或被截斷的結果不會走到這裡 —— 那份資料本來就不完整。
   */
  display?(result: unknown, locale: Locale): AgentDisplay | undefined;
  /**
   * 送出確認卡之前的檢查(1.70.0;write tool 用)。回一句話 = 這份參數現在執行一定失敗,
   * 原因是這句話;回 null = 可以提案。
   *
   * 沒有它的 write tool 只驗 schema,其餘的錯誤要等 admin 按下核可才出現。對「指到
   * 既有資料的某一處」這類 tool(例:改內文的第幾段),那等於讓 admin 去按一張注定失敗的
   * 卡。有 check 的 tool,loop 先問它;有問題就把那句話當成工具錯誤還給模型重來,admin
   * 看不到那張卡。**只讀、不寫**:它跑在確認之前。
   */
  check?(ctx: AgentToolCtx, args: unknown): Promise<string | null>;
  /**
   * 確認卡上的「會改動什麼」(1.70.0;write tool 用,見 agent-preview.ts)。省略或回
   * undefined → 卡片照舊顯示參數表。跟 check 一樣跑在確認之前,**只讀、不寫**;回傳值還要
   * 過 agentPreviewSchema,不合的整份丟掉。
   */
  preview?(ctx: AgentToolCtx, args: unknown): Promise<AgentPreview | undefined>;
}

/**
 * summarize 專用的防禦性欄位讀取:非物件 / 缺鍵 / 型別不對一律回空字串。
 *
 * 存在的理由就是上面那句「args 未經驗證」。把它放在契約旁邊而不是各自實作一份,
 * 是因為每個 summarize 作者都會遇到同一個陷阱(`(args as {id:string}).id` 在模型
 * 少填一個欄位時就是 undefined,接著 `.slice()` 一炸,卡片就白了)。
 */
export function readStringArg(args: unknown, key: string): string {
  if (typeof args !== "object" || args === null) return "";
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

/**
 * 點分小寫識別字,至少兩段。段內允許底線,因為 content type key 的 `.`(如
 * gallery.item)在 tool name 裡會被壓成 `_`(gallery_item)、連字號壓成 `__` ——
 * 見 dx/agent-tools.ts 的 contentToolSlug,那裡說明了為什麼不會撞名。
 */
export const AGENT_TOOL_NAME_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
// 生成出來的最長 name 是 `content.<extId>_<typeName>.update`,在 id/type name 各自
// 頂到上限時是 78 字。留出餘裕,免得某天多一個字的動詞讓合法 manifest 生不出 tool。
const MAX_TOOL_NAME_LENGTH = 96;

/** 錯誤摘要上限。同 ai:generate 的 200 字慣例(spec-ai-capability.md)。 */
const ERROR_SUMMARY_MAX = 200;

function assertToolShape(tool: AgentTool): void {
  if (
    tool.name.length > MAX_TOOL_NAME_LENGTH ||
    !AGENT_TOOL_NAME_RE.test(tool.name)
  ) {
    throw new Error(`[agent-tools] invalid tool name "${tool.name}"`);
  }
  if (tool.description.trim().length === 0) {
    throw new Error(
      `[agent-tools] tool "${tool.name}" has an empty description`,
    );
  }
}

/**
 * 建 tool 的唯一入口。存在的理由是結構性地保證「args 一定先過 schema 才進 run」:
 * 若讓每個 tool 自己實作 execute(ctx, args: unknown),遲早有人直接把 args 當成
 * 已驗證的形狀用,而那個洞會出現在一個可以寫 DB 的 write tool 上。這裡把 parse
 * 綁進 execute,run 收到的就是 schema 的輸出型別。
 *
 * parse 會 throw —— 這是刻意的:呼叫端請走 invokeAgentTool(把 throw 收斂成
 * { ok:false }),或自行 try/catch。tool 本身不吞錯誤,否則錯誤會變成「看起來成功
 * 的空結果」,審計紀錄也就跟著失真。
 */
export function defineAgentTool<S extends z.ZodType>(def: {
  name: string;
  description: string;
  kind: AgentToolKind;
  /** 見 AgentTool.label。 */
  label?: LocalizedString;
  /** 見 AgentTool.destructive。 */
  destructive?: boolean;
  /** 見 AgentTool.risk。函式收到的是驗過 schema 的參數;schema 沒過就是 sensitive。 */
  risk?: AgentToolRisk | ((ctx: AgentToolCtx, args: z.output<S>) => Promise<AgentToolRisk>);
  /** 見 AgentTool.panelOnly。 */
  panelOnly?: boolean;
  /** 見 AgentTool.subject。收到的是驗過 schema 的參數。 */
  subject?: (ctx: AgentToolCtx, args: z.output<S>) => Promise<AgentToolSubject>;
  /** 見 AgentTool.split。收到的是驗過 schema 的參數。 */
  split?: (args: z.output<S>) => z.input<S>[];
  /** 見 AgentTool.moreHint。 */
  moreHint?: string;
  schema: S;
  run: (ctx: AgentToolCtx, args: z.output<S>) => Promise<unknown>;
  /**
   * 見 AgentTool.summarize。args 刻意**不**用 z.output<S> —— 那會讓作者以為自己
   * 拿到的是驗過的形狀,而摘要跑在唯一沒有 parse 的時點上。
   */
  summarize?: (args: unknown, locale: Locale) => string;
  /**
   * 見 AgentTool.display。result 同樣用 unknown 而不是 run 的回傳型別:TypeScript
   * 推不出 `run` 的回傳(它宣告成 Promise<unknown>),而假裝推得出來只會讓作者
   * 少寫那幾行防禦性讀取 —— 這個函式跑在渲染卡片的最後一哩,炸掉就是一張白卡。
   */
  display?: (result: unknown, locale: Locale) => AgentDisplay | undefined;
  /** 見 AgentTool.check。收到的是驗過 schema 的參數;schema 沒過時由這裡回報,不會叫到它。 */
  check?: (ctx: AgentToolCtx, args: z.output<S>) => Promise<string | null>;
  /** 見 AgentTool.preview。收到的是驗過 schema 的參數;schema 沒過就沒有預覽。 */
  preview?: (ctx: AgentToolCtx, args: z.output<S>) => Promise<AgentPreview | undefined>;
}): AgentTool {
  const { risk } = def;
  const tool: AgentTool = {
    name: def.name,
    description: def.description,
    kind: def.kind,
    schema: def.schema,
    // async 是刻意的:parse 失敗要走 rejected promise,而不是同步 throw ——
    // 回傳型別寫著 Promise,呼叫端就有權只用 .catch()/await 攔錯。
    execute: async (ctx, args) => def.run(ctx, def.schema.parse(args)),
    ...(def.label ? { label: def.label } : {}),
    ...(def.destructive === undefined ? {} : { destructive: def.destructive }),
    ...(risk === undefined
      ? {}
      : {
          risk:
            typeof risk === "string"
              ? risk
              : async (ctx: AgentToolCtx, args: unknown) => {
                  const parsed = def.schema.safeParse(args);
                  return parsed.success ? risk(ctx, parsed.data) : "sensitive";
                },
        }),
    ...(def.panelOnly ? { panelOnly: true } : {}),
    ...(def.moreHint ? { moreHint: def.moreHint } : {}),
    ...(def.subject
      ? { subject: async (ctx: AgentToolCtx, args: unknown) => def.subject!(ctx, def.schema.parse(args)) }
      : {}),
    ...(def.split
      ? {
          split: (args: unknown) => {
            const parsed = def.schema.safeParse(args);
            return parsed.success ? def.split!(parsed.data) : [args];
          },
        }
      : {}),
    ...(def.summarize ? { summarize: def.summarize } : {}),
    ...(def.display ? { display: def.display } : {}),
    ...(def.preview
      ? {
          preview: async (ctx: AgentToolCtx, args: unknown) => {
            const parsed = def.schema.safeParse(args);
            return parsed.success ? def.preview!(ctx, parsed.data) : undefined;
          },
        }
      : {}),
    ...(def.check
      ? {
          check: async (ctx: AgentToolCtx, args: unknown) => {
            const parsed = def.schema.safeParse(args);
            if (!parsed.success) {
              return parsed.error.issues
                .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
                .join("; ");
            }
            return def.check!(ctx, parsed.data);
          },
        }
      : {}),
  };
  assertToolShape(tool);
  return tool;
}

export interface AgentToolRegistry {
  register(tool: AgentTool): void;
  /** 找不到 → null(呼叫端據此回 unknown_tool,不 throw)。 */
  get(name: string): AgentTool | null;
  /** 省略 kind = 全部。回傳依 name 排序,讓餵給 LLM 的清單順序穩定。 */
  list(kind?: AgentToolKind): AgentTool[];
  names(): string[];
}

export class AgentToolRegistryImpl implements AgentToolRegistry {
  private readonly byName = new Map<string, AgentTool>();

  register(tool: AgentTool): void {
    // 形狀在此重驗一次:tool 未必都經 defineAgentTool 建立(Phase E 的 extension
    // 可以手寫物件),registry 是所有來源的共同關口。
    assertToolShape(tool);
    if (this.byName.has(tool.name)) {
      throw new Error(`[agent-tools] duplicate tool name "${tool.name}"`);
    }
    this.byName.set(tool.name, tool);
  }

  registerAll(tools: readonly AgentTool[]): void {
    for (const tool of tools) this.register(tool);
  }

  get(name: string): AgentTool | null {
    return this.byName.get(name) ?? null;
  }

  list(kind?: AgentToolKind): AgentTool[] {
    const all = [...this.byName.values()];
    const filtered = kind ? all.filter((t) => t.kind === kind) : all;
    return [...filtered].sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  names(): string[] {
    return this.list().map((t) => t.name);
  }
}

/**
 * 這一次呼叫的風險。**唯一的判定點**:loop 決定要不要直接執行、確認卡顯示什麼、按下核可
 * 之後真的執行前的複查,都問這一支。
 *
 * 保守是設計的重點:沒宣告、參數過不了 schema、判定函式 throw、回了不認得的字,
 * 一律 `sensitive`。永不 throw。
 */
export async function resolveToolRisk(
  tool: AgentTool,
  ctx: AgentToolCtx,
  args: unknown,
): Promise<AgentToolRisk> {
  const declared = tool.risk;
  if (declared === undefined) return "sensitive";
  let risk: unknown = declared;
  if (typeof declared === "function") {
    try {
      // defineAgentTool 的判定函式自己會先過 schema;手寫的 tool 不一定,所以這裡先擋。
      if (!tool.schema.safeParse(args).success) return "sensitive";
      risk = await declared(ctx, args);
    } catch (e) {
      console.error(`[agent-tools] "${tool.name}".risk failed`, e);
      return "sensitive";
    }
  }
  return risk === "draft" || risk === "live" ? risk : "sensitive";
}

/** invokeAgentTool 的結果。永不 throw,同 AiGenerateResult 哲學。 */
export type AgentToolResult =
  /**
   * revision:這次執行寫出的內容版本(稽核列記下它,復原用)。沒寫內容就沒有;一次寫了不只
   * 一筆也沒有 —— 只復原其中一筆會讓人以為整件事都退回去了。
   */
  | { ok: true; result: unknown; revision?: CapturedRevision }
  | { ok: false; error: string; issues?: string[] };

/** 資料庫自己的錯誤(drizzle 會把整句 SQL 與裡面的值放進 message)。那不是寫給模型或站外的人看的。 */
const DATABASE_ERROR_RE = /^Failed query:|\bD1_[A-Z_]*ERROR\b|\bSQLITE_[A-Z]+\b/;
export const DATABASE_ERROR_SUMMARY =
  "The site's database could not do this. If it was a change, read the current state before trying again.";

export function summarizeError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  if (DATABASE_ERROR_RE.test(raw)) return DATABASE_ERROR_SUMMARY;
  return raw.length > ERROR_SUMMARY_MAX
    ? `${raw.slice(0, ERROR_SUMMARY_MAX)}…`
    : raw;
}

/**
 * 執行一個 tool 並把所有失敗收斂成 { ok:false, error }。
 *
 * 為什麼要有這個 wrapper 而不是讓呼叫端直接 tool.execute():agent 端點(Phase C)
 * 每一次執行都要記 audit,而 audit 需要「成功與否 + 可讀的失敗原因」這組固定形狀。
 * 把它定在這裡,兩個端點(/chat 的 read 與 /execute 的 write)就不可能各記各的。
 * 錯誤字串截 200 字,與 ai:generate 的上游錯誤摘要慣例一致。
 *
 * `origin`:誰在用這個 tool。省略 = 後台助理;/api/mcp 傳連線。執行期間寫的內容,版本歷史
 * 都記在這個來源與 ctx.user 頭上(src/lib/write-origin.ts)。
 *
 * 注意:本函式**不**檢查 kind 與 risk —— 「這個 write 現在可不可以執行」是呼叫端的責任
 * (agent-loop.ts 的 runWrite 與 agent-runs.ts 的 executeChangeSet),而且要在叫到這裡之前就決定。
 */
export async function invokeAgentTool(
  tool: AgentTool,
  ctx: AgentToolCtx,
  args: unknown,
  origin: WriteOrigin = { kind: "assistant" },
): Promise<AgentToolResult> {
  const parsed = tool.schema.safeParse(args);
  if (!parsed.success) {
    return {
      ok: false,
      error: "invalid_args",
      issues: parsed.error.issues.map(
        (i) => `${i.path.join(".") || "(root)"}: ${i.message}`,
      ),
    };
  }
  try {
    const scope: AgentWriteScope = { origin, actorId: ctx.user.id, revisions: [] };
    const result = await runAsAgentWrite(scope, () => tool.execute(ctx, parsed.data));
    return scope.revisions.length === 1
      ? { ok: true, result, revision: scope.revisions[0] }
      : { ok: true, result };
  } catch (e) {
    console.error(`[agent-tools] "${tool.name}" failed`, e);
    return { ok: false, error: summarizeError(e) };
  }
}
