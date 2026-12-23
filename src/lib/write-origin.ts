// [core] 「這筆寫入是誰做的」:人、後台助理,還是哪一條 AI 連線。
//
// 為什麼需要:後台助理的 tool 跑在管理員自己的 session 底下,寫入層只看得到同一個人;AI 連線的
// 請求沒有 session,寫入層看不到人。版本歷史(./revisions.ts)靠這裡分辨,才不會把人剛存的
// 版本併進助理的那一筆。
//
// 範圍只由 invokeAgentTool(src/ext/agent-tools.ts)開:tool 執行期間的每一筆內容寫入 —— 經
// provider、經還原、或 tool 觸發的 hook —— 都算在這個來源頭上,插件自己的 tool 不必做任何事。
// 沒有範圍 = 人(或沒有登入者的背景工作)在寫。
//
// 掛在 globalThis 的 Symbol.for 上,理由同 ./request-scope.ts:Next 會把同一個檔編成不同的
// module 實例,開範圍的與讀範圍的要拿到同一個 AsyncLocalStorage。

import { AsyncLocalStorage } from "node:async_hooks";

export type WriteOrigin =
  /** 後台助理:管理員按下確認後執行。 */
  | { kind: "assistant" }
  /** 外部 AI App。connectionId 是 mcp_grants.id;app 是 App 登記時自報的名字(可能是空字串)。 */
  | { kind: "mcp"; connectionId: string; app: string };

/** 一次寫入留下的版本。previousId 是寫入前的那一版;新建的內容沒有,是 null。 */
export interface CapturedRevision {
  id: string;
  previousId: string | null;
}

export interface AgentWriteScope {
  origin: WriteOrigin;
  /** 執行者。AI 連線的請求沒有 session cookie,只有這裡知道是誰。 */
  actorId: string;
  /** 這個範圍裡留下的版本,照順序。 */
  revisions: CapturedRevision[];
}

const STORAGE_KEY = Symbol.for("cms.agent-write-scope");

function storage(): AsyncLocalStorage<AgentWriteScope> {
  const holder = globalThis as unknown as Record<symbol, AsyncLocalStorage<AgentWriteScope> | undefined>;
  return (holder[STORAGE_KEY] ??= new AsyncLocalStorage<AgentWriteScope>());
}

export function runAsAgentWrite<T>(scope: AgentWriteScope, fn: () => T): T {
  return storage().run(scope, fn);
}

export function agentWriteScope(): AgentWriteScope | undefined {
  return storage().getStore();
}
