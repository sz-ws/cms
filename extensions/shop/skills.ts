import type { AgentSkill } from "@/ext/agent-skills";

// 給 AI 助理的技能。只寫 shop.orders.* 真的做得到的事:退貨、改金額、改地址沒有工具,請人到後台做。

export const shopSkills: AgentSkill[] = [
  {
    id: "check-transfers",
    title: { en: "Check bank transfers", "zh-Hant": "核對匯款" },
    when: {
      en: "When someone wants to go through reported bank transfers or mark a transfer order as paid.",
      "zh-Hant": "要核對客人回報的匯款，或把匯款訂單標成已付款的時候。",
    },
    instructions: {
      en: `1. List the waiting orders: shop.orders.list { status: "awaiting_verify" }. If there are none, say so and stop.
2. Read each one with shop.orders.get. Show the user a short list: order number, customer name, total, and what the customer reported.
3. Ask which of these amounts have really arrived in the bank account. You cannot see the bank account, and what the customer reported is not proof.
4. For each order the user confirms, call shop.orders.verify { orderNo, note }. In the note, write what was matched, for example "Matched 1,280 on 3 May".
5. An order that has not arrived stays as it is. To send it back to the customer for a new report, the user does it in the admin under Shop, at /admin/ext/shop/verify.
6. A customer can also pay without reporting. Such an order is still pending_payment, and shop.orders.verify works on it too once the user confirms the money arrived.`,
      "zh-Hant": `1. 列出等待核對的訂單:shop.orders.list { status: "awaiting_verify" }。沒有就直接說沒有。
2. 每一筆用 shop.orders.get 讀,整理成簡短的清單給使用者:訂單編號、客人姓名、總金額、客人回報的內容。
3. 問使用者哪幾筆的錢真的進帳了。你看不到銀行帳戶,客人的回報也不算證明。
4. 使用者確認的每一筆,呼叫 shop.orders.verify { orderNo, note }。note 寫對到什麼,例如「5/3 進帳 1,280,已核對」。
5. 還沒進帳的訂單不要動。要退回讓客人重新回報,請使用者到後台的 /admin/ext/shop/verify 處理。
6. 客人也可能匯了款但沒有回報,訂單還是 pending_payment。使用者確認錢到了,一樣可以用 shop.orders.verify。`,
    },
  },
  {
    id: "ship-orders",
    title: { en: "Ship paid orders", "zh-Hant": "出貨" },
    when: {
      en: "When someone asks what needs shipping, or says orders have been sent or delivered.",
      "zh-Hant": "要看哪些訂單該出貨，或告訴你已經寄出、已經送達的時候。",
    },
    instructions: {
      en: `1. What needs shipping: shop.orders.list { status: "paid" }. Read each one with shop.orders.get for the items, address and phone number.
2. Give the user a packing list: order number, items with quantities, recipient, phone, address, and any note from the customer.
3. After the user says a parcel is sent, call shop.orders.transition { orderNo, to: "shipped", note }. Put the carrier and tracking number in the note. Never mark an order shipped because it "should" have gone out.
4. When it has arrived, use { orderNo, to: "completed" }. Only shipped orders can be completed.
5. If an address looks incomplete, point it out before the user packs it. There is no tool to change an address, so the user has to sort it out with the customer.`,
      "zh-Hant": `1. 該出貨的:shop.orders.list { status: "paid" }。每一筆用 shop.orders.get 讀品項、地址和電話。
2. 給使用者一份揀貨清單:訂單編號、品項與數量、收件人、電話、地址、客人的備註。
3. 使用者說寄出了,才呼叫 shop.orders.transition { orderNo, to: "shipped", note }。note 寫物流公司和追蹤號碼。不要因為「應該寄了」就標成已出貨。
4. 送達後用 { orderNo, to: "completed" }。只有已出貨的訂單可以改成已完成。
5. 地址看起來不完整,在包貨之前就提出來。沒有工具可以改地址,要請使用者跟客人確認。`,
    },
  },
  {
    id: "cancel-refund",
    title: { en: "Cancel or refund an order", "zh-Hant": "取消或退款" },
    when: {
      en: "When someone wants to cancel an order, record a refund, or handle a return.",
      "zh-Hant": "要取消訂單、登記退款，或處理退貨的時候。",
    },
    instructions: {
      en: `1. Read the order with shop.orders.get. The status and the notes decide what is possible.
2. Not paid yet (pending_payment or awaiting_verify): shop.orders.transition { orderNo, to: "cancelled", note }. If it is awaiting_verify, first ask whether the transfer arrived; if it did, the customer needs their money back.
3. Paid but not shipped: the user returns the money first, in the bank or the payment company's own site. Only then record it with { orderNo, to: "refunded", note }. This tool never moves money, so say that clearly.
4. Shipped or completed: the status cannot go back. Send the user to the returns page, /admin/ext/shop/returns. There is no tool for returns.
5. Put the reason in the note. Cancelled and refunded are final, so name the order and the amount before you ask for approval.`,
      "zh-Hant": `1. 先用 shop.orders.get 讀訂單。能怎麼做要看狀態和備註。
2. 還沒付款(pending_payment 或 awaiting_verify):shop.orders.transition { orderNo, to: "cancelled", note }。如果是 awaiting_verify,先問錢有沒有進帳;有的話要把錢還給客人。
3. 已付款、還沒出貨:使用者要先在銀行或金流公司的後台把錢退掉,再用 { orderNo, to: "refunded", note } 登記。這個工具不會動到錢,要跟使用者說清楚。
4. 已出貨或已完成:狀態不能往回改。請使用者到退貨管理 /admin/ext/shop/returns 處理,退貨沒有工具可以用。
5. note 寫原因。取消和退款都不能再改回來,所以送出核可之前先講清楚是哪一筆、多少錢。`,
    },
  },
  {
    id: "answer-customer",
    title: { en: "Answer a customer about an order", "zh-Hant": "回覆客人的訂單問題" },
    when: {
      en: "When someone forwards a customer's question about an order, payment or delivery.",
      "zh-Hant": "客人來問訂單、付款或出貨，要幫忙回覆的時候。",
    },
    instructions: {
      en: `1. Find the order. With a number, use shop.orders.get. Without one, use shop.orders.list and match the customer's name, then read that order. If two could match, ask.
2. What each status means to a customer: pending_payment = we have not received payment; awaiting_verify = we got the transfer report and are checking it; paid = payment received, preparing to ship; shipped = on its way; completed = delivered; cancelled; refunded.
3. The notes hold the history, including tracking numbers. They are written for staff, so take the facts and leave out the rest.
4. Write the reply for the user to send; you have no tool that sends email. Keep it short, answer the question first, and use the language the customer wrote in.
5. Do not promise a delivery or refund date unless it is in the order or the user gave it to you.
6. Include only this customer's own order details.`,
      "zh-Hant": `1. 找到訂單。有編號用 shop.orders.get;沒有就用 shop.orders.list 對客人姓名,再讀那一筆。有兩筆都像就問。
2. 各個狀態對客人的意思:pending_payment = 還沒收到款項;awaiting_verify = 收到匯款回報,正在核對;paid = 已收款,準備出貨;shipped = 已寄出;completed = 已送達;cancelled = 已取消;refunded = 已退款。
3. 備註裡有經過,包括追蹤號碼。備註是寫給店家看的,只取事實,其他不要轉給客人。
4. 把回覆寫好讓使用者自己寄,你沒有寄信的工具。寫短一點,先回答問題,用客人寫來的語言。
5. 訂單裡沒寫、使用者也沒說的日期(到貨、退款)不要保證。
6. 只放這位客人自己的訂單資料。`,
    },
  },
];
