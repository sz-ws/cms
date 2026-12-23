# e2e/:瀏覽器測試

Playwright 開真的 Chromium,對著 production build 跑:本機 workerd(`wrangler dev --local`)、全新的暫存 D1,
跑完就刪。不連外網,模型是照劇本回答的假伺服器。

```sh
pnpm exec opennextjs-cloudflare build && node scripts/split-server-chunks.mjs   # 改過 src/ 就要重 build
pnpm run test:e2e                                                              # 埠 4193、4194;要換設 E2E_PORT
pnpm run test:e2e a11y                                                         # 只跑一個檔案
```

第一次在自己的電腦上跑,先 `pnpm exec playwright install chromium`。失敗時的報告在 `playwright-report/`,CI 會把它附上。

| 檔案 | 內容 |
|---|---|
| `setup.e2e.ts` | 全新的站:第一次設定、登出、登入。其他測試都從它存下來的登入狀態開始 |
| `post.e2e.ts` | 寫一篇文章、發佈、下架、刪除,每一步都從訪客那一側看 |
| `assistant.e2e.ts` | AI 助理:進行中的步驟、核可、內容真的改了;它在寫的時候往上捲不會被拉走 |
| `keyboard.e2e.ts` | 只用鍵盤登入、讀完並核可一項變更 |
| `a11y.e2e.ts` | axe 檢查五個頁面,只看 serious 與 critical |
| `known-contrast.ts` | 已知太淡、還沒修的字,逐頁列出 |
| `serve.mjs`、`model.mjs` | 開 Worker 與假模型;劇本寫在 `model.mjs` |

寫新測試時:

- 檔名用 `*.e2e.ts`,vitest 才不會收進去。
- 不用固定的等待時間。要看「做到一半」的畫面,讓劇本停在 gate,看完再 `release()`。
- 伺服器先畫好的頁面要等 hydrate 完才能操作,先等一個只有瀏覽器會畫的東西(例如 `.tiptap`)。
- axe 找到新的問題就修,不要關規則,也不要往 `known-contrast.ts` 加東西。

沒有測的:結帳。商店(`extensions/shop`)不在預設的 `extensions/registry.ts` 裡,要測就得改那個檔案。
