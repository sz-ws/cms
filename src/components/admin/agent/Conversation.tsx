"use client";

import { useEffect, useRef } from "react";
import { ArrowDown } from "lucide-react";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from "@/components/ui/message-scroller";
import { useT } from "@/lib/i18n/I18nProvider";
import { AskCard } from "./AskCard";
import { CodeCard } from "./CodeCard";
import { DisplayCards } from "./DisplayCard";
import { DraftsDone } from "./DraftsDone";
import { EmptyState } from "./EmptyState";
import { MessageBubble } from "./MessageBubble";
import { Notice, StreamStatus, TransportNotice } from "./Notices";
import { ProposalCard } from "./ProposalCard";
import { liveEntries } from "./stream";
import { ToolCallsSection } from "./ToolCallsSection";
import { canContinue, joinToolCalls } from "./transcript";
import type { TranscriptEntry } from "./transcript";
import type { AgentChat } from "./useAgentChat";

// 對話區:把條目畫出來,以及捲動。
//
// 不包卡:訊息直接坐在紙上,浮起來的是使用者的話與等人決定的卡片。
//
// ── 捲動交給 @shadcn/react 的 message-scroller ─────────────────────────────
// 原本自己寫的是「有新東西就捲到底」:工作中往上看前面的內容,下一個字一到就被拉回來。這個套件
// 處理的正是這件事:送出一句話時把那句話放到上面,回答從它下面長出來,畫面不動,可以從頭讀;要看
// 最新的按那顆按鈕,在底部時就一直跟著。
//
// 其他現成的助理 UI 套件(assistant-ui、CopilotKit、AI SDK)沒有用:它們要自己持有對話與工具的
// 狀態,而這裡的變更存在 server、只有人核可才執行(ext/agent-runs.ts),兩套狀態一定會分岔。

interface ConversationProps {
  chat: AgentChat;
  userId: string;
  suggestions: readonly string[];
}

export function Conversation({ chat, userId, suggestions }: ConversationProps) {
  const t = useT();
  const { state, streaming, working, transport } = chat;
  // 進行中的跟正式的用同一套畫法、同一組 key(stream.ts 的 liveEntries),所以結束時畫面不會跳。
  const entries = joinToolCalls([...state.entries, ...(streaming ? liveEntries(streaming, state.seq) : [])]);
  /** 正在等人的那一張(最多一張,而且一定是最後一則)。 */
  const last = entries.at(-1);
  const card = last && "resolution" in last && last.resolution === "pending" ? last : undefined;

  return (
    <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
      <FollowCard id={card?.id ?? null} />
      <MessageScroller className="h-auto flex-1">
        <MessageScrollerViewport
          aria-label={t("agent.assistant")}
          style={{
            // 兩邊留一樣寬,內容才會跟標題、輸入框對齊。
            scrollbarGutter: "stable both-edges",
            // 底邊的淡出會蓋到核可卡貼在底下的那一列按鈕。
            ...(card ? { maskImage: "none", WebkitMaskImage: "none" } : {}),
          }}
        >
          {/* role="log" 是套件給的:新回覆對讀螢幕的人也要被念出來。 */}
          <MessageScrollerContent
            aria-live="polite"
            aria-busy={working}
            className="mx-auto w-full max-w-[46rem] gap-5 pb-4"
          >
            {entries.length === 0 && (
              <Item>
                <EmptyState suggestions={suggestions} onPick={chat.onSend} />
              </Item>
            )}
            {entries.map((entry, index) => (
              <Item key={entry.id} id={entry.id} anchor={entry.kind === "user"}>
                <Entry
                  entry={entry}
                  chat={chat}
                  userId={userId}
                  labelled={startsTurn(entries, index)}
                  streaming={streaming?.status === null && index === entries.length - 1}
                  copyable={endsTurn(entries, index, working)}
                />
              </Item>
            ))}
            {streaming?.status && (
              <Item>
                <StreamStatus status={streaming.status} step={streaming.step} />
              </Item>
            )}
            {transport && (
              <Item>
                <TransportNotice code={transport} />
              </Item>
            )}
            {!working && canContinue(state) && (
              <Item>
                <button
                  type="button"
                  onClick={chat.onContinue}
                  className="inline-flex h-9 w-fit items-center rounded-[calc(8px*var(--admin-radius-scale,1))] bg-surface px-3.5 text-[13px] font-medium text-ink/75 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.07),0_1px_2px_-1px_rgba(20,18,22,0.06))] transition-[color,transform] duration-150 ease-out hover:text-ink active:scale-[0.96]"
                >
                  {t("agent.continue")}
                </button>
              </Item>
            )}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        {!card && (
          <MessageScrollerButton className="rounded-full bg-surface shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.07),0_3px_10px_-4px_rgba(30,20,50,0.18))]">
            <ArrowDown className="size-4" />
            <span className="sr-only">{t("agent.toLatest")}</span>
          </MessageScrollerButton>
        )}
      </MessageScroller>
    </MessageScrollerProvider>
  );
}

/** content-visibility 會把卡片與泡泡的陰影切掉;一段對話幾十則,不需要它省的那一點。 */
function Item({ id, anchor = false, children }: { id?: string; anchor?: boolean; children: React.ReactNode }) {
  return (
    <MessageScrollerItem messageId={id} scrollAnchor={anchor} className="[content-visibility:visible]">
      {children}
    </MessageScrollerItem>
  );
}

/**
 * 卡片出現 = 對話停下來等人:捲過去,比對話區高的停在卡片開頭(第一項才看得到)。卡片處理完,
 * 接著跟最新的 —— 下一句話就在它下面。
 */
function FollowCard({ id }: { id: string | null }) {
  const { scrollToEnd, scrollToMessage } = useMessageScroller();
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (shown.current === id) return;
    // 等套件處理完「多了一則」再捲,不然會被它自己的捲動蓋過去。
    const frame = requestAnimationFrame(() => {
      shown.current = id;
      const item = id && document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
      const view = item && item.closest<HTMLElement>("[data-slot=message-scroller-viewport]");
      if (item && view && item.offsetHeight > view.clientHeight) scrollToMessage(id, { align: "start" });
      else scrollToEnd();
    });
    return () => cancelAnimationFrame(frame);
  }, [id, scrollToEnd, scrollToMessage]);
  return null;
}

/** 助理接話的第一段才標名字:一件工作可以說好幾段話,每段都標只是雜訊。 */
function startsTurn(entries: readonly TranscriptEntry[], index: number): boolean {
  const before = entries.slice(0, index).findLast((entry) => entry.kind !== "toolCalls" && entry.kind !== "notice");
  return before?.kind !== "assistant";
}

/** 一輪的最後一段話。還在做的那一輪不算;前面幾輪的不受影響,不然按鈕一起消失又出現,內容會跳。 */
function endsTurn(entries: readonly TranscriptEntry[], index: number, working: boolean): boolean {
  const next = entries[index + 1];
  return next ? next.kind === "user" : !working;
}

function Entry({
  entry,
  chat,
  userId,
  labelled,
  streaming,
  copyable,
}: {
  entry: TranscriptEntry;
  chat: AgentChat;
  userId: string;
  labelled: boolean;
  streaming: boolean;
  copyable: boolean;
}) {
  const t = useT();
  switch (entry.kind) {
    case "user":
      return <MessageBubble variant="user">{entry.text}</MessageBubble>;
    case "assistant":
      return (
        <MessageBubble
          variant="assistant"
          label={labelled ? t("agent.assistant") : undefined}
          streaming={streaming}
          copyable={copyable}
        >
          {entry.text}
        </MessageBubble>
      );
    case "toolCalls":
      // 卡片是答案,摺疊區是內幕:先畫這一輪所有帶 display 的結果卡,再接「用了 N 個工具」。
      // 讀者要的是數字,佐證放在數字下面才不會擋路(spec §5.1)。
      // 草稿模式下它自己存的東西要看得見,不能只藏在摺疊區裡。
      return (
        <div className="flex flex-col gap-2.5">
          <DraftsDone calls={entry.calls} userId={userId} />
          <DisplayCards displays={entry.calls.flatMap((call) => (call.display ? [call.display] : []))} />
          {/* 更新任務清單不是「用了工具」:它就在輸入框上方。 */}
          <ToolCallsSection calls={entry.calls.filter((call) => call.toolName !== "core.plan.update")} />
        </div>
      );
    case "changes":
      return (
        <ProposalCard
          userId={userId}
          set={entry.set}
          resolution={entry.resolution}
          results={entry.results}
          running={chat.executing && entry.resolution === "pending"}
          onDecide={(decision) => void chat.onDecide(decision)}
        />
      );
    case "ask":
      return (
        <AskCard
          ask={entry.ask}
          resolution={entry.resolution}
          answer={entry.answer}
          running={chat.busy && entry.resolution === "pending"}
          onAnswer={chat.onAskAnswer}
          onDismiss={chat.onAskDismiss}
        />
      );
    case "code":
      return (
        <CodeCard code={entry.code} resolution={entry.resolution} output={entry.output} onDecline={chat.onCodeDecline} />
      );
    case "notice":
      return <Notice tone={entry.tone} detail={entry.detail} />;
  }
}
