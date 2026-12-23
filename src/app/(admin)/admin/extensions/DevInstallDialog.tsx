"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, FlaskConical, Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { describeInstallError } from "./useInstallFlow";
import { ScriptReviewDialog } from "./ScriptReviewDialog";
import { WebhookReviewDialog, webhookReviewOf, type WebhookReview } from "./WebhookReviewDialog";
import { ContentChangesDialog, contentReviewOf, type ContentReview } from "./ContentChangesDialog";
import type { DeclarativeScript } from "@/ext/dx/scripts";

// 開發模式的 manifest 撰寫迴圈。
//
// 正式安裝路徑要求 manifest 出現在某個已註冊 registry source 的 https raw URL
// 上(SSRF 護欄,見 /api/registry/install),於是「寫自己的 manifest」變成每改
// 一次就要 push 一次。而 manifest 是這套系統的產品本體,那條迴圈斷掉代價很高。
//
// 這個入口與 POST /api/registry/install 的 inline 分支成對:兩邊都由
// `process.env.NODE_ENV !== "production"` 守住,而該判斷在 build 時被靜態求值,
// 所以**這個元件不會被打包進正式 bundle**。刻意不做成執行期旗標——一條繞過
// SSRF 護欄的路徑,唯一可接受的閘門是「它在正式環境根本不存在」。
//
// 字串刻意硬編碼英文、不進 i18n 字典:這些字永遠不會出現在使用者面前,
// 把它們塞進 en/zh-Hant 只會讓字典多兩打永遠翻不到的鍵。

const PLACEHOLDER = `{
  "kind": "declarative",
  "id": "recipes",
  "name": "Recipes",
  "version": "1.0.0",
  "coreApi": "^2.0.0",
  "contentTypes": [ ... ]
}`;

/** 安裝路由要管理員看過才放行的三件事,各帶看過的那一份的 hash。 */
interface Approvals {
  approveScripts?: string;
  approveWebhooks?: string;
  approveContentChanges?: string;
}

export function DevInstallDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 1.48.0:manifest 帶 scripts 時 server 回 409 + hash,走同一個核准畫面再送一次。
  const [review, setReview] = useState<{
    id: string;
    name: string;
    manifest: unknown;
    scripts: DeclarativeScript[];
    hash: string;
  } | null>(null);

  // 插件會把站上的資料送到別的伺服器時、更新會影響既有內容時,同樣回 409;前面答應過的一起帶著再送。
  const [webhookReview, setWebhookReview] = useState<{
    id: string;
    name: string;
    manifest: unknown;
    approvals: Approvals;
    review: WebhookReview;
  } | null>(null);
  const [contentReview, setContentReview] = useState<{
    id: string;
    name: string;
    manifest: unknown;
    approvals: Approvals;
    review: ContentReview;
  } | null>(null);

  async function post(
    id: string,
    manifest: unknown,
    approvals: Approvals = {},
  ) {
    const res = await fetch("/api/registry/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, manifest, ...approvals }),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, body };
  }

  /** 回應是「要先同意送出資料」或「要先確認內容影響」就開那個畫面(換掉開著的那一個)。 */
  function askFirst(
    id: string,
    manifest: unknown,
    body: Record<string, unknown>,
    approvals: Approvals = {},
  ): boolean {
    const affected = contentReviewOf(body);
    const webhooks = webhookReviewOf(body);
    if (!affected && !webhooks) return false;
    const name = displayName((manifest as { name?: unknown }).name) ?? id;
    setWebhookReview(webhooks && { id, name, manifest, approvals, review: webhooks });
    setContentReview(affected && { id, name, manifest, approvals, review: affected });
    return true;
  }

  async function install() {
    setError(null);

    // 先在 client 擋掉 JSON 語法錯誤 —— 那是撰寫迴圈裡最常見的失敗,
    // 讓它變成即時回饋而不是一次 round-trip。manifest 的**語意**驗證
    // 一律留給 server(parseManifest),這裡不做任何形狀判斷。
    let manifest: unknown;
    try {
      manifest = JSON.parse(text);
    } catch (e) {
      setError(`Not valid JSON: ${e instanceof Error ? e.message : "parse failed"}`);
      return;
    }
    const id = (manifest as { id?: unknown } | null)?.id;
    if (typeof id !== "string" || id.length === 0) {
      setError("Manifest has no `id`.");
      return;
    }

    setBusy(true);
    try {
      const { ok, body } = await post(id, manifest);
      if (!ok) {
        if (body.error === "scripts_review_required" && typeof body.hash === "string") {
          const m = manifest as { name?: unknown; scripts?: DeclarativeScript[] };
          setReview({
            id,
            name: displayName(m.name) ?? id,
            manifest,
            scripts: m.scripts ?? [],
            hash: body.hash,
          });
          return;
        }
        if (askFirst(id, manifest, body)) return;
        setError(describeInstallError(body));
        return;
      }
      done();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Install failed.");
    } finally {
      setBusy(false);
    }
  }

  function done() {
    onOpenChange(false);
    setText("");
    router.refresh();
  }

  async function approve() {
    if (!review) return;
    setBusy(true);
    try {
      const approvals = { approveScripts: review.hash };
      const { ok, body } = await post(review.id, review.manifest, approvals);
      if (ok) {
        setReview(null);
        done();
      } else {
        if (!askFirst(review.id, review.manifest, body, approvals)) setError(describeInstallError(body));
        setReview(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Install failed.");
    } finally {
      setBusy(false);
    }
  }

  /** 看過其中一份清單、答應了:帶著它的 hash 與前面答應過的再送一次。 */
  async function confirm(asked: { id: string; manifest: unknown }, approvals: Approvals) {
    const { id, manifest } = asked;
    setBusy(true);
    try {
      const { ok, body } = await post(id, manifest, approvals);
      if (!ok && askFirst(id, manifest, body, approvals)) return;
      setWebhookReview(null);
      setContentReview(null);
      if (ok) done();
      else setError(describeInstallError(body));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Install failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Install manifest from JSON</DialogTitle>
          <DialogDescription>
            Development only — this bypasses the registry so you can iterate on a
            manifest without publishing it. The manifest itself is validated
            exactly as it would be coming from a registry.
          </DialogDescription>
        </DialogHeader>

        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={PLACEHOLDER}
          spellCheck={false}
          rows={16}
          className="font-mono text-[12.5px] leading-relaxed"
        />

        {error ? (
          <p className="flex items-start gap-1.5 text-[12.5px] text-red-700">
            <AlertCircle className="mt-px size-3.5 shrink-0" />
            <span>{error}</span>
          </p>
        ) : null}

        <div className="flex items-center justify-between gap-2">
          <p className="text-[12px] text-ink/40">
            Declaring <code className="font-mono">stylesheet</code> is not
            supported here — there is no source to fetch it from.
          </p>
          <Button onClick={install} disabled={busy || text.trim().length === 0}>
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
            Install
          </Button>
        </div>
      </DialogContent>
      {review && (
        <ScriptReviewDialog
          extensionId={review.id}
          extensionName={review.name}
          scripts={review.scripts}
          confirmLabel="Approve and install"
          submitting={busy}
          error={null}
          onCancel={() => setReview(null)}
          onConfirm={() => void approve()}
        />
      )}
      {webhookReview && (
        <WebhookReviewDialog
          extensionName={webhookReview.name}
          review={webhookReview.review}
          submitting={busy}
          error={null}
          onCancel={() => setWebhookReview(null)}
          onConfirm={() =>
            void confirm(webhookReview, { ...webhookReview.approvals, approveWebhooks: webhookReview.review.hash })
          }
        />
      )}
      {contentReview && (
        <ContentChangesDialog
          extensionName={contentReview.name}
          review={contentReview.review}
          confirmLabel="Update anyway"
          submitting={busy}
          error={null}
          onCancel={() => setContentReview(null)}
          onConfirm={() =>
            void confirm(contentReview, { ...contentReview.approvals, approveContentChanges: contentReview.review.hash })
          }
        />
      )}
    </Dialog>
  );
}

/** manifest 的 name 可能是多語系物件({ "zh-Hant", en });先中文、再英文。 */
function displayName(name: unknown): string | null {
  if (typeof name === "string") return name;
  if (name && typeof name === "object") {
    const n = name as Record<string, unknown>;
    for (const key of ["zh-Hant", "en"]) if (typeof n[key] === "string") return n[key] as string;
  }
  return null;
}

/** Dev-only 觸發鈕。正式 build 回傳 null(整段連同 Dialog 一起被 DCE 掉)。 */
export function DevInstallTrigger() {
  const [open, setOpen] = useState(false);
  if (process.env.NODE_ENV === "production") return null;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="ml-auto flex items-center gap-1.5 px-3 py-2 text-sm font-medium text-ink/45 transition-colors hover:text-foreground"
        title="Development only"
      >
        <FlaskConical className="size-3.5" />
        From JSON
      </button>
      <DevInstallDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
