import type { AgentSkill } from "@/ext/agent-skills";

// 給 AI 助理的技能。藍新沒有自己的工具:能做的是讀設定(密鑰只看得到「有這一欄」)、讀訂單,
// 然後把人帶到對的地方。

export const newebpaySkills: AgentSkill[] = [
  {
    id: "card-payment-trouble",
    title: { en: "Card payment does not work", "zh-Hant": "刷卡付款有問題" },
    when: {
      en: "When card payment is missing at checkout, fails, or an order stays unpaid after the customer paid by card.",
      "zh-Hant": "結帳頁沒有刷卡、刷卡失敗，或客人刷了卡訂單還是未付款的時候。",
    },
    instructions: {
      en: `1. Read the settings: core.settings.get { keys: ["ext.newebpay.merchantId", "ext.newebpay.env", "core.siteUrl", "ext.shop.cardProvider"] }. HashKey and HashIV are secret. You can never read them; ask the user to check them, and never ask for them in chat.
2. No card option at checkout: ext.shop.cardProvider must be "newebpay" (Settings, Shop).
3. Payment fails right away: the merchant ID, both keys and the environment must belong together. The test and live platforms each have their own store and keys, and they do not mix. The user can run a test payment at /admin/ext/newebpay.
4. Paid by card, order still unpaid: core.siteUrl must be this site's real public https address, because the payment company reports the result there. If it is empty or wrong, the report never arrives. Then read the order with shop.orders.get.
5. Never mark a card order as paid because the customer says so. The user checks the transaction in the NewebPay store admin first.
6. Tell the user which setting to change and where. Payment settings are changed by hand.`,
      "zh-Hant": `1. 先讀設定:core.settings.get { keys: ["ext.newebpay.merchantId", "ext.newebpay.env", "core.siteUrl", "ext.shop.cardProvider"] }。HashKey 和 HashIV 是密鑰,你讀不到;請使用者自己核對,不要叫使用者貼在對話裡。
2. 結帳頁沒有刷卡:ext.shop.cardProvider 要是 "newebpay"(設定 → 商店)。
3. 一付款就失敗:商店代號、兩把金鑰、環境要是同一組。測試機和正式機各有自己的商店與金鑰,不能混用。使用者可以在 /admin/ext/newebpay 做一筆測試付款。
4. 刷了卡、訂單還是未付款:core.siteUrl 要是這個網站真正的公開 https 網址,藍新會把結果回報到那裡。空白或寫錯就收不到。接著用 shop.orders.get 看那筆訂單。
5. 不要因為客人說刷過了就把訂單標成已付款。先請使用者到藍新商店後台確認那筆交易。
6. 告訴使用者要改哪一個設定、在哪裡改。金流設定要由人自己改。`,
    },
  },
  {
    id: "go-live",
    title: { en: "Switch card payment to live", "zh-Hant": "刷卡改成正式收款" },
    when: {
      en: "When someone is ready to take real card payments or asks whether the shop is still in test mode.",
      "zh-Hant": "準備正式收刷卡款項，或想知道現在是不是還在測試的時候。",
    },
    instructions: {
      en: `1. Read core.settings.get { keys: ["ext.newebpay.env", "ext.newebpay.merchantId", "core.siteUrl", "ext.shop.cardProvider"] }. env "test" means no card is really charged; "prod" is live.
2. Go through this list with the user, one item at a time:
   - The live store at NewebPay is approved and credit card is turned on.
   - Settings, 藍新金流: the live merchant ID, HashKey and HashIV (not the test ones), and the environment set to live.
   - Settings, General: the site address is the real https address.
   - Settings, Shop: card payment is "newebpay".
3. You cannot change these settings, and you cannot see the two keys. The user fills them in.
4. Then the user makes one small real purchase. Find it with shop.orders.list { status: "paid" } and check the amount.
5. The user refunds that purchase in the NewebPay store admin, then it can be recorded with shop.orders.transition { orderNo, to: "refunded" }.`,
      "zh-Hant": `1. 讀 core.settings.get { keys: ["ext.newebpay.env", "ext.newebpay.merchantId", "core.siteUrl", "ext.shop.cardProvider"] }。env 是 "test" 就不會真的扣款,"prod" 是正式。
2. 跟使用者一項一項確認:
   - 藍新的正式商店已經審核通過,信用卡也開通了。
   - 設定 → 藍新金流:填的是正式的商店代號、HashKey、HashIV(不是測試的),環境選正式機。
   - 設定 → 一般:網站網址是真正的 https 網址。
   - 設定 → 商店:信用卡付款是 "newebpay"。
3. 這些設定你改不了,兩把金鑰你也看不到,要由使用者自己填。
4. 接著請使用者真的買一筆小額的。用 shop.orders.list { status: "paid" } 找到它,核對金額。
5. 使用者在藍新商店後台把那一筆退款後,可以用 shop.orders.transition { orderNo, to: "refunded" } 登記。`,
    },
  },
];
