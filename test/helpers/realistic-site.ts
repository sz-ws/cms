import { catalogManifest } from "../../src/ext/commerce-kit/catalog";

// 一個有份量的站:10 個插件、4 種內容共 5,000 篇(兩種語言、有關聯)、收件匣、1,000 筆媒體鍵、
// 3,000 張訂單、稽核與用量各 20,000 列。資料全用 SQL 產生(WITH RECURSIVE),幾秒內鋪完。

const MEDIA = (n: string) => `'core/m' || ((${n}) % 1000) || '.jpg'`;
const T0 = 1_760_000_000_000;

const text = (en: string, zh: string) => ({ en, "zh-Hant": zh });

/** 三個有公開頁的宣告式插件(文章、作品、說明);第四種內容是商品目錄(內建)。 */
export function siteManifest(id: string, type: string): Record<string, unknown> {
  return {
    kind: "declarative",
    id,
    name: id,
    version: "1.0.0",
    coreApi: "^2.0.0",
    og: { image: { template: "blog" } },
    contentTypes: [
      {
        name: type,
        label: text(type, type),
        slugField: "title",
        fields: [
          { key: "title", type: "text", required: true },
          { key: "slug", type: "slug" },
          { key: "excerpt", type: "text" },
          { key: "cover", type: "media" },
          { key: "author", type: "text" },
          { key: "publishedAt", type: "date" },
          { key: "main", type: "relation", to: `${id}.${type}` },
          { key: "related", type: "relations", to: `${id}.${type}` },
          { key: "body", type: "richtext" },
        ],
      },
    ],
    publicRoutes: [
      { pattern: `/${id}`, view: "list", contentType: type },
      { pattern: `/${id}/:slug`, view: "detail", contentType: type },
    ],
  };
}

const contact = {
  kind: "declarative",
  id: "contact",
  name: "Contact",
  version: "1.0.0",
  coreApi: "^2.0.0",
  contentTypes: [
    {
      name: "submission",
      label: text("Message", "訊息"),
      public: true,
      fields: [
        { key: "name", type: "text", required: true },
        { key: "message", type: "text", required: true },
      ],
    },
  ],
  publicRoutes: [{ pattern: "/contact", view: "form", contentType: "submission" }],
  schedule: [{ id: "purge-old", every: 1440, action: { op: "deleteOlderThan", contentType: "submission", days: 180 } }],
};

const small = (id: string) => ({ kind: "declarative", id, name: id, version: "1.0.0", coreApi: "^2.0.0" });

const TYPES = [
  { type: "blog.post", n: 2000 },
  { type: "portfolio.item", n: 1000 },
  { type: "docs.page", n: 1000 },
  { type: "catalog.product", n: 1000 },
] as const;

const DOC = `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Body of entry ' || i || ' ${"lorem ipsum dolor sit amet ".repeat(20)}"}]}]}`;

const seq = (n: number) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n})`;

/** 內容、插件列與設定。插件自己的表(訂單)等 loader 套完 migration 再鋪:seedOrders。 */
export async function seedSite(db: D1Database): Promise<void> {
  const dx = [siteManifest("blog", "post"), siteManifest("portfolio", "item"), siteManifest("docs", "page"), contact, small("announce")];
  const catalog = catalogManifest();
  await db.batch([
    ...["cron", "sentry", "shop", "banktransfer"].map((id) =>
      db.prepare("INSERT INTO extensions (id, enabled, version, installed_at, updated_at) VALUES (?, 1, '0.0.0', 1, 1)").bind(id),
    ),
    ...dx.map((m) =>
      db
        .prepare("INSERT INTO declarative_extensions (id, manifest, version, enabled, installed_at, updated_at) VALUES (?, ?, '1.0.0', 1, 1, 1)")
        .bind(String(m.id), JSON.stringify(m)),
    ),
    db
      .prepare("INSERT INTO declarative_extensions (id, manifest, version, enabled, source, installed_at, updated_at) VALUES ('catalog', ?, ?, 1, 'builtin', 1, 1)")
      .bind(JSON.stringify(catalog), String(catalog.version)),
    db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('core.siteTitle', '"Example"', 1), ('core.siteUrl', '"https://cms.test"', 2), ('ext.banktransfer.bankName', '"Bank"', 3), ('ext.banktransfer.bankCode', '"007"', 3), ('ext.banktransfer.accountNumber', '"123456789012"', 3), ('ext.banktransfer.accountName', '"Shop"', 3), ('ext.shop.transferProvider', '"banktransfer"', 4)`),
    db.prepare(`${seq(120)} INSERT INTO settings (key, value, updated_at) SELECT 'ext.x' || (i % 10) || '.k' || i, '"v"', i FROM n`),
    db.prepare("INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('admin', 'admin@cms.test', 'x', 'Admin', 'admin', 1)"),
    db.prepare(`${seq(2000)} INSERT INTO users (id, email, password_hash, name, role, created_at) SELECT 'u' || i, 'u' || i || '@cms.test', 'x', 'U', 'guest', i FROM n`),
    db.prepare(`${seq(3000)} INSERT INTO sessions (id, user_id, expires_at, created_at) SELECT 's' || i, 'u' || (i % 2000 + 1), ${Date.now() + 86_400_000}, i FROM n`),
  ]);
  for (const { type, n } of TYPES) {
    const p = type.split(".")[0];
    const rel = (k: string) => `'${p}-' || ((${k}) % ${n} + 1)`;
    const main = type === "catalog.product" ? `'cat-' || (i % 12)` : rel("i");
    const title = type === "catalog.product" ? "name" : "title";
    await db
      .prepare(
        `${seq(n)} INSERT INTO contents (id, type, locale, translation_group, slug, status, data, created_at, updated_at)
         SELECT '${p}-' || i, '${type}', CASE WHEN i % 5 = 0 THEN 'en' ELSE 'zh-Hant' END, '${p}-' || i, 'entry-' || i,
           CASE WHEN i % 10 = 0 THEN 'draft' ELSE 'published' END,
           '{"${title}":"Entry ' || i || '","price":100,"excerpt":"About ' || i || '","${type === "catalog.product" ? "image" : "cover"}":"' || ${MEDIA("i")} || '","author":"admin","${type === "catalog.product" ? "category" : "main"}":"' || ${main} || '","related":["' || ${rel("i+1")} || '","' || ${rel("i+2")} || '","' || ${rel("i+3")} || '"],"body":${DOC}}',
           ${T0} + i * 60000, ${T0} + i * 60000 + 5 FROM n`,
      )
      .run();
  }
  await db.batch([
    db.prepare(`${seq(12)} INSERT INTO contents (id, type, locale, translation_group, slug, status, data, created_at, updated_at) SELECT 'cat-' || (i - 1), 'catalog.category', 'zh-Hant', 'cat-' || (i - 1), 'c' || i, 'published', '{"name":"C' || i || '"}', i, i FROM n`),
    db.prepare(`${seq(500)} INSERT INTO contents (id, type, locale, translation_group, slug, status, data, created_at, updated_at) SELECT 'msg-' || i, 'contact.submission', 'zh-Hant', 'msg-' || i, NULL, 'draft', '{"name":"N","message":"M"}', ${Date.now()} - i * 1000, ${Date.now()} FROM n`),
    db.prepare("INSERT INTO content_fts (content_id, type_key, locale, title, body) SELECT id, type, locale, coalesce(json_extract(data, '$.title'), json_extract(data, '$.name')), coalesce(json_extract(data, '$.excerpt'), '') || ' ' || coalesce(json_extract(data, '$.body.content[0].content[0].text'), '') FROM contents"),
    db.prepare("INSERT INTO search_index_rows (content_id, fts_rowid) SELECT content_id, rowid FROM content_fts"),
    db.prepare(`${seq(3000)} INSERT INTO content_revisions (id, content_id, type, status, data, reason, created_at) SELECT 'r' || i, 'blog-' || (i % 2000 + 1), 'blog.post', 'published', '{}', 'update', i FROM n`),
    db.prepare(`${seq(20000)} INSERT INTO agent_audit (id, at, user_id, user_email, tool, kind, source, args, ok) SELECT 'a' || i, ${T0} + i, 'admin', 'a@b.c', 't', 'read', 'chat', '{}', 1 FROM n`),
    db.prepare(`${seq(20000)} INSERT INTO ai_usage (id, at, feature, user_id, user_email, ok) SELECT 'g' || i, ${T0} + i, 'agent.chat', 'admin', 'a@b.c', 1 FROM n`),
  ]);
}

export async function seedOrders(db: D1Database, n = 3000): Promise<void> {
  await db
    .prepare(
      `${seq(n)} INSERT INTO ext_shop_orders (order_no, status, lines, subtotal, total, payment_provider, customer_name, customer_email, customer_phone, created_at, updated_at)
       SELECT 'SO' || i, CASE WHEN i % 50 = 0 THEN 'pending_payment' WHEN i % 7 = 0 THEN 'cancelled' ELSE 'completed' END,
         '[{"productId":"catalog-' || (i % 1000 + 1) || '","name":"P","unitPrice":100,"qty":1}]', 100, 100, 'banktransfer', 'N', 'c' || i || '@x.y', '09', ${T0} + i * 1000, ${T0} + i * 1000 FROM n`,
    )
    .run();
}
