// 照劇本演的模型。使用者那句話裡的大寫字決定演哪一段;它只叫工具,站上真的發生什麼由產品決定。
//
// 劇本會停在一半(gate),名字是那句話裡雙引號中的字;測試看完再 POST /release/<名字> 放行(helpers.ts 的
// release),不看中間畫面的測試先放行。這樣不必猜要等幾秒。
import { startScriptedModel } from "../scripts/lib/scripted-model.mjs";

const GATE_TIMEOUT_MS = 30_000;
const gates = new Map();

function gateOf(name) {
  if (!gates.has(name)) {
    let open;
    const opened = new Promise((resolve) => (open = resolve));
    gates.set(name, { opened, open });
  }
  return gates.get(name);
}

const gate = (name) => Promise.race([gateOf(name).opened, new Promise((resolve) => setTimeout(resolve, GATE_TIMEOUT_MS))]);

const paragraph = (n) => `Paragraph ${n}. Wash and cut the vegetables, heat the oil, then taste before serving.\n\n`;

const plan = (active) => ({
  name: "core.plan.update",
  args: {
    steps: ["Find the post", "Write the excerpt"].map((text, i) => ({
      text,
      status: i < active ? "done" : i === active ? "in_progress" : "pending",
    })),
  },
});

/** 對話裡最後一份列表結果的第一筆。 */
function firstListed(messages) {
  for (const message of messages.toReversed()) {
    if (message.role !== "tool") continue;
    try {
      const { items } = JSON.parse(message.content);
      if (items?.[0]) return items[0];
    } catch {
      // 不是列表的結果。
    }
  }
  return null;
}

/** 使用者那句話裡雙引號中的字。 */
const quoted = (text) => /"([^"]+)"/.exec(text)?.[1] ?? "";

/** 每一段劇本:step 是這句話之後模型的第幾步(0 起算)。 */
const scripts = {
  // 找到一篇文章、改它的摘要。第一次查詢之後停在 gate,測試看得到進行中的步驟。
  EXCERPT: async (step, text, messages) => {
    const find = { name: "content.blog_post.list", args: { filters: [{ field: "title", is: "equals", value: quoted(text) }] } };
    if (step === 0) return { text: "Looking for the post.", calls: [plan(0), find] };
    if (step === 1) {
      await gate(quoted(text));
      const post = firstListed(messages);
      const update = { name: "content.blog_post.update", args: { id: post?.id ?? "missing", data: { excerpt: "Dinner in fifteen minutes." } } };
      return { calls: [plan(1), update] };
    }
    if (step === 2) return { text: "One change is ready.", calls: [{ name: "core.changes.review", args: {} }] };
    return { text: "The new excerpt is live." };
  },
  // 一篇很長的回答,寫到一半停住,放行之後再寫完。
  LONG: async (step, text) => ({
    text: (async function* () {
      for (let n = 1; n <= 25; n += 1) yield paragraph(n);
      await gate(quoted(text));
      for (let n = 26; n <= 50; n += 1) yield paragraph(n);
      yield "The end.";
    })(),
  }),
};

async function decide({ messages = [] }) {
  const at = messages.findLastIndex((m) => m.role === "user" && Object.keys(scripts).some((key) => String(m.content).startsWith(key)));
  if (at < 0) return { text: "Hello." };
  const text = String(messages[at].content);
  const step = messages.slice(at + 1).filter((m) => m.role === "assistant").length;
  return scripts[text.split(" ")[0]](step, text, messages);
}

export const startModel = (port) =>
  startScriptedModel({
    port,
    decide,
    // GET /ready、POST /release/<gate>
    other: (path) => {
      if (path.startsWith("/release/")) gateOf(decodeURIComponent(path.slice("/release/".length))).open();
    },
  });
