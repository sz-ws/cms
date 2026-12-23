import { z } from "zod";
import { requireAuth, authErrorResponse } from "@/lib/auth";
import { assertSameOrigin, originErrorResponse } from "@/lib/security";
import { hitRateLimit } from "@/lib/rate-limit";
import { readBoundedJsonObject } from "@/lib/body-limit";
import type {
  AiChatContentBlock,
  AiChatMessage,
} from "@/ext/providers/ai";
import { AGENT_PAGE_PATH_MAX, AGENT_SELECTION_MAX, type AgentPageRequest } from "@/ext/agent-page-request";
import type { AgentChatOutcome, AgentLoopEvent } from "@/ext/agent-loop";
import type { Locale } from "@/lib/i18n/index";

// docs/spec-admin-agent.md §4:agent loop 的入口。
//
//   POST /api/admin/agent/chat   admin session + same-origin
//   body: { messages, mode?, runId?, resume?, page? }
//     messages  transcript 由前端持有。**不可信**:它只是模型的脈絡,不能證明任何事 ——
//               核可只認 /execute 的 change set,上限記在 server 的 run 上。
//     mode      人在面板選的工作方式:"ask"(預設)或 "draft"。只有這裡進得來。
//     runId     接續哪一次執行(上一個 outcome 給的)。
//     resume    true = 面板自己接著送的(paused 之後、卡片處理完之後);省略 = 人叫出來的,
//               上限重新算。
//
//     page      { path?, selection? } 助理是從哪一頁打開的,與人在那裡選取的字。path 是哪一筆
//               內容、叫什麼由這裡自己查(dx/agent-page.ts);只跟著這一個請求,不進 transcript。
//
// 兩種回應形狀,由請求端的 Accept 決定(1.32.0):
//   · 預設 → 單一 JSON body,就是 AgentChatOutcome。
//   · `Accept: text/event-stream` → SSE。過程事件逐一送出,**最後一個事件是
//     `event: outcome`,payload 與 JSON 模式的 body 是同一個物件**。
// 兩條路共用同一段 guard 與同一次 runAgentChat 呼叫;差別只在「怎麼把結果交出去」。
// 沒帶那個 Accept 的呼叫端行為與 1.31.0 一字不差。
//
// guard 順序照既有 admin mutation 慣例(/api/ai/generate、tokens、media-upload):
// same-origin → requireAuth("admin") → rate limit → body 上限 → zod。
// admin-only 是 spec §1.1 的第一條,不可協商:editor/guest 打不到這個端點。
//
// 本檔只做 guard 與接線;「LLM 說了什麼 → 站上發生什麼」的規則全在
// @/ext/agent-loop(守門測試因此不必先組出一個 HTTP request)。
//
// workers pool 地雷:agent-loop / agent-prompt / services 的相依鏈都會經 loader →
// interpret → next/navigation,靜態 import 會讓本檔連同它的測試載不起來 —— 全部
// 改為 handler 內 dynamic import(同 /api/ai/generate 的既有慣例),頂層只留
// type import(編譯期抹除)。

// 這幾個上限都必須**大於 loop 自己產生得出來的東西**:超過的那一則已經在對話裡了,每次都會
// 被退回,那段對話就再也送不出去。長度的正常管道是 loop 開頭的整理(agent-compact.ts,
// 60 則 / 約 16 萬字元),這裡只擋不合理的請求。
/** transcript 的位元組上限。 */
const MAX_BODY_BYTES = 2_000_000;
/** 訊息則數上限。 */
const MAX_MESSAGES = 200;
/** 單則訊息的 content block 數上限。模型一次可以叫很多個工具。 */
const MAX_BLOCKS = 100;
/**
 * 單一文字/結果字串的字元上限。模型一次最多寫 16000 個 token,英文大約是 64000 個字元。
 */
const MAX_BLOCK_CHARS = 100_000;
/** tool_use / tool_result 識別碼與 tool 名稱的長度上限。 */
const MAX_ID_CHARS = 200;

const textBlockSchema = z
  .object({ type: z.literal("text"), text: z.string().max(MAX_BLOCK_CHARS) })
  .strict();

const toolUseBlockSchema = z
  .object({
    type: z.literal("tool_use"),
    id: z.string().min(1).max(MAX_ID_CHARS),
    name: z.string().min(1).max(MAX_ID_CHARS),
    // 未驗的參數 —— 真正的驗證在執行端(spec §4:/execute 每次重新驗 schema)。
    input: z.unknown(),
  })
  .strict();

const toolResultBlockSchema = z
  .object({
    type: z.literal("tool_result"),
    toolUseId: z.string().min(1).max(MAX_ID_CHARS),
    content: z.string().max(MAX_BLOCK_CHARS),
    isError: z.boolean().optional(),
  })
  .strict();

const bodySchema = z
  .object({
    messages: z
      .array(
        z
          .object({
            role: z.enum(["user", "assistant"]),
            content: z
              .array(
                z.discriminatedUnion("type", [
                  textBlockSchema,
                  toolUseBlockSchema,
                  toolResultBlockSchema,
                ]),
              )
              .max(MAX_BLOCKS),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_MESSAGES),
    mode: z.enum(["ask", "draft"]).default("ask"),
    runId: z.string().min(1).max(MAX_ID_CHARS).optional(),
    resume: z.boolean().default(false),
    // 助理是從哪一頁打開的。只有路徑與選取的字:那是什麼內容、叫什麼,由這裡自己查。
    page: z
      .object({
        path: z.string().min(1).max(AGENT_PAGE_PATH_MAX).optional(),
        selection: z.string().min(1).max(AGENT_SELECTION_MAX).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

type ParsedBlock = z.infer<typeof bodySchema>["messages"][number]["content"][number];

/**
 * zod 推出的形狀 → AiChatMessage。
 *
 * 不用 `as`:`z.unknown()` 在 zod 4 會讓那個鍵在推導型別上變成選填,與
 * AiChatContentBlock 的 `input: unknown`(必填)不相容。逐塊重建讓編譯器真的檢查
 * 這兩個形狀對得上 —— 一個 cast 會在 Phase B 改了 block 形狀時安靜地繼續編譯。
 */
function toChatBlock(block: ParsedBlock): AiChatContentBlock {
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.type === "tool_use") {
    return {
      type: "tool_use",
      id: block.id,
      name: block.name,
      input: block.input,
    };
  }
  return {
    type: "tool_result",
    toolUseId: block.toolUseId,
    content: block.content,
    ...(block.isError === undefined ? {} : { isError: block.isError }),
  };
}

export async function POST(req: Request): Promise<Response> {
  try {
    assertSameOrigin(req);
  } catch (e) {
    const r = originErrorResponse(e);
    if (r) return r;
    throw e;
  }

  let user;
  try {
    user = await requireAuth("admin");
  } catch (e) {
    const r = authErrorResponse(e);
    if (r) return r;
    throw e;
  }

  // ai-generate 是 10/分鐘;對話是一來一往的互動,額度稍高才不會在正常使用中撞牆。
  // 每一次呼叫最多會打 8 次上游,所以這個數字同時是成本上限(30 × 8)。一件長工作由面板
  // 自己接著送好幾個請求,所以比原本的 20 高一點。
  if (
    await hitRateLimit(user.id, {
      namespace: "agent-chat",
      limit: 30,
      windowMs: 60_000,
    })
  ) {
    return Response.json({ error: "rate_limited" }, { status: 429 });
  }

  const body = await readBoundedJsonObject(req, MAX_BODY_BYTES, "agent-chat");
  if (!body.ok) {
    return body.reason === "too_large"
      ? Response.json({ error: "payload_too_large" }, { status: 413 })
      : Response.json({ error: "invalid_input" }, { status: 400 });
  }

  let parsed: z.infer<typeof bodySchema>;
  try {
    parsed = bodySchema.parse(body.value);
  } catch {
    return Response.json({ error: "invalid_input" }, { status: 400 });
  }

  // 沒有內容的 assistant 訊息:1.69.1 之前,模型的回覆在輸出上限被截斷時會留下這樣一則
  // (存在瀏覽器裡的對話可能還帶著)。略過它,對話才接得下去;使用者那一側的空訊息仍是錯的。
  const kept = parsed.messages.filter(
    (message) => message.role !== "assistant" || message.content.length > 0,
  );
  if (kept.length === 0 || kept.some((message) => message.content.length === 0)) {
    return Response.json({ error: "invalid_input" }, { status: 400 });
  }

  const messages: AiChatMessage[] = kept.map((message) => ({
    role: message.role,
    content: message.content.map(toChatBlock),
  }));

  // 見檔頭:全部 handler 內 dynamic import。
  const [
    { buildAgentToolRegistry },
    { createServices },
    { loadAgentSystemPrompt, resolveLocale },
    { runAgentChat },
    { getSiteTimeZone },
    { summarizeError },
  ] = await Promise.all([
    import("@/ext/agent-tools-runtime"),
    import("@/ext/services"),
    import("@/ext/agent-prompt"),
    import("@/ext/agent-loop"),
    import("@/lib/datetime-server"),
    import("@/ext/agent-tools"),
  ]);

  // 解析一次,兩個消費者共用:system prompt 的「Reply in …」與確認卡摘要的語言
  // (AgentTool.summarize,1.31.0)。分別解析等於留一條它們會分岔的縫。
  const locale = await resolveLocale();
  // 兩個端點共用同一個接線點 —— /chat 看得到的 tool 與 /execute 認得的 tool
  // 因此不可能分叉(agent-tools-runtime.ts 檔頭)。system prompt 裡的說明(1.60.0)
  // 也讀同一份,只寫得出這次真的交給模型的 tool。
  const registryPromise = buildAgentToolRegistry();
  const [registry, services, system, timeZone, page] = await Promise.all([
    registryPromise,
    createServices("core"),
    registryPromise.then((built) => loadAgentSystemPrompt(locale, built, parsed.mode)),
    getSiteTimeZone(),
    parsed.page ? pageNote(parsed.page, locale) : undefined,
  ]);

  const params = {
    messages,
    system,
    registry,
    ctx: { user, services },
    locale,
    timeZone,
    mode: parsed.mode,
    ...(page ? { page } : {}),
    ...(parsed.runId ? { runId: parsed.runId } : {}),
    startedByPerson: !parsed.resume,
  };

  if (wantsEventStream(req)) {
    return sseResponse(
      // signal:client 關掉分頁/按下開新對話時,正在等的上游呼叫一起中斷,不再往下跑。
      (onEvent) => runAgentChat({ ...params, onEvent, signal: req.signal }),
      summarizeError,
    );
  }

  const outcome = await runAgentChat(params);
  // 上游/工具層的失敗一律以 200 + status:"error" 透傳(同 /api/ai/generate 的
  // 「provider 結果被動透傳」哲學):HTTP 層只表達「這個請求本身有沒有被接受」。
  return Response.json(outcome);
}

/** 頁面查不到就當作沒有:少了這一段,對話照樣能用。 */
async function pageNote(page: AgentPageRequest, locale: Locale): Promise<string | undefined> {
  const [{ agentPageNote, resolveAgentPage }, { buildAdminMenu }] = await Promise.all([
    import("@/ext/dx/agent-page"),
    import("@/lib/admin-nav"),
  ]);
  try {
    const found = page.path ? await resolveAgentPage(page.path, locale, () => buildAdminMenu({ agent: false, people: true })) : null;
    return agentPageNote(found, page.selection);
  } catch (error) {
    console.error("[agent-chat] the page could not be read", error);
    return agentPageNote(null, page.selection);
  }
}

/** 只認明確的 `text/event-stream` 子字串。不接受萬用的 accept-all 值 —— 拿它當判準
 *  會讓每一個既有呼叫端在毫無改動的情況下換到另一種回應形狀。 */
function wantsEventStream(req: Request): boolean {
  return (req.headers.get("accept") ?? "").includes("text/event-stream");
}

/**
 * 把一次 runAgentChat 包成 SSE。
 *
 * 契約(前端的 SSE parser 依此而寫):
 *   · 每個過程事件 → `event: <AgentLoopEvent.type>` + `data: <該事件的 JSON>`
 *   · **最後一個** → `event: outcome` + `data: <AgentChatOutcome 的 JSON>`,然後關流
 *
 * outcome 送的是 runAgentChat 原樣回傳的物件 —— 與 JSON 模式**同一個值**,不是
 * 「為串流另外整理過的版本」。前端的 transcript 因此只認 outcome 一個來源
 * (components/admin/agent/transcript.ts 的鐵律),delta 純屬暫態顯示。
 *
 * client 斷線:`req.signal` 傳進 loop(中斷正在等的上游呼叫,也不再打下一次),同時 enqueue
 * 本身會 throw(controller 已關),故一律吞掉 —— 對著一條沒人聽的流報錯沒有意義。
 */
function sseResponse(
  run: (onEvent: (event: AgentLoopEvent) => void) => Promise<AgentChatOutcome>,
  describeError: (e: unknown) => string,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown): void => {
        try {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        } catch {
          // client 已斷線。loop 會在下一步的 signal 檢查停下來。
        }
      };
      // 一次上游呼叫最長可以等四分鐘(AGENT_CHAT_TIMEOUT_MS),這段時間沒有任何事件。
      // 每 15 秒送一行 SSE 註解,免得中間的代理把看起來閒置的連線關掉;前端的 parser 不理它。
      const keepAlive = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": keep-alive\n\n"));
        } catch {
          // client 已斷線。
        }
      }, 15_000);
      try {
        const outcome = await run((event) => send(event.type, event));
        send("outcome", outcome);
      } catch (e) {
        // runAgentChat 永不 throw(該函式的註解),這是保底:少了它,一個意外的
        // 例外會變成「串流開著、永遠不送 outcome」,前端就一直轉。
        console.error("[agent chat] run failed", e);
        send("outcome", {
          status: "error",
          error: describeError(e),
          appended: [],
          steps: 0,
          toolCalls: [],
        } satisfies AgentChatOutcome);
      } finally {
        clearInterval(keepAlive);
        try {
          controller.close();
        } catch {
          // 已因斷線關閉。
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      // 反向代理(nginx 等)預設會緩衝 upstream 回應,逐字送出就全白費。
      "X-Accel-Buffering": "no",
    },
  });
}
