// 假的模型服務:OpenAI 相容的 /chat/completions,回答由呼叫端的 decide() 決定。只給測試用,不連外網。
import { createServer } from "node:http";

const CHUNK_CHARS = 24;
const USAGE = { prompt_tokens: 1000, completion_tokens: 50 };

/** 上游看到的工具名把點換成破折號(src/ext/providers/ai-chat.ts 的 toWireToolName)。 */
const wireName = (name) => name.replace(/[^a-zA-Z0-9_-]/g, "-");

async function readJson(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return JSON.parse(body || "{}");
}

async function* piecesOf(text) {
  if (typeof text !== "string") {
    yield* text;
    return;
  }
  for (let i = 0; i < text.length; i += CHUNK_CHARS) yield text.slice(i, i + CHUNK_CHARS);
}

/**
 * 啟動假模型,回傳 { url, close }。
 * @param {{ port?: number, decide: (request: any) => { text?: string | AsyncIterable<string>, calls?: { name: string, args: unknown }[] } | Promise<any>, other?: (path: string) => void }} options
 *   decide 收到整份請求(messages、tools),回這一步要說的字與要叫的工具。text 給 async iterable 就照它的步調寫。
 */
export async function startScriptedModel({ port = 0, decide, other }) {
  let count = 0;
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    if (path !== "/chat/completions") {
      other?.(path);
      res.writeHead(204).end();
      return;
    }
    void (async () => {
      const request = await readJson(req);
      const { text = "", calls = [] } = await decide(request);
      count += 1;
      const toolCalls = calls.map((call, index) => ({
        id: `call_${count}_${index}`,
        type: "function",
        function: { name: wireName(call.name), arguments: JSON.stringify(call.args) },
      }));
      const finish = toolCalls.length > 0 ? "tool_calls" : "stop";
      if (!request.stream) {
        let content = "";
        for await (const piece of piecesOf(text)) content += piece;
        const message = { role: "assistant", content, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message, finish_reason: finish }], usage: USAGE }));
        return;
      }
      res.setHeader("content-type", "text/event-stream");
      const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
      for await (const content of piecesOf(text)) send({ choices: [{ delta: { content } }] });
      toolCalls.forEach((call, index) => send({ choices: [{ delta: { tool_calls: [{ index, ...call }] } }] }));
      send({ choices: [{ delta: {}, finish_reason: finish }] });
      send({ choices: [], usage: USAGE });
      res.end("data: [DONE]\n\n");
    })().catch((error) => {
      console.error("[scripted-model]", error);
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    url: `http://localhost:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
