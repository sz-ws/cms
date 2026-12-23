import { registerAgentSkills, type AgentSkill } from "@/ext/agent-skills";

// blog 是宣告式插件(manifest 在 registry),這裡替它帶兩個給 AI 助理的技能。跟 layout.tsx 一樣從
// extensions/registry.ts 登記,blog 啟用時才算數。

export const blogSkills: AgentSkill[] = [
  {
    id: "write-post",
    title: { en: "Write a blog post", "zh-Hant": "寫一篇文章" },
    when: {
      en: "When someone wants a new blog post, from a topic, notes or a finished text.",
      "zh-Hant": "要寫一篇新文章的時候，不管手上是題目、筆記還是寫好的文字。",
    },
    instructions: {
      en: `1. Look at how this blog writes: content.blog_post.list { status: "published", perPage: 3 }, then content.blog_post.get on one or two of them. Match the language, tone, length and heading style.
2. Use only facts the user gave you or that are already on the site. Ask about anything else that matters (dates, prices, names). Never make up quotes or numbers.
3. Cover: if the user gave a picture, upload it with core.media.upload. Otherwise look for a fitting one with core.media.list. No match is fine; leave it out.
4. Create it with content.blog_post.create: title, excerpt (one or two sentences that say what the reader gets), body, and cover if you have one. Do not pass status, so it is saved as a draft.
5. Tell the user it is a draft and what you left open. Publish with content.blog_post.update { id, status: "published" } only when they ask.`,
      "zh-Hant": `1. 先看這個部落格怎麼寫:content.blog_post.list { status: "published", perPage: 3 },再用 content.blog_post.get 讀一兩篇。語言、語氣、長度、小標題的寫法都照著來。
2. 只用使用者給的、或網站上已經有的事實。其他重要的(日期、價格、名字)先問。引言和數字不能自己編。
3. 封面:使用者有給圖就用 core.media.upload 上傳,沒有就用 core.media.list 找一張合適的。找不到就不放。
4. 用 content.blog_post.create 建立:title、excerpt(一兩句,說讀者會看到什麼)、body,有封面再加 cover。不要帶 status,這樣會存成草稿。
5. 告訴使用者這是草稿、還有哪些地方要補。使用者說要發佈,才用 content.blog_post.update { id, status: "published" }。`,
    },
  },
  {
    id: "edit-post",
    title: { en: "Improve an existing post", "zh-Hant": "修改既有的文章" },
    when: {
      en: "When someone wants to fix, shorten or update a post, or fill in missing excerpts.",
      "zh-Hant": "要修正、縮短、更新一篇文章，或補上缺少的摘要的時候。",
    },
    instructions: {
      en: `1. Find it with core.content.search or content.blog_post.list, then read it with content.blog_post.get. If several match, ask which one.
2. To change part of the text, use content.blog_post.edit_text. It leaves every other paragraph and picture alone. Do not send the whole body back through content.blog_post.update for a small change.
3. For the title, excerpt or cover, use content.blog_post.update with only the fields that change.
4. Published posts change on the site as soon as the user approves, so say in one line what readers will see differently.
5. For many posts (for example missing excerpts), list them first, show the user what you would write for each, and change them one by one.`,
      "zh-Hant": `1. 用 core.content.search 或 content.blog_post.list 找到文章,再用 content.blog_post.get 讀。有好幾篇符合就問是哪一篇。
2. 改一部分內文用 content.blog_post.edit_text,其他段落和圖片都不會動。小改動不要用 content.blog_post.update 把整篇 body 送回去。
3. 改標題、摘要或封面用 content.blog_post.update,只帶有改的欄位。
4. 已發佈的文章,使用者核可後網站上馬上就會變,所以先用一句話說讀者會看到什麼不同。
5. 要改很多篇(例如補摘要)時,先列出來,讓使用者看每一篇打算怎麼寫,再一篇一篇改。`,
    },
  },
];

registerAgentSkills("blog", blogSkills);
