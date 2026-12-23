"use client";

import { useRef } from "react";
import Link from "next/link";
import { Sparkles } from "lucide-react";
import { agentPageHref } from "@/ext/agent-page-request";
import { cn } from "@/lib/utils";
import { currentSelection, storeSelection } from "./page-handoff";

interface AskAssistantLinkProps {
  /** 現在這一頁的站內路徑。 */
  path: string;
  label: string;
  /** 編輯頁與網站上的預覽:開在新分頁,手上的東西留在原地。 */
  newTab: boolean;
  className?: string;
  labelClassName?: string;
}

/** 帶著目前這一頁(與選取的字)打開助理。後台頂欄與網站上的草稿預覽列共用。 */
export function AskAssistantLink({ path, label, newTab, className, labelClassName }: AskAssistantLinkProps) {
  // 按下去的那一刻選取還在,放開時可能已經被瀏覽器清掉。
  const selection = useRef("");
  return (
    <Link
      href={agentPageHref(path)}
      prefetch={false}
      {...(newTab ? { target: "_blank", rel: "noopener" } : {})}
      aria-label={label}
      title={label}
      onPointerDown={() => {
        selection.current = currentSelection();
      }}
      onClick={() => {
        storeSelection(path, selection.current || currentSelection());
        selection.current = "";
      }}
      className={cn("inline-flex items-center gap-1.5", className)}
    >
      <Sparkles aria-hidden className="size-3.5 shrink-0" />
      <span className={labelClassName}>{label}</span>
    </Link>
  );
}
