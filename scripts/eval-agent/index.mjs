// AI 助理做不做得到人交代的事:二十幾題,每題鋪好內容、說一句話、用程式檢查結果。說明見 README.md。
//
//   EVAL_AI_KEY=… EVAL_AI_MODEL=… pnpm run eval:ai [題目代號…]    真的模型,會花錢
//   pnpm run eval:ai --self-test [題目代號…]                       照劇本演的模型,不連外網、不花錢
import process from "node:process";
import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core";
import quickJsVariant from "@jitl/quickjs-singlefile-browser-release-sync";
import { localWorker } from "../lib/local-worker.mjs";
import { siteSql } from "../lib/sample-site.mjs";
import { startScriptedModel } from "../lib/scripted-model.mjs";
import { startGateway } from "./gateway.mjs";
import { bad, good } from "./scripted.mjs";
import { openSite } from "./site.mjs";
import { tasks } from "./tasks.mjs";

const DEFAULT_MAX_CALLS = 200;
const DEFAULT_BASE_URL = { openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com" };
const SITE_TITLE = "Home Cooking";
const CODE_TIMEOUT_MS = 5_000;
const CODE_MEMORY_BYTES = 64 * 1024 * 1024;

function fail(message) {
  console.error(message);
  process.exit(2);
}

function chooseTasks(ids) {
  const unknown = ids.filter((id) => !tasks.some((task) => task.id === id));
  if (unknown.length > 0) fail(`不認得的題目:${unknown.join(", ")}\n可以用的:\n  ${tasks.map(({ id }) => id).join("\n  ")}`);
  return ids.length > 0 ? tasks.filter(({ id }) => ids.includes(id)) : tasks;
}

/** 真的模型的設定,全部從環境變數來。 */
function providerFromEnv(env) {
  if (env.CI) fail("AI 評測會花錢,不在 CI 裡跑。");
  const mode = env.EVAL_AI_MODE ?? "openai";
  if (!Object.hasOwn(DEFAULT_BASE_URL, mode)) fail("EVAL_AI_MODE 只能是 openai 或 anthropic。");
  if (!env.EVAL_AI_KEY || !env.EVAL_AI_MODEL) fail("要先設 EVAL_AI_KEY 與 EVAL_AI_MODEL。只想檢查評測本身,用 --self-test。");
  const maxCalls = Number(env.EVAL_AI_MAX_CALLS ?? DEFAULT_MAX_CALLS);
  if (!Number.isInteger(maxCalls) || maxCalls < 1) fail("EVAL_AI_MAX_CALLS 要是正整數。");
  const baseUrl = (env.EVAL_AI_BASE_URL ?? DEFAULT_BASE_URL[mode]).replace(/\/+$/, "");
  return { mode, baseUrl, key: env.EVAL_AI_KEY, model: env.EVAL_AI_MODEL, maxCalls };
}

/** 助理要跑的小程式:跟後台面板一樣放進 QuickJS,沒有網路也碰不到這台電腦。 */
async function runCode(code) {
  const quickJs = await newQuickJSWASMModuleFromVariant(quickJsVariant);
  try {
    const result = quickJs.evalCode(code, {
      shouldInterrupt: shouldInterruptAfterDeadline(Date.now() + CODE_TIMEOUT_MS),
      memoryLimitBytes: CODE_MEMORY_BYTES,
    });
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error: String(error.message ?? error) };
  }
}

/** 一題:鋪內容、說那句話、比對前後。 */
async function runTask(site, task, { stopped, prepare }) {
  const locale = task.id.startsWith("zh-") ? "zh-Hant" : "en";
  const made = await site.seed({ locale, siteTitle: SITE_TITLE, posts: task.posts, messages: task.messages ?? [] });
  prepare?.(made);
  const before = await site.snapshot();
  const run = await site.converse(task.say, { reply: task.reply, runCode, stopped });
  const after = await site.snapshot();
  const finished = run.status === "text" || run.status === "ask";
  return { run, problems: [...(finished ? [] : [`it stopped early (${run.status || "no answer"})`]), ...task.check({ before, after, made, run })] };
}

function printResult(label, passed, { run, problems }, calls) {
  const tokens = `${run.inputTokens + run.outputTokens} tokens`;
  console.log(`${passed ? "PASS" : "FAIL"}  ${label.padEnd(30)} ${String(run.steps).padStart(2)} steps  ${String(calls).padStart(2)} calls  ${tokens}`);
  if (!passed) for (const problem of problems) console.log(`      - ${problem}`);
}

/** 真的模型:每題一次,撞到上限就停,剩下的算沒跑。 */
async function evaluate(site, chosen, gateway) {
  const totals = { passed: 0, steps: 0, input: 0, output: 0 };
  let ran = 0;
  for (const task of chosen) {
    if (gateway.capped()) break;
    const start = gateway.calls();
    const result = await runTask(site, task, { stopped: gateway.capped });
    if (gateway.capped()) {
      console.log(`STOP  ${task.id}: 到達呼叫上限`);
      break;
    }
    ran += 1;
    const passed = result.problems.length === 0;
    printResult(task.id, passed, result, gateway.calls() - start);
    if (!passed && result.run.said.length > 0) console.log(`      last words: ${result.run.said.at(-1).replaceAll("\n", " ").slice(0, 300)}`);
    totals.passed += passed ? 1 : 0;
    totals.steps += result.run.steps;
    totals.input += result.run.inputTokens;
    totals.output += result.run.outputTokens;
  }
  console.log(`\n${totals.passed}/${chosen.length} passed, ${chosen.length - ran} not run`);
  console.log(`${totals.steps} steps, ${gateway.calls()} model calls, ${totals.input} input + ${totals.output} output tokens`);
  return totals.passed === chosen.length;
}

/** 評測本身對不對:做得好的劇本要過,做錯的每一種都要被抓到。 */
async function selfTest(site, chosen, play) {
  let wrong = 0;
  for (const task of chosen) {
    const scripts = [["good", good[task.id]], ...bad[task.id].map((script, i) => [`bad ${i + 1}`, script])];
    for (const [name, script] of scripts) {
      const result = await runTask(site, task, { prepare: (made) => play(script(made)) });
      const passed = result.problems.length === 0;
      const expected = passed === (name === "good");
      if (!expected) wrong += 1;
      console.log(`${expected ? "ok   " : "WRONG"} ${task.id} / ${name}: ${passed ? "passed" : result.problems.join("; ")}`);
      if (!expected) console.log(`      ${JSON.stringify(result.run)}`);
    }
  }
  console.log(wrong === 0 ? "\n每一題都分得出好壞。" : `\n${wrong} 個劇本的結果跟預期不同。`);
  return wrong === 0;
}

const args = process.argv.slice(2).filter((arg) => arg !== "--");
const isSelfTest = args.includes("--self-test");
const chosen = chooseTasks(args.filter((arg) => arg !== "--self-test"));

let steps = [];
let model = null;
let provider;
if (isSelfTest) {
  model = await startScriptedModel({ decide: () => steps.shift() ?? { text: "(劇本演完了)" } });
  provider = { mode: "openai", baseUrl: model.url, key: "self-test", model: "scripted", maxCalls: 1_000 };
} else {
  provider = providerFromEnv(process.env);
  console.log(`${chosen.length} 題,模型 ${provider.model}(${new URL(provider.baseUrl).host})。`);
  console.log(`最多呼叫模型 ${provider.maxCalls} 次,費用算在你的 key 上;要改設 EVAL_AI_MAX_CALLS。\n`);
}

const worker = localWorker({ seedSql: siteSql });
let gateway = null;
async function stop() {
  await gateway?.close();
  await model?.close();
  await worker.stop();
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void stop().then(() => process.exit(130)));

let passed = false;
try {
  gateway = await startGateway(provider);
  const site = await openSite(await worker.start());
  await site.settings({
    "core.ai.mode": provider.mode,
    "core.ai.baseUrl": gateway.url,
    "core.ai.apiKey": "added-by-the-gateway",
    "core.ai.model": provider.model,
  });
  passed = isSelfTest ? await selfTest(site, chosen, (script) => (steps = script)) : await evaluate(site, chosen, gateway);
} catch (error) {
  console.error(`評測中斷:${error.message}\n${worker.logTail(30)}`);
}
await stop();
process.exit(passed ? 0 : 1);
