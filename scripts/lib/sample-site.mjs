// 測試站上的插件:部落格(後台是 extensions/blog 的編輯版面)與聯絡表單。瀏覽器測試(e2e/)與 AI 評測
// (scripts/eval-agent/)共用。正式 build 只能從 registry 裝插件(要連外網),所以在 Worker 啟動前直接寫進本機 D1。

const text = (en, zh) => ({ en, "zh-Hant": zh });

const blog = {
  kind: "declarative",
  id: "blog",
  name: text("Blog", "部落格"),
  version: "1.0.0",
  coreApi: "^2.0.0",
  contentTypes: [
    {
      name: "post",
      label: text("Post", "文章"),
      slugField: "title",
      fields: [
        { key: "title", type: "text", required: true, label: text("Title", "標題") },
        { key: "slug", type: "slug", label: text("Slug", "網址代稱") },
        { key: "excerpt", type: "text", label: text("Excerpt", "摘要") },
        { key: "cover", type: "media", label: text("Cover", "封面") },
        { key: "author", type: "text", label: text("Author", "作者") },
        { key: "publishedAt", type: "date", label: text("Date", "日期") },
        { key: "body", type: "richtext", label: text("Body", "內文") },
      ],
    },
  ],
  adminPages: [
    { slug: "", title: text("Posts", "文章"), view: "collection", contentType: "post" },
  ],
  publicRoutes: [
    { pattern: "/blog", view: "list", contentType: "post" },
    { pattern: "/blog/:slug", view: "detail", contentType: "post" },
  ],
};

const contact = {
  kind: "declarative",
  id: "contact",
  name: text("Contact", "聯絡表單"),
  version: "1.0.0",
  coreApi: "^2.0.0",
  contentTypes: [
    {
      name: "submission",
      label: text("Message", "訊息"),
      public: true,
      fields: [
        { key: "name", type: "text", required: true, label: text("Name", "姓名") },
        { key: "message", type: "text", multiline: true, required: true, label: text("Message", "訊息") },
      ],
    },
  ],
  adminPages: [{ slug: "", title: text("Messages", "訊息"), view: "collection", contentType: "submission" }],
  publicRoutes: [{ pattern: "/contact", view: "form", contentType: "submission" }],
};

export const manifests = [blog, contact];

const quote = (value) => `'${value.replaceAll("'", "''")}'`;

export const siteSql = manifests.map(
  (manifest) =>
    "INSERT INTO declarative_extensions (id, manifest, version, enabled, installed_at, updated_at) " +
    `VALUES (${quote(manifest.id)}, ${quote(JSON.stringify(manifest))}, ${quote(manifest.version)}, 1, 1, 1)`,
);
