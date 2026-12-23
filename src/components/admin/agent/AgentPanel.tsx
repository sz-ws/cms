"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n/I18nProvider";
import type { AgentPage } from "@/ext/agent-page-request";
import { Composer } from "./Composer";
import { Conversation } from "./Conversation";
import { shownSuggestions } from "./EmptyState";
import type { AgentSuggestions } from "./EmptyState";
import { PageChips } from "./PageChips";
import { readSelection, storeSelection } from "./page-handoff";
import { transcriptStorageKey } from "./persist";
import { PlanCard } from "./PlanCard";
import type { AgentToolSummary } from "./tools";
import { useAgentChat } from "./useAgentChat";

// docs/spec-admin-agent.md §5:/admin/agent 對話面板。這裡只有版面;其餘各在一處:
//
//   transcript.ts      對話長什麼樣(純函式)。卡片的每一條出口都要補 tool_result,那條規則住在這裡
//   stream.ts          邊做邊到的事件 → 畫面(純函式)
//   persist.ts         存進瀏覽器、讀回來驗過
//   chat-client.ts     /chat、/stop、/execute 的連線
//   useAgentChat.ts    什麼時候打哪一支、卡片決定之後接著做什麼、怎麼停
//   Conversation.tsx   對話區與捲動
//
// server 是 stateless(spec §4):transcript 由這一側持有,每次 /chat 送完整份。
//
// **「開新對話」不在這個檔案裡**:那顆按鈕住 AgentPanelLoader,做法是換掉本元件的 key 讓整個
// 面板 remount —— 所有 state 回到初值,unmount effect 順手中止進行中的 /chat,不需要有人記得
// 「還有哪些要清」。本元件對外只負責**回報狀態**(onStatusChange)。

/** 面板目前的狀態摘要,回報給持有「開新對話」按鈕的那一層。 */
export interface AgentPanelStatus {
  /** 有東西可以清嗎(沒有內容時那顆按鈕不該出現)。 */
  hasContent: boolean;
  /** 正在跑 /chat 或 /execute。中途 remount 會中止進行中的請求,所以按鈕要禁用。 */
  busy: boolean;
}

interface AgentPanelProps {
  /** server component 在 server 端從 buildAgentToolRegistry() 取出後傳下來。 */
  tools: AgentToolSummary[];
  /** 目前登入者的 id(page.tsx 的 requireAuth 拿到後傳下來)。localStorage 的 key
   *  綁它 —— 同一台機器換人登入不能撿到別人的對話(見 ./persist.ts)。 */
  userId: string;
  /** 從哪一頁打開的(server 認過的);null = 沒有,或人拿掉了。 */
  page: AgentPage | null;
  onPageRemove: () => void;
  /** 空面板上的建議。按下去就送出。 */
  suggestions: AgentSuggestions;
  /** 狀態回報。**呼叫端必須給一個穩定的 callback**(見下面 effect 的說明)。 */
  onStatusChange?: (status: AgentPanelStatus) => void;
}

export function AgentPanel({ tools, userId, page, onPageRemove, suggestions, onStatusChange }: AgentPanelProps) {
  const t = useT();
  /** 人在那一頁選取的字。 */
  const [selection, setSelection] = useState<string | null>(() => (page ? readSelection(page.path) : null));
  const chat = useAgentChat(transcriptStorageKey(userId), { page, selection });
  const { state, streaming, busy, working } = chat;
  const hasContent = state.entries.length > 0;

  // 狀態回報。callback 先收進 ref 再呼叫,是為了讓真正的 effect deps 只有那兩個
  // 布林 —— 把 onStatusChange 直接放進 deps 的話,呼叫端只要在 render 裡現做一個
  // 箭頭函式(最自然的寫法),每次 render 都會重跑 effect → 上層 setState →
  // 再 render,那就是一個 render 迴圈。ref 讓「呼叫誰」與「何時呼叫」分開。
  const statusRef = useRef(onStatusChange);
  useEffect(() => {
    statusRef.current = onStatusChange;
  });
  useEffect(() => {
    statusRef.current?.({ hasContent, busy: working });
  }, [hasContent, working]);

  function onSelectionRemove(): void {
    if (page) storeSelection(page.path, "");
    setSelection(null);
  }

  // 三種卡都擋住送出(一次只處理一張)。文案分開:被擋住的人要知道自己該做的是「決定變更」、
  // 「回答問題」,還是「等它算完」。
  const lockedNote = state.pendingChanges
    ? chat.executing
      ? null
      : t("agent.lockedByProposal")
    : state.pendingAsk
      ? t("agent.lockedByAsk")
      : state.pendingCode
        ? t("agent.lockedByCode")
        : null;
  const plan = streaming?.plan ?? state.plan;

  return (
    // 高度的推導見 AgentPanelLoader(那裡同時要給載入中的佔位用同一個數字)。
    <div className="flex h-[calc(100dvh-9.75rem)] min-h-[26rem] flex-col gap-3">
      <Conversation chat={chat} userId={userId} suggestions={shownSuggestions(suggestions, page, selection, t)} />

      <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-2">
        {plan.length > 0 && (working || plan.some((step) => step.status !== "done")) && (
          <PlanCard steps={plan} />
        )}
        <PageChips
          userId={userId}
          page={page}
          selection={selection}
          onRemovePage={onPageRemove}
          onRemoveSelection={onSelectionRemove}
        />
        <Composer
          tools={tools}
          blocked={lockedNote !== null || working}
          busy={busy}
          lockedNote={lockedNote}
          mode={state.mode}
          onModeChange={chat.onModeChange}
          onSend={chat.onSend}
          onStop={working ? chat.onStop : null}
          stopping={chat.stopping}
        />
      </div>
    </div>
  );
}
