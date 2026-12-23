"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/I18nProvider";
import { confirmLeave } from "./leave-guard";

// 編輯頁上方的「複製」:用已儲存的內容做一筆新的草稿,然後打開它。放在頁面這一層,泛用表單與
// 插件自己的編輯版面都有。

export function DuplicateButton({ extId, typeName, entryId, editBase }: { extId: string; typeName: string; entryId: string; editBase: string }) {
  const t = useT();
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function duplicate() {
    // 複本是已儲存的那一份,而且會離開這一頁:有沒存的內容先問。
    if (!confirmLeave()) return;
    setPending(true);
    setFailed(false);
    try {
      const res = await fetch(`/api/ext/${extId}/${typeName}/${encodeURIComponent(entryId)}/duplicate`, { method: "POST" });
      if (!res.ok) throw new Error(String(res.status));
      const { entry } = (await res.json()) as { entry: { id: string } };
      router.push(`${editBase}?id=${encodeURIComponent(entry.id)}`);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <Button type="button" variant="outline" size="sm" disabled={pending} onClick={duplicate}>
        {t("collection.bulk.duplicate")}
      </Button>
      {failed && (
        <span role="alert" className="text-red-700">
          {t("extForm.admin.duplicateFailed")}
        </span>
      )}
    </>
  );
}
