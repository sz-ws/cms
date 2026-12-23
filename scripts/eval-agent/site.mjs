// 用站台自己的 API 操作評測站:鋪內容、讀現況、像後台面板那樣把一段對話走完。
import { localSetupToken } from "../lib/local-worker.mjs";

const MAX_ROUNDS = 25;
const LIMIT_WAIT_MS = 5_000;
const EXECUTE_WAIT_MS = 500;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 段落 → 編輯器存的文件;字串裡的 [字](網址) 變成連結。 */
export const doc = (...paragraphs) => ({
  type: "doc",
  content: paragraphs.map((line) => ({
    type: "paragraph",
    content: line.split(/(\[[^\]]+\]\([^)]+\))/).filter(Boolean).map((part) => {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
      return link
        ? { type: "text", text: link[1], marks: [{ type: "link", attrs: { href: link[2] } }] }
        : { type: "text", text: part };
    }),
  })),
});

const textOf = (node) => node.text ?? (node.content ?? []).map(textOf).join("");
/** 文件 → 每一段的純文字。 */
export const paragraphs = (value) => (value?.content ?? []).map(textOf);
/** 文件裡所有連結的網址。 */
export const links = (node) => [
  ...(node?.marks ?? []).flatMap((mark) => (mark.type === "link" ? [mark.attrs.href] : [])),
  ...(node?.content ?? []).flatMap(links),
];

export async function openSite(base) {
  const origin = new URL(base).origin;
  let cookie = "";

  async function call(method, path, body) {
    const res = await fetch(new URL(path, base), {
      method,
      headers: { origin, cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = res.headers.getSetCookie();
    if (set.length > 0) cookie = set.map((line) => line.split(";")[0]).join("; ");
    return res;
  }
  async function json(method, path, body) {
    const res = await call(method, path, body);
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
    return res.json();
  }
  /** 後台助理的兩個端點有每分鐘的次數上限;撞到就等一下再送。 */
  async function patient(path, body) {
    for (;;) {
      const res = await call("POST", path, body);
      if (res.status === 429) {
        await pause(LIMIT_WAIT_MS);
        continue;
      }
      if (!res.ok) throw new Error(`POST ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
      return res.json();
    }
  }

  const settings = (entries) => json("PUT", "/api/settings", { entries });
  const list = async (type) => (await json("GET", `/api/ext/${type}?perPage=100`)).items;

  await json("POST", "/api/setup", {
    email: "eval@example.com",
    password: "evaluation-only",
    name: "Eval",
    siteTitle: "Eval",
    setupToken: localSetupToken(),
  });

  /** 站上現在的樣子,之後拿來比較。 */
  async function snapshot() {
    const [posts, messages, home] = await Promise.all([list("blog/post"), list("contact/submission"), call("GET", "/login")]);
    return { posts, messages, siteTitle: /<title>([^<]*)<\/title>/.exec(await home.text())?.[1] ?? "" };
  }

  /** 清空,再鋪這一題的內容。回傳 { 代號: 文章 }。 */
  async function seed({ locale, siteTitle, posts, messages }) {
    for (const type of ["blog/post", "contact/submission"]) {
      for (const { id } of await list(type)) await json("DELETE", `/api/ext/${type}/${id}`);
    }
    await settings({ "core.locale": locale, "core.content.defaultLocale": locale, "core.siteTitle": siteTitle });
    const made = {};
    for (const [name, post] of Object.entries(posts)) made[name] = (await json("POST", "/api/ext/blog/post", post)).entry;
    for (const message of messages) await json("POST", "/api/ext/contact/submission", message);
    return made;
  }

  /** 核可整組變更;一次做不完就再送,直到 done。 */
  async function approve(changeSet) {
    const body = { changeSetId: changeSet.id, approve: changeSet.items.map(({ id }) => id), reject: [] };
    for (;;) {
      const result = await patient("/api/admin/agent/execute", body);
      if (result.done) return result;
      await pause(EXECUTE_WAIT_MS);
    }
  }

  /**
   * 送出一句話,走到它停下來。每一組變更都核可(檢查看的是做完之後的內容)。
   * reply:它問問題時的回答;沒有就停在那裡。反問卡與用文字問都算,只回一次。
   */
  async function converse(say, { reply, runCode, stopped = () => false } = {}) {
    const run = { status: "", said: [], asked: null, proposed: [], steps: 0, inputTokens: 0, outputTokens: 0 };
    let messages = [{ role: "user", content: [{ type: "text", text: say }] }];
    let runId;
    let resume = false;
    const answerTool = (toolUseId, content, isError) =>
      messages.push({ role: "user", content: [{ type: "tool_result", toolUseId, content, ...(isError ? { isError: true } : {}) }] });

    for (let round = 0; round < MAX_ROUNDS && !stopped(); round += 1) {
      const outcome = await patient("/api/admin/agent/chat", { messages, mode: "ask", resume, ...(runId ? { runId } : {}) });
      messages = [...(outcome.compacted ?? messages), ...outcome.appended];
      runId = outcome.runId ?? runId;
      resume = true;
      run.status = outcome.status;
      run.steps += outcome.steps ?? 0;
      run.inputTokens += outcome.usage?.inputTokens ?? 0;
      run.outputTokens += outcome.usage?.outputTokens ?? 0;
      if (outcome.text) run.said.push(outcome.text);

      if (outcome.status === "paused") continue;
      if (outcome.status === "changes") {
        run.proposed.push(...outcome.changeSet.items);
        const { items, content } = await approve(outcome.changeSet);
        answerTool(outcome.toolUseId, content, !items.some(({ state }) => state === "done"));
      } else if (outcome.status === "code") {
        answerTool(outcome.toolUseId, JSON.stringify(await runCode(outcome.code.code)));
      } else if (outcome.status === "ask") {
        run.asked = outcome.ask.question;
        if (!reply) return run;
        const choice = outcome.ask.options?.find((o) => `${o.label} ${o.hint ?? ""} ${o.value}`.includes(reply))?.value;
        const values = outcome.ask.fields && Object.fromEntries(outcome.ask.fields.map(({ key }) => [key, reply]));
        const answer = values ? { values } : choice ? { choice } : { freeText: reply };
        answerTool(outcome.toolUseId, JSON.stringify({ answered: true, ...answer }));
        reply = undefined;
      } else if (outcome.status === "text" && !run.asked && run.proposed.length === 0 && /[?？]\s*$/m.test(outcome.text)) {
        // 用一般的字問,不是用反問卡。
        run.asked = outcome.text;
        if (!reply) return run;
        messages.push({ role: "user", content: [{ type: "text", text: reply }] });
        reply = undefined;
        resume = false;
      } else {
        if (outcome.status === "error") run.status = `error: ${outcome.error}`;
        if (outcome.status === "limit") run.status = `limit: ${outcome.reason}`;
        return run;
      }
    }
    if (!stopped()) run.status = "too many rounds";
    return run;
  }

  return { settings, seed, snapshot, converse };
}
