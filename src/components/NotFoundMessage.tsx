"use client";

import Link from "next/link";
import { useSay } from "@/components/SiteLocaleProvider";

// 核心的 404 內容:根的 404(src/app/not-found.tsx)與公開頁的 404((public)/not-found.tsx 的預設)共用。
// 設計紅線:白底、單一焦點、無漸層背景、無
// pulse/ping 動畫、無裝飾堆疊——大字「404」+ 一行說明 + 回首頁連結,僅此而已。
// 文字跟著網站語言(以前只有中文;沒選過語言的站照舊是中文)。
export function NotFoundMessage() {
  const t = useSay();
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-white px-6 text-center">
      <p className="text-7xl font-semibold tracking-tight text-gray-900">404</p>
      <h1 className="text-base text-gray-600">{t("This page could not be found.", "找不到這個頁面。")}</h1>
      <Link
        href="/"
        className="text-sm font-medium text-gray-900 underline underline-offset-4"
      >
        {t("Go to the home page", "回首頁")}
      </Link>
    </main>
  );
}
