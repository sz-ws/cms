// 站台與模型供應商中間的一站。站台只知道這裡的網址,拿到的是假的 key;真的 key 在這裡才加上去,
// 所以不會進 D1、也不會出現在 wrangler 的 log。每一次呼叫都在這裡數,到上限就不再往外送。
import { createServer } from "node:http";

const PASS_HEADERS = ["content-type", "accept", "anthropic-version", "anthropic-beta"];

/**
 * @param {{ mode: "openai" | "anthropic", baseUrl: string, key: string, maxCalls: number }} options
 * @returns {Promise<{ url: string, calls: () => number, capped: () => boolean, close: () => Promise<void> }>}
 */
export async function startGateway({ mode, baseUrl, key, maxCalls }) {
  let calls = 0;
  let capped = false;
  const auth = mode === "anthropic" ? { "x-api-key": key } : { authorization: `Bearer ${key}` };

  async function forward(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (calls >= maxCalls) {
      capped = true;
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `the evaluation stopped at ${maxCalls} model calls` } }));
      return;
    }
    calls += 1;
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const headers = Object.fromEntries(PASS_HEADERS.flatMap((name) => (req.headers[name] ? [[name, req.headers[name]]] : [])));
    const upstream = await fetch(`${baseUrl}${req.url}`, {
      method: "POST",
      headers: { ...headers, ...auth },
      body: Buffer.concat(chunks),
      signal: gone.signal,
    });
    const type = upstream.headers.get("content-type") ?? "application/json";
    if (!upstream.ok) {
      // 有的供應商會在錯誤裡重複 key。
      const text = (await upstream.text()).replaceAll(key, "[key]");
      res.writeHead(upstream.status, { "content-type": type }).end(text);
      return;
    }
    res.writeHead(upstream.status, { "content-type": type });
    for await (const chunk of upstream.body ?? []) res.write(chunk);
    res.end();
  }

  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    forward(req, res).catch((error) => {
      if (res.destroyed) return;
      console.error(`[gateway] ${String(error.cause?.message ?? error.message).replaceAll(key, "[key]")}`);
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "the model provider could not be reached" } }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://localhost:${server.address().port}`,
    calls: () => calls,
    capped: () => capped,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
