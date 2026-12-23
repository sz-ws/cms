import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startGateway } from "./gateway.mjs";

const KEY = "real-key-123";
const seen: { url?: string; headers: IncomingHttpHeaders }[] = [];
let status = 200;
const provider = createServer((req, res) => {
  seen.push({ url: req.url, headers: req.headers });
  res.writeHead(status, { "content-type": "application/json" });
  res.end(status === 200 ? '{"ok":true}' : `{"error":"bad key ${KEY}"}`);
});
let baseUrl = "";
beforeAll(async () => {
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
});
afterAll(() => void provider.close());

const post = (url: string) => fetch(url, { method: "POST", headers: { authorization: "Bearer placeholder" }, body: "{}" });

describe("startGateway", () => {
  it("swaps the placeholder for the real key and stops at the cap", async () => {
    const gateway = await startGateway({ mode: "openai", baseUrl, key: KEY, maxCalls: 2 });
    expect((await post(`${gateway.url}/chat/completions`)).status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ url: "/v1/chat/completions", headers: { authorization: `Bearer ${KEY}` } });
    await post(`${gateway.url}/chat/completions`);
    expect(gateway.capped()).toBe(false);
    const sent = seen.length;
    expect((await post(`${gateway.url}/chat/completions`)).status).toBe(403);
    expect(seen).toHaveLength(sent);
    expect(gateway.calls()).toBe(2);
    expect(gateway.capped()).toBe(true);
    await gateway.close();
  });

  it("never passes on a key that the provider repeats in an error", async () => {
    status = 401;
    const gateway = await startGateway({ mode: "anthropic", baseUrl, key: KEY, maxCalls: 1 });
    const res = await post(`${gateway.url}/v1/messages`);
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain(KEY);
    expect(seen.at(-1)?.headers["x-api-key"]).toBe(KEY);
    expect(seen.at(-1)?.headers.authorization).toBeUndefined();
    await gateway.close();
  });
});
