"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { useDateFormatter } from "@/components/DateTimeProvider";
import { Button } from "@/components/ui/button";
import { format, type getMessages } from "@/lib/i18n/index";
import {
  conflictRows,
  ENTRY_VERSION_HEADER,
  readConflict,
  sameSnapshot,
  type ConflictField,
  type FormSnapshot,
  type StoredEntry,
} from "../edit-conflict";
import type { EditConflict } from "./EditConflictDialog";
import type { AdminFormViewProps } from "./FormView";
import { useLeaveGuard } from "./leave-guard";
import { localDraftKey, readDrafts, removeDrafts, resumeDrafts, writeDraft, type LocalDraft } from "./local-draft";

// 編輯一筆內容時,兩個編輯器(FormView 的後台模式、extensions/blog/layout)共用的部分:
//   · 存檔:帶著載入時的版本;別人先存了就停下來問(EditConflictDialog)。
//   · 還沒存的內容在本機留一份副本,下次打開問要不要復原(local-draft.ts)。
//   · 有未存的內容時,離開之前先問(leave-guard.ts)。
// 欄位怎麼畫、值怎麼轉成要送的 body,是編輯器自己的事。

// FormView 也畫公開表單,訪客用不到這個對話框。
const EditConflictDialog = dynamic(() => import("./EditConflictDialog").then((x) => x.EditConflictDialog), { ssr: false });

type Messages = ReturnType<typeof getMessages>;

const NOTICE =
  "col-span-full flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[10px] admin:rounded-[calc(10px*var(--admin-radius-scale,1))] border border-amber-600/20 bg-amber-50 px-3 py-2 text-[13px] text-amber-950";

/** 打字期間最多每隔這麼久寫一次副本。 */
const DRAFT_EVERY_MS = 1500;

export type SaveFailure =
  /** 別人先存了;對話框已經打開。 */
  | "conflict"
  /** 登入過期。 */
  | "expired"
  | "validation"
  | "network"
  | "failed";

export interface EntryEditingOptions {
  /** null = 不是後台的編輯(公開表單):整個 hook 什麼都不做。 */
  props: AdminFormViewProps | null;
  m: Messages;
  /** 畫面上現在的內容。每次 render 的參考要穩定(useMemo)。 */
  snapshot: FormSnapshot;
  dirty: boolean;
  /** 目前存著的內容(載入時,或上一次存檔之後)。 */
  baseline: () => FormSnapshot;
  /** 衝突時列得出名字的欄位。 */
  fields: readonly ConflictField[];
  /** 存著的一筆 → 編輯器形狀。 */
  toSnapshot: (entry: Pick<StoredEntry, "data" | "status" | "publishAt">) => FormSnapshot;
  /** 要送出的 body;`stored` 是這次要蓋掉的那一份(清空的欄位要對著它送 null)。 */
  build: (stored: FormSnapshot) => Record<string, unknown>;
  /** 把一份內容放回表單(使用者按了「復原」)。 */
  onRestore: (snapshot: FormSnapshot) => void;
  onPending: (pending: boolean) => void;
  onSaved: () => void;
  onFailed: (kind: SaveFailure, body: { fields?: Record<string, string> } | null) => void;
}

export interface EntryEditing {
  submit: () => Promise<void>;
  /** 使用者按了「捨棄」:本機副本也不留。 */
  discardDraft: () => void;
  /** 放在表單最上面:「找到還沒儲存的內容」與衝突對話框。 */
  notice: ReactNode;
}

export function useEntryEditing(options: EntryEditingOptions): EntryEditing {
  const { props, m, snapshot, dirty, baseline } = options;
  const locale = props?.locale;
  const fmt = useDateFormatter(locale);
  const type = props ? `${props.extId}.${props.typeName}` : "";
  const entryId = props?.initialId;

  const versionRef = useRef(props?.initialUpdatedAt);
  /** 我是從哪一份改起的;null = 不知道(復原了一份更早的副本)。 */
  const baseRef = useRef<FormSnapshot | null | undefined>(undefined);
  /** 送出去但沒收到回應的內容:可能已經存進去了。 */
  const attemptRef = useRef<FormSnapshot | null>(null);
  const [conflict, setConflict] = useState<EditConflict | null>(null);

  // ---- 離開前先問、告訴外層有沒有未存的內容 ----

  useLeaveGuard(props !== null && dirty, m["extForm.admin.leaveConfirm"]);
  const reportDirty = props?.editing?.reportDirty;
  useEffect(() => reportDirty?.(dirty), [reportDirty, dirty]);

  // ---- 本機副本 ----

  const draftKey = props?.viewerId && !props.readOnly ? localDraftKey(props.viewerId, type, entryId) : null;
  const [draftId] = useState(() => crypto.randomUUID());
  const [offer, setOffer] = useState<LocalDraft | null>(null);
  const timerRef = useRef<number | null>(null);
  const latestRef = useRef(snapshot);

  const cancelDraftTimer = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const writeNow = useCallback(() => {
    cancelDraftTimer();
    if (!draftKey) return;
    writeDraft(draftKey, {
      id: draftId,
      savedAt: Date.now(),
      baseVersion: versionRef.current ?? null,
      snapshot: latestRef.current,
    });
  }, [draftKey, draftId, cancelDraftTimer]);

  useEffect(() => {
    latestRef.current = snapshot;
    if (!draftKey) return;
    if (!dirty) {
      cancelDraftTimer();
      removeDrafts(draftKey, [draftId]);
    } else if (timerRef.current === null) {
      timerRef.current = window.setTimeout(writeNow, DRAFT_EVERY_MS);
    }
  }, [snapshot, dirty, draftKey, draftId, writeNow, cancelDraftTimer]);

  // 換頁、關分頁、切到別的 App:把還沒寫的那一次寫完。
  useEffect(() => {
    const flush = () => {
      if (timerRef.current !== null) writeNow();
    };
    const onHide = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHide);
      flush();
    };
  }, [writeNow]);

  // 打開時找有沒有上次留下的。跟目前存著的一樣就不必問。
  const openingRef = useRef(baseline);
  useEffect(() => {
    if (!draftKey) return;
    resumeDrafts();
    const stored = openingRef.current();
    const drafts = readDrafts(draftKey).filter((d) => d.id !== draftId);
    removeDrafts(draftKey, drafts.filter((d) => sameSnapshot(d.snapshot, stored)).map((d) => d.id));
    const found = drafts.find((d) => !sameSnapshot(d.snapshot, stored));
    // localStorage 只有瀏覽器有:等 hydrate 完再放上來,伺服器與瀏覽器第一次畫的才一樣。
    const show = window.setTimeout(() => setOffer(found ?? null), 0);
    return () => window.clearTimeout(show);
  }, [draftKey, draftId]);

  function restoreOffer() {
    if (!offer || !draftKey) return;
    // 副本是從舊版改起的:用舊版的版本號存檔,server 會擋下來讓人先比對,不會悄悄蓋掉新的。
    if (offer.baseVersion !== null && offer.baseVersion !== versionRef.current) {
      versionRef.current = offer.baseVersion;
      baseRef.current = null;
    }
    latestRef.current = offer.snapshot;
    writeNow();
    removeDrafts(draftKey, [offer.id]);
    options.onRestore(offer.snapshot);
    setOffer(null);
  }

  function dropOffer() {
    if (offer && draftKey) removeDrafts(draftKey, [offer.id]);
    setOffer(null);
  }

  function discardDraft() {
    cancelDraftTimer();
    if (draftKey) removeDrafts(draftKey, [draftId]);
  }

  // ---- 存檔 ----

  async function send(stored: FormSnapshot, version: number | undefined, retried: boolean): Promise<void> {
    if (!props) return;
    const mine = snapshot;
    const res = await fetch(
      `/api/ext/${props.extId}/${props.typeName}${entryId ? `/${encodeURIComponent(entryId)}` : ""}`,
      {
        method: entryId ? "PUT" : "POST",
        headers: {
          "Content-Type": "application/json",
          ...(entryId && version !== undefined ? { [ENTRY_VERSION_HEADER]: String(version) } : {}),
        },
        body: JSON.stringify(options.build(stored)),
      },
    );
    const body = (await res.json().catch(() => null)) as {
      error?: string;
      fields?: Record<string, string>;
      entry?: { updatedAt?: number };
    } | null;

    if (res.ok) {
      const saved = body?.entry?.updatedAt;
      versionRef.current = saved;
      baseRef.current = mine;
      attemptRef.current = null;
      cancelDraftTimer();
      // 沒理會的那份也清掉:它是這一筆更早的樣子。新內容的不清 —— 那是另一篇還沒存的。
      if (draftKey) removeDrafts(draftKey, offer && entryId ? [draftId, offer.id] : [draftId]);
      setOffer(null);
      if (saved !== undefined) props.editing?.reportSaved(saved);
      options.onSaved();
      return;
    }

    const newer = res.status === 409 ? readConflict(body) : null;
    if (newer) {
      const theirs = options.toSnapshot(newer);
      const base = baseRef.current === undefined ? baseline() : baseRef.current;
      const rows = conflictRows(
        {
          values: options.fields,
          extra: (props.extraFields ?? []).map((f) => ({
            key: f.key,
            label: f.label,
            type: f.type === "textarea" ? ("text" as const) : f.type,
          })),
          status: { key: "status", label: m["extForm.admin.status"], type: "status" },
          schedule: { key: "publishAt", label: m["editConflict.schedule"], type: "schedule" },
        },
        { base, mine, theirs, attempt: attemptRef.current },
      );
      if (rows.length === 0 && !retried) return send(theirs, newer.updatedAt, true);
      setConflict({ entry: newer, rows });
      options.onFailed("conflict", null);
      return;
    }
    if (res.status >= 500) attemptRef.current = mine;
    options.onFailed(
      res.status === 401 ? "expired" : body?.error === "validation" ? "validation" : "failed",
      body,
    );
  }

  async function run(stored: FormSnapshot, version: number | undefined, retried: boolean): Promise<void> {
    options.onPending(true);
    try {
      await send(stored, version, retried);
    } catch {
      attemptRef.current = snapshot;
      options.onFailed("network", null);
    } finally {
      options.onPending(false);
    }
  }

  function loadNewer(entry: StoredEntry) {
    // 我的字先留一份副本:換成新版本之後會問要不要復原,後悔了還拿得回來。
    writeNow();
    setConflict(null);
    if (props?.editing) props.editing.loadNewer(entry);
    else window.location.reload();
  }

  function overwrite() {
    if (!conflict) return;
    const { entry } = conflict;
    setConflict(null);
    void run(options.toSnapshot(entry), entry.updatedAt, true);
  }

  const offerIsOlder =
    offer !== null && offer.baseVersion !== null && offer.baseVersion !== props?.initialUpdatedAt;
  const newer = props?.editing?.newer;

  const notice = props && (
    <>
      {newer && dirty && (
        <div role="status" className={NOTICE}>
          <span className="min-w-0 flex-1">{m["editConflict.newerSaved"]}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => loadNewer(newer)}>
            {m["editConflict.loadNewer"]}
          </Button>
        </div>
      )}
      {offer && (
        <div role="status" className={NOTICE}>
          <span className="min-w-0 flex-1">
            {format(m["localDraft.found"], { when: fmt.dateTime(offer.savedAt) })}
            {offerIsOlder && ` ${m["localDraft.older"]}`}
          </span>
          <Button type="button" size="sm" onClick={restoreOffer}>
            {m["localDraft.restore"]}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={dropOffer}>
            {m["localDraft.drop"]}
          </Button>
        </div>
      )}
      {conflict && (
        <EditConflictDialog
          conflict={conflict}
          locale={props.locale}
          m={m}
          onKeepEditing={() => setConflict(null)}
          onLoadNewer={() => loadNewer(conflict.entry)}
          onOverwrite={overwrite}
        />
      )}
    </>
  );

  return {
    submit: () => run(baseline(), versionRef.current, false),
    discardDraft,
    notice,
  };
}
