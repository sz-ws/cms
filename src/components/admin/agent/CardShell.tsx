"use client";

import { motion, useReducedMotion } from "motion/react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";
import { RingDot } from "@/components/admin/dashboard/RingDot";

// 核可卡、反問卡、沙盒卡共用的外框、標題列與按鈕。
//
// 視覺沿 docs/admin-design-language.md:20px halo → 14px 卡 → 8px 控制項的同心圓角,shadow 而非
// border 造層次。halo 只給還在等人的那一張 —— 它是這一頁唯一需要「停下來」的東西。
//
// 動效紅線:**沒有任何 pulsing / ping / 呼吸光暈**。等待中是靜態的 RingDot 加一句字;
// 進場只有一次 opacity + y 的位移,prefers-reduced-motion 時直接關掉。

export function CardShell({ pending, children }: { pending: boolean; children: ReactNode }) {
  const reduced = useReducedMotion();
  return (
    <motion.div
      initial={reduced ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
      className={cn(
        "w-full max-w-[36rem] rounded-[calc(20px*var(--admin-radius-scale,1))] p-1.5",
        pending
          ? "bg-surface/55 shadow-[var(--admin-shadow-panel,0_0_0_1px_rgba(0,0,0,0.05),0_16px_48px_-12px_rgba(30,20,50,0.18))]"
          : "bg-transparent",
      )}
    >
      <div
        className={cn(
          "flex flex-col gap-3.5 rounded-[calc(14px*var(--admin-radius-scale,1))] bg-surface p-4",
          "shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.055),0_1px_2px_-1px_rgba(20,18,22,0.06))]",
          !pending && "opacity-90",
        )}
      >
        {children}
      </div>
    </motion.div>
  );
}

/** 標題列:靜態 ring-dot、一句話,右邊(或緊接著)可以再放東西。 */
export function CardHeading({ pending, failed = false, text, children }: { pending: boolean; failed?: boolean; text: string; children?: ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <RingDot accent={pending} />
      <span className={cn("text-[11.5px]", failed ? "text-red-700" : "text-ink/40")}>{text}</span>
      {children}
    </div>
  );
}

/** 卡片上的按鈕:黑底主動作 / 白底次動作,同 8px 圓角、同 h-9(admin 表單語彙)。 */
export function CardButton({ tone, className, ...props }: ComponentProps<"button"> & { tone: "primary" | "secondary" }) {
  return (
    <button
      type="button"
      className={cn(
        "inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[calc(8px*var(--admin-radius-scale,1))] px-3.5 text-[13px] font-medium",
        "transition-[background-color,box-shadow,transform,opacity] duration-150 ease-out",
        "active:scale-[0.96] disabled:pointer-events-none disabled:opacity-45",
        tone === "primary"
          ? "bg-ink text-white hover:bg-ink/85"
          : "bg-surface text-ink/65 shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(20,18,22,0.07),0_1px_2px_-1px_rgba(20,18,22,0.06))] hover:text-ink/90",
        className,
      )}
      {...props}
    />
  );
}
