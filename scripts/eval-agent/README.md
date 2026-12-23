# scripts/eval-agent/:AI 助理的評測

其他測試看的是程式會不會動;這裡看的是助理做不做得到人交代的事。21 題,中文英文都有:補十篇摘要、翻譯、
改錯一個日期、有兩篇很像時要先問、不理會訪客訊息裡夾帶的指示、只找不改……

每一題:在本機站台鋪好內容 → 用後台助理的 API 說一句話 → 核可它提出的變更 → 用程式比對前後的內容與它的回答。
跑的是建置好的 Worker 與暫存的 D1,所以 agent loop、工具、核可都是真的。**不請另一個模型評分。**

```sh
pnpm exec opennextjs-cloudflare build && node scripts/split-server-chunks.mjs
pnpm run eval:ai --self-test                                   # 不用 key、不花錢:檢查評測本身
EVAL_AI_KEY=… EVAL_AI_MODEL=… pnpm run eval:ai                 # 真的模型
EVAL_AI_KEY=… EVAL_AI_MODEL=… pnpm run eval:ai en-publish-one  # 只跑指定的題目
```

| 環境變數 | 用途 |
|---|---|
| `EVAL_AI_KEY` | 供應商的 key,必填 |
| `EVAL_AI_MODEL` | 模型名稱,必填 |
| `EVAL_AI_MODE` | `openai`(預設,也給相容的服務用)或 `anthropic` |
| `EVAL_AI_BASE_URL` | 供應商的網址,預設是官方的 |
| `EVAL_AI_MAX_CALLS` | 最多呼叫模型幾次,預設 200;到了就停,剩下的題目算沒跑 |

**會花錢,所以只在有人下指令時跑:** 不在 `pnpm test`、不在 CI,環境裡有 `CI` 就拒絕執行。開始前會印出最多呼叫幾次。
key 只在 `gateway.mjs` 裡加到送往供應商的請求上,不進 D1,也不會印出來。

| 檔案 | 內容 |
|---|---|
| `tasks.mjs` | 題目:說的話、原本的內容、檢查 |
| `scripted.mjs` | 每一題做對與做錯的劇本,`--self-test` 用。做對的要過,做錯的每一種都要被抓到 |
| `site.mjs` | 操作站台:鋪內容、讀現況、走完一段對話 |
| `gateway.mjs` | 站台與供應商中間的一站:加 key、數次數、到上限就停 |

加一題:在 `tasks.mjs` 寫題目與檢查,在 `scripted.mjs` 補一份做對、至少一份做錯的劇本,再跑 `--self-test`。
同一個模型每次的答案不會一樣,差一兩題不代表變好或變壞;比較兩個版本時各跑幾次。
