import { sqliteTable, text, integer, index, uniqueIndex, primaryKey } from "drizzle-orm/sqlite-core";
import { eq, isNotNull, sql } from "drizzle-orm";

// migrations/0021_staff_roles.sql:站台自己取名的角色(會計、訂單管理人……)。
// access = JSON 物件 { "<後台頁路徑>": "view" | "edit" },沒列的頁 = 無權限;規則與
// 解讀在 src/ext/admin-access.ts,讀寫在 src/lib/staff-roles.ts。
export const staffRoles = sqliteTable("staff_roles", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  access: text("access").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  name: text("name").notNull(),
  // spec-login-providers.md §3:新增 "guest"(訪客)角色 —— TS-level enum text 欄,
  // 無需 DDL。開放註冊的第三方登入自動建帳一律給 guest(權限最低,升權由 admin 手動)。
  role: text("role", { enum: ["admin", "editor", "guest"] }).notNull().default("editor"),
  createdAt: integer("created_at").notNull(),
  // migrations/0008_user_avatar.sql(手寫,見該檔頭註解):使用者頭像的 storage key
  // (lib/storage.ts scope "avatars")。NULL = 未設定頭像。序列化路徑經
  // /api/files/<key>(見 src/app/api/files/[[...key]]/route.ts)。
  avatarKey: text("avatar_key"),
  // migrations/0021_staff_roles.sql:自訂角色。有值時 role 一律是 "guest"(角色列消失
  // 時退回最低權限),實際權限由 staff_roles.access 決定(見 src/lib/auth.ts)。
  staffRoleId: text("staff_role_id").references(() => staffRoles.id, {
    onDelete: "set null",
  }),
  // migrations/0022_user_email_verified.sql:Email 被證明是本人的時間(ms)。NULL = 沒
  // 證明過。第三方登入只把身分自動綁到有這個值的一般會員(src/lib/login-accounts.ts)。
  emailVerifiedAt: integer("email_verified_at"),
}, (t) => [index("users_staff_role_idx").on(t.staffRoleId)]);

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at").notNull(),
}, (t) => [
  // migrations/0034:登入時清掉這個人過期的那些;沒有它要讀完所有人的。
  index("sessions_user").on(t.userId),
]);

export const loginAttempts = sqliteTable("login_attempts", {
  key: text("key").primaryKey(),
  count: integer("count").notNull(),
  windowStart: integer("window_start").notNull(),
});

// migrations/0023_password_reset_codes.sql:忘記密碼的 Email 驗證碼(1.56.0)。一個 Email
// 一列(帳號不存在也寫,回應才分不出來);code_hash 是 HMAC,用過或錯滿 5 次設 NULL。
// 讀寫在 src/lib/password-reset-codes.ts。
export const passwordResetCodes = sqliteTable(
  "password_reset_codes",
  {
    email: text("email").primaryKey(),
    nonce: text("nonce").notNull(),
    codeHash: text("code_hash"),
    attempts: integer("attempts").notNull().default(0),
    sentAt: integer("sent_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("password_reset_codes_sent_idx").on(t.sentAt)],
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (t) => [
  // migrations/0034:每個請求問一次 MAX(updated_at)(src/lib/stamps.ts)。
  index("settings_updated").on(t.updatedAt),
]);

// roadmap #1:Public Content API 的 inbound bearer token。raw token 只在建立當下
// 回傳一次,永不落庫;D1 只存 SHA-256(raw) 的 hex(token_hash,與 session 同手法)。
// prefix = raw token 前 11 字元("sk_" + 8),供 UI 辨識(如 "sk_ab12cd34")。
export const apiTokens = sqliteTable("api_tokens", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  prefix: text("prefix").notNull(),
  scope: text("scope").notNull().default("read"),
  // 每次成功驗證時更新(為省 D1 寫入,只在距上次 > 60s 才更新)。
  lastUsedAt: integer("last_used_at"),
  createdAt: integer("created_at").notNull(),
});

// L1 §1:WebAuthn / passkey 憑證。id = credential id(base64url,lib 給什麼存什麼)。
// public_key = base64url 編碼的 COSE public key bytes;counter 由 lib 回的 newCounter
// 直接寫回(不做 counter 回退硬拒,見 src/lib/passkey.ts 註解)。
export const passkeys = sqliteTable(
  "passkeys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    publicKey: text("public_key").notNull(),
    counter: integer("counter").notNull().default(0),
    // JSON array 字串,如 ["internal","hybrid"];nullable。
    transports: text("transports"),
    name: text("name").notNull(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
  },
  (t) => [index("passkeys_user").on(t.userId)],
);

// L1 §1:WebAuthn challenge 一次性存放。id = challenge(base64url)。
// 單次使用:verify 以「條件式 DELETE WHERE id=? AND expires_at>now」取走,
// meta.changes===0 → 401(過期/重放同路)。
export const webauthnChallenges = sqliteTable("webauthn_challenges", {
  id: text("id").primaryKey(),
  kind: text("kind", { enum: ["register", "auth"] }).notNull(),
  // register 時填 user_id;auth 為 usernameless 故 NULL。
  userId: text("user_id"),
  expiresAt: integer("expires_at").notNull(),
});

// spec-login-providers.md §2:第三方登入身分 ↔ user 列的綁定。手寫 migration
// (migrations/0009_login_identities.sql,照 0006–0008 precedent,不動 drizzle
// journal/meta)。唯一/一般索引(user_identities_provider_sub /
// user_identities_user)由該 migration 的原生 SQL 建立,並在下方同名同欄宣告
// (0014 立下的規則;test/migration-parity.test.ts 鎖住)。
// id = crypto.randomUUID();provider = declarative extension id(如 "google-login");
// provider_user_id = OIDC sub;display = provider 回的 email 或 name(僅 UI 顯示)。
export const userIdentities = sqliteTable(
  "user_identities",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    providerUserId: text("provider_user_id").notNull(),
    display: text("display"),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
  },
  (t) => [
    uniqueIndex("user_identities_provider_sub").on(t.provider, t.providerUserId),
    index("user_identities_user").on(t.userId),
  ],
);

// spec-login-providers.md §2:一次性 OAuth state 存放(照 webauthn_challenges
// precedent)。id = state(random 32 bytes hex);payload = JSON
// {provider, nonce, verifier, mode, userId?, next?};單次使用:callback 以
// 「條件式 DELETE WHERE id=? AND expires_at>now」取走,meta.changes===0 → 拒絕
// (過期/重放同路)。手寫 migration 建表(0009),此處僅 model 欄位。
export const oauthStates = sqliteTable("oauth_states", {
  id: text("id").primaryKey(),
  payload: text("payload").notNull(),
  expiresAt: integer("expires_at").notNull(),
});

export const extensions = sqliteTable("extensions", {
  id: text("id").primaryKey(),
  enabled: integer("enabled").notNull().default(0),
  version: text("version").notNull(),
  installedAt: integer("installed_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const extMigrations = sqliteTable("ext_migrations", {
  id: text("id").primaryKey(),
  extId: text("ext_id").notNull(),
  appliedAt: integer("applied_at").notNull(),
});

// core-v2 §2.4:default ContentProvider 的 JSON document 儲存(免 runtime DDL)。
// data 為 JSON 字串;filter/sort 用 json_extract(data,'$.field')。unknown key 保留不動。
//
// migrations/0011(手寫,見該檔頭):多語內容 = 一列一個 (entry, locale)。同批 migration
// 亦重建了 content_fts 虛擬表(加 locale UNINDEXED 欄)—— FTS5 在 drizzle 無法建模
//(見 migrations/0005 檔頭),此處記錄以免那個 raw-SQL 構造失聯。
/** data 裡放發佈日期的欄位,依優先順序。 */
export const PUBLISHED_DATE_KEYS = ["publishedAt", "publishDate", "date"] as const;

/**
 * 一筆內容的發佈日期:data 的日期欄 → publish_at → created_at;不是數字的值當沒填。索引 contents_feed 建在這個
 * 運算式上,查詢要一字不差才用得到,所以 seo-cache.ts 直接拿這一段;改它要配一個新的 migration。
 */
export const FEED_DATE_SQL = `coalesce(CASE WHEN json_valid(data) THEN coalesce(${PUBLISHED_DATE_KEYS.map(
  (key) => `CASE WHEN json_type(data, '$.${key}') IN ('integer', 'real') THEN json_extract(data, '$.${key}') END`,
).join(", ")}) END, publish_at, created_at)`;

export const contents = sqliteTable(
  "contents",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(), // "<extId>.<typeName>",如 "gallery.item"
    // migrations/0011:BCP-47 locale tag,canonical token 為 "en" / "zh-Hant"
    //(src/lib/i18n/index.ts 的 Locale;大小寫是 zh-Hant)。建立後不可變更 ——
    // 改 locale = 刪除後重建(見 content-provider.ts 的 update())。
    locale: text("locale").notNull().default("en"),
    // migrations/0011:sibling 譯本連結。group 第一列 = 自己的 id,譯本原樣複製此值。
    // 寫入路徑一律明確給值(create 以 `?? id` 保底),DEFAULT '' 僅為 SQLite 的
    // ADD COLUMN NOT NULL 需要常數預設值,app 端不可達。
    translationGroup: text("translation_group").notNull().default(""),
    slug: text("slug"),
    status: text("status").notNull().default("draft"),
    // jobs §publish-due:排程發佈時戳(epoch ms)。非 NULL 且 <= now 的 draft 會被
    // core job 轉為 published(轉換後清回 NULL)。ROW 欄位(與 status 同層),不入
    // JSON data。每個 locale 列各自獨立排程 —— 刻意如此(en 先發、zh-Hant 後發)。
    publishAt: integer("publish_at"),
    data: text("data").notNull(), // JSON
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    // slug 於同 (type, locale) 內唯一(僅 slug 非 NULL 時);partial unique index。
    // 同 slug 跨 locale 合法(/about 的 en 與 zh-Hant 共用),不同 locale 用不同 slug
    // 亦合法(/about vs /關於)—— 兩種雙語慣例皆可,schema 不偏袒。
    uniqueIndex("contents_type_locale_slug")
      .on(t.type, t.locale, t.slug)
      .where(isNotNull(t.slug)),
    // 完整性不變量:一個 translation group 在同一 locale 至多一列。
    uniqueIndex("contents_group_locale").on(t.translationGroup, t.locale),
    // locale-scoped collection/list 排序。
    index("contents_type_locale_updated").on(t.type, t.locale, t.updatedAt),
    // locale-agnostic 掃描(seo-cache / dashboard aggregate / widget trend)保留 ——
    // (type, locale, updated_at) 的前綴不涵蓋 (type, updated_at)。
    index("contents_type_updated").on(t.type, t.updatedAt),
    // migrations/0035:首頁的內容動態。刻意不帶 type:會搶走以 type 找的查詢(見該檔檔頭)。
    index("contents_created").on(t.createdAt),
    // migrations/0032:公開頁不帶語言查 slug(getBySlug)。不是 unique:同 slug 跨 locale 合法。
    index("contents_type_slug").on(t.type, t.slug).where(isNotNull(t.slug)),
    // migrations/0032:等待排程的草稿。cron 每分鐘問一次(src/lib/wake.ts、jobs.ts 的 publish-due)。
    index("contents_scheduled").on(t.publishAt).where(sql`status = 'draft' AND publish_at IS NOT NULL`),
    // migrations/0034:公開列表頁與 Content API 照建立時間排;收件匣的保留期限清理(schedule-jobs.ts)。
    index("contents_type_created").on(t.type, t.createdAt),
    // migrations/0034:RSS 最近發佈的那幾筆(seo-cache.ts)。
    index("contents_feed").on(t.type, sql.raw(FEED_DATE_SQL)).where(sql`status = 'published'`),
  ],
);

// migrations/0032:哪一筆內容在全文索引 content_fts 的哪一個 rowid。content_fts 的 content_id 沒有索引,
// 沒有這張表,每次存檔都要掃完整個索引才找得到舊的那一列。只有 src/lib/search.ts 讀寫它。
export const searchIndexRows = sqliteTable("search_index_rows", {
  contentId: text("content_id").primaryKey(),
  ftsRowid: integer("fts_rowid").notNull(),
});

// 內容版本歷史(migrations/0010_content_revisions.sql,手寫,照 0006–0009 precedent)。
// 每次有意義的寫入在此留一列**完整快照**(非 diff):slug/status/publishAt/data 合起來
// 就是那一刻可還原的全部 row 狀態(id/type/createdAt 不可變,故不入快照)。取捨理由、
// 保留策略與 actor 語意寫在該 migration 檔頭;runtime 契約見 src/lib/revisions.ts。
//
// 與 extJobs(0007)不同,這裡的索引**同時**宣告於此與 migration 原生 SQL(同名同欄),
// 不讓 schema.ts 再度變成資料庫的不完整描述。
export const contentRevisions = sqliteTable(
  "content_revisions",
  {
    id: text("id").primaryKey(), // nanoid()
    contentId: text("content_id")
      .notNull()
      .references(() => contents.id, { onDelete: "cascade" }),
    type: text("type").notNull(), // "<extId>.<typeName>"
    slug: text("slug"),
    status: text("status").notNull(), // 'draft' | 'published'
    publishAt: integer("publish_at"),
    data: text("data").notNull(), // JSON 快照
    // 寫入當下的 session user;匿名 public create / 無 request session → NULL。
    // 使用者被刪 → SET NULL(歷史留著,歸屬掉;UI 查無使用者就整欄不渲染)。
    actorId: text("actor_id").references(() => users.id, {
      onDelete: "set null",
    }),
    reason: text("reason", {
      enum: ["create", "update", "restore"],
    }).notNull(),
    createdAt: integer("created_at").notNull(),
    // migrations/0028:誰寫的(人 / 後台助理 / AI 連線)。NULL = 不知道(0028 之前的版本,
    // 或沒有登入者的寫入)。originId 是 mcp_grants.id(刻意無 FK),originApp 是當時 App 的名字。
    origin: text("origin", { enum: ["person", "assistant", "mcp"] }),
    originId: text("origin_id"),
    originApp: text("origin_app"),
  },
  (t) => [
    index("content_revisions_content").on(t.contentId, t.createdAt),
    // migrations/0028:舊網址查詢(lib/forwarding-address.ts)。
    index("content_revisions_type_slug").on(t.type, t.slug, t.createdAt),
  ],
);

// 垃圾桶(migrations/0031):刪除的內容整列搬到這裡,不留在 contents。讀 contents 的地方因此不必
// 知道有垃圾桶這件事,也就漏不出去。除了 src/lib/content-trash.ts,任何地方都不該讀這兩張表。
// 欄位與 contents / content_revisions 同名(搬的時候照名字對);那兩張加欄位時這裡也要加。
export const contentTrash = sqliteTable(
  "content_trash",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    locale: text("locale").notNull(),
    translationGroup: text("translation_group").notNull(),
    slug: text("slug"),
    /** 刪除前的狀態,只拿來顯示;還原一律是草稿。 */
    status: text("status").notNull(),
    data: text("data").notNull(), // JSON
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    // 原本掛在這一筆上的 content_translations / content_submissions 那一列(JSON)。
    translation: text("translation"),
    submission: text("submission"),
    deletedAt: integer("deleted_at").notNull(),
    deletedBy: text("deleted_by").references(() => users.id, { onDelete: "set null" }),
    deletedOrigin: text("deleted_origin", { enum: ["person", "assistant", "mcp"] }),
  },
  (t) => [
    index("content_trash_type_deleted").on(t.type, t.deletedAt),
    index("content_trash_deleted").on(t.deletedAt),
  ],
);

export const contentTrashRevisions = sqliteTable(
  "content_trash_revisions",
  {
    id: text("id").primaryKey(),
    contentId: text("content_id")
      .notNull()
      .references(() => contentTrash.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    slug: text("slug"),
    status: text("status").notNull(),
    publishAt: integer("publish_at"),
    data: text("data").notNull(),
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    reason: text("reason", { enum: ["create", "update", "restore"] }).notNull(),
    createdAt: integer("created_at").notNull(),
    origin: text("origin", { enum: ["person", "assistant", "mcp"] }),
    originId: text("origin_id"),
    originApp: text("origin_app"),
  },
  (t) => [index("content_trash_revisions_content").on(t.contentId)],
);

// core-v2 §3.2:declarative extension —— 儲存於 D1 的驗證後 manifest,request 時由 core 解讀。
export const declarativeExtensions = sqliteTable("declarative_extensions", {
  id: text("id").primaryKey(), // 與 code extension 相同 id 規則
  manifest: text("manifest").notNull(), // 完整驗證後 JSON
  version: text("version").notNull(),
  enabled: integer("enabled").notNull().default(1),
  source: text("source"), // 來源 registry URL
  // 1.8.0:co-located style.css(已經 validateStylesheet 驗證的原文)。NULL = 無 sheet
  // (或 update 時 manifest 移除了 stylesheet 欄 → 清回 NULL)。render 時 scoped 注入。
  stylesheet: text("stylesheet"),
  installedAt: integer("installed_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  // 1.48.0(migrations/0020):manifest.scripts 的核准紀錄 JSON {hash, by, at}。
  // NULL = 沒核准或已停用;hash 與目前 manifest.scripts 對不上也不執行(ext/dx/scripts.ts)。
  scriptsApproval: text("scripts_approval"),
});

// migrations/0030:譯本跟著哪一份原文、翻的時候原文每一段的雜湊。用來回答「原文改了之後,譯本哪幾段
// 過期了」。讀寫都在 src/ext/dx/translation.ts;手動建立的譯本沒有列。
export const contentTranslations = sqliteTable("content_translations", {
  contentId: text("content_id")
    .primaryKey()
    .references(() => contents.id, { onDelete: "cascade" }),
  sourceId: text("source_id").notNull(),
  sourceUpdatedAt: integer("source_updated_at").notNull(),
  sourceHashes: text("source_hashes").notNull(), // JSON
  /** 1 = 還有沒翻的欄位或段落。 */
  pending: integer("pending").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

// migrations/0027:宣告式插件被更新換掉之前的那一份(一個插件一列),後台「回到上一版」用。
// 寫入與讀取都在 api/registry/install/route.ts;移除插件時一起刪。
export const declarativePrevious = sqliteTable("declarative_previous", {
  id: text("id").primaryKey(),
  manifest: text("manifest").notNull(),
  version: text("version").notNull(),
  source: text("source"),
  stylesheet: text("stylesheet"),
  scriptsApproval: text("scripts_approval"),
  replacedAt: integer("replaced_at").notNull(),
});

// spec-extension-jobs.md:extension 貢獻的週期性 / 一次性任務(engine 見
// src/lib/jobs.ts 的 `ext-jobs` core job)。手寫 migration(migrations/0007_ext_jobs.sql,
// 照 0006 precedent,不動 drizzle journal/meta)。
//
// 兩個索引原本只活在 0007 的原生 SQL 裡(0010 檔頭點名這是「schema.ts 變成資料庫
// 不完整描述」的漂移,並宣示不再重蹈)——此處補齊宣告(同名同欄),讓 schema.ts
// 回到完整描述;test/migration-parity.test.ts 從此鎖住這個不變量。db:generate 已
// 停用,宣告是描述不是產生器輸入,故補宣告不產生任何 DDL 副作用。
export const extJobs = sqliteTable(
  "ext_jobs",
  {
    id: text("id").primaryKey(), // crypto.randomUUID()
    extId: text("ext_id").notNull(),
    jobId: text("job_id").notNull(),
    kind: text("kind", { enum: ["once", "recurring"] }).notNull(),
    runAt: integer("run_at").notNull(), // 下次到期 epoch ms
    payload: text("payload"), // JSON;僅 once 使用
    attempts: integer("attempts").notNull().default(0), // 僅 once 使用
    status: text("status", { enum: ["pending", "dead"] })
      .notNull()
      .default("pending"), // dead 僅 once 會到達
    lastRun: integer("last_run"), // 上次實際執行 epoch ms(觀測)
    lastError: text("last_error"), // 上次失敗訊息(觀測;成功清 NULL)
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    // 到期掃描(ext-jobs core job 的唯一熱路徑查詢)。
    index("ext_jobs_due").on(t.status, t.runAt),
    // 完整性不變量:每個 (ext, job) 至多一列 recurring;partial unique(0007 的
    // 述詞是 kind = 'recurring')。
    uniqueIndex("ext_jobs_recurring").on(t.extId, t.jobId).where(eq(t.kind, "recurring")),
  ],
);

// 公開表單收件語意(migrations/0014_content_submissions.sql,手寫,照 0006–0010 precedent)。
// 「別人寄給你的訊息」與「等著發佈的內容」是兩件事;後者住 contents.status,前者住這張
// 側表。**contents 一欄未動、一個索引未改** —— 理由(併行工作 + status 的三個既有語意
// 必須原封不動)寫在該 migration 檔頭,runtime 契約見 src/lib/submissions.ts。
//
// 沒有列 = 未讀:舊站台既有的 contact 提交不需要任何 backfill 就能被收件匣正確讀出。
// ON DELETE CASCADE 讓既有的 schedule[] deleteOlderThan 保留策略原樣繼續生效
// (內容被清掉時收件紀錄跟著走,不留孤兒、不必另寫第二支清理任務)。
//
// 索引與 migration 原生 SQL **同名同欄**(不重蹈 0007 只寫在 SQL 的漂移)。
export const contentSubmissions = sqliteTable(
  "content_submissions",
  {
    // 一列內容最多一筆收件紀錄,故直接以 content_id 當主鍵。
    contentId: text("content_id")
      .primaryKey()
      .references(() => contents.id, { onDelete: "cascade" }),
    // 自 contents.type 反正規化("<extId>.<typeName>");寫入後不再變更。
    type: text("type").notNull(),
    state: text("state", { enum: ["unread", "read", "archived"] })
      .notNull()
      .default("unread"),
    // 回覆時戳。刻意**不是**第四個狀態:回覆與歸檔正交,壓成單一狀態機會把
    // 「到底有沒有人回這個人」這筆紀錄弄丟。NULL = 尚未記錄回覆。
    repliedAt: integer("replied_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("content_submissions_type_state").on(t.type, t.state)],
);

// D1 用量歷史(migrations/0015_storage_history.sql,手寫,照 0006–0014 precedent)。
// **每次探測一列**:`storage-probe` core job(src/lib/jobs.ts)把 D1 查詢 meta 回報
// 的 `size_after`(真實資料庫大小,byte)存成快照歷史。除該 job 之外沒有其他應用層
// 寫入路徑。
//
// 為什麼需要:D1 每個 database 有硬上限(Free 500 MB / Paid 10 GB,不可調升),
// 且沒有 VACUUM —— 刪除不會把空間還回來,撞牆後只能 export → 重建 → import,
// 所以預警的價值全部在「早」,而成長速率比當下數值更有用。
// 為什麼是 size_after 快照而不是 trigger 計數器(0015 的第一版設計,2026-08-02
// 整個換掉):trigger 只能算邏輯位元組(系統性低估、FTS5 影子表掛不上),還要付
// 永久 2 倍寫入放大。完整取捨寫在 migration 檔頭。
export const storageHistory = sqliteTable(
  "storage_history",
  {
    // 探測時間 epoch ms,同時是主鍵(一毫秒一列足矣)。
    at: integer("at").primaryKey(),
    // D1 每次查詢 meta 都回的 `size_after` —— **真實**資料庫大小(byte)。
    // 不是估算:這是 Cloudflare 自己用的數字,免費、零設定。
    sizeAfter: integer("size_after").notNull(),
    // 探測查詢自身的 rows_read(觀測用,證明這支 job 幾乎不花錢)。
    rowsRead: integer("rows_read"),
    // 保留欄:未來標記「歸檔後」「清理後」等事件,讓歷史看得出因果。
    note: text("note"),
  },
  // 「最近 N 列算成長速率」的掃描路徑。migration 的 SQL 建的是 `(at DESC)`;同
  // agent_audit_at_desc 的處境:本版 drizzle 的 index builder 不接受排序方向,
  // 名稱與欄位一致即足夠(schema.ts 是描述,不是產生器的輸入)。
  (t) => [index("storage_history_at_desc").on(t.at)],
);

// Admin AI agent 稽核軌跡(migrations/0016_agent_audit.sql,手寫,照 0006–0015
// precedent)。docs/spec-admin-agent.md §1.3:每一次 agent tool 執行(read 與 write
// 都記)一列。寫下之後不改;result 只記讀了哪一筆、不記內容(migrations/0037),90 天後刪掉
// (執行期契約見 src/ext/agent-audit.ts)。
//
// user_id 刻意無 FK:刪一個管理員不該連帶抹掉他做過什麼;user_email 反正規化存下
// 來,是為了讓那一列在使用者不存在之後仍讀得懂。完整取捨寫在 migration 檔頭。
export const agentAudit = sqliteTable(
  "agent_audit",
  {
    id: text("id").primaryKey(),
    at: integer("at").notNull(),
    // 無 .references():見上。
    userId: text("user_id").notNull(),
    userEmail: text("user_email").notNull(),
    tool: text("tool").notNull(),
    kind: text("kind", { enum: ["read", "write"] }).notNull(),
    // "chat" = loop 內自動執行;"execute" = admin 按下確認卡後執行。
    // kind='write' AND source='chat' 的列只有一種來源:人選了「草稿自己動手」,而且 server
    // 當下判定那一次的風險是 draft(src/ext/agent-loop.ts 的 runWrite)。
    // "mcp"(migrations/0025):外部 AI App 經 /api/mcp 執行,確認發生在那個 App 裡。
    source: text("source", { enum: ["chat", "execute", "mcp"] }).notNull(),
    args: text("args").notNull(),
    // 0/1(SQLite 無 boolean)。失敗含「args 未過 schema」。
    ok: integer("ok").notNull(),
    result: text("result"),
    error: text("error"),
    // migrations/0025:source = "mcp" 時那個 App 的名字(反正規化,連線撤銷後仍讀得懂);
    // 其餘來源為 NULL。
    app: text("app"),
    // migrations/0028:這次執行寫出的版本,與它之前的那一版(復原 = 還原成那一版)。
    // 沒寫內容、或一次寫了不只一筆 = NULL。無 FK:稽核列比版本活得久。
    revisionId: text("revision_id"),
    previousRevisionId: text("previous_revision_id"),
    // migrations/0033:這次做的是什麼,給人看的一句(「更新食譜 · 家常菜」)。記當下的說法:
    // 之後改名或刪掉,紀錄還是當時那件事。之前的列是 NULL。
    summary: text("summary"),
  },
  // 掃描路徑是「最近 N 列」,加上「最近 N 列失敗的」(migrations/0035,partial)。migration 的 SQL 建的是 `(at DESC)`;drizzle 的
  // index builder 型別在本版不接受欄位的排序方向,故此處只宣告欄位 —— 名稱與欄位
  // 一致即足夠(db:generate 已停用,schema.ts 是描述不是產生器的輸入)。
  (t) => [
    index("agent_audit_at_desc").on(t.at),
    index("agent_audit_failed").on(t.at, t.id).where(sql`ok = 0`),
  ],
);

// AI token 用量(migrations/0017_ai_usage.sql,手寫,照 0006–0016 precedent)。
// **一列 = 一次上游 LLM 呼叫**(不是一則訊息 —— agent loop 一則訊息最多打 8 次,
// 那 8 次的成本是分開發生的)。**append-only**:應用層只有 INSERT,沒有
// UPDATE/DELETE 路徑(執行期契約見 src/ext/ai-usage.ts)。
//
// 兩條刻意的形狀,完整理由寫在 migration 檔頭:
//   * token 兩欄 nullable —— NULL = 上游沒回報,0 = 上游說是零,兩者不可混為一談;
//   * user_id 無 FK + user_email 反正規化 —— 照 agent_audit 的先例,刪一個管理員
//     不該抹掉他的用量紀錄。
// 本表**永遠不存 prompt 或回覆內容**,只存數字。
export const aiUsage = sqliteTable(
  "ai_usage",
  {
    id: text("id").primaryKey(),
    at: integer("at").notNull(),
    // 呼叫來源。目前唯一的寫入者是 agent loop("agent.chat");刻意不做成 enum ——
    // 之後每多一個呼叫 AI 的地方就多一個值,那是資料不是 schema 變更。
    feature: text("feature").notNull(),
    // core.ai.mode 的值(見 src/ext/providers/ai-shared.ts 的 AiMode)。讀不到設定
    // 時為 NULL,故不宣告 enum —— 型別上的 enum 擋不住已經在表裡的舊值。
    mode: text("mode"),
    model: text("model"),
    // NULL = 上游沒回報(**不是 0**)。
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    // migrations/0029:inputTokens 是整份 prompt;這兩欄是其中從快取讀 / 寫進快取的部分。
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    // 無 .references():見上。
    userId: text("user_id").notNull(),
    userEmail: text("user_email").notNull(),
    // 0/1(SQLite 無 boolean)。失敗的呼叫一樣記 —— 它一樣花了錢。
    ok: integer("ok").notNull(),
    error: text("error"),
  },
  // 唯一被設計出來要便宜的查詢是「某使用者某期間的總和」:等值欄(user_id)在前、
  // 範圍欄(at)在後,SQLite 才吃得到整個索引。順序的完整理由見 migration 檔頭。
  (t) => [index("ai_usage_user_at").on(t.userId, t.at)],
);

// 後台助理的一次執行與它準備的變更(migrations/0029_agent_runs.sql,手寫)。
// 暫存資料:7 天後清掉,長期紀錄在 agent_audit。執行期契約與狀態說明見
// src/ext/agent-runs.ts 與 migration 檔頭。
export const agentRuns = sqliteTable(
  "agent_runs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    createdAt: integer("created_at").notNull(),
    steps: integer("steps").notNull().default(0),
    tokens: integer("tokens").notNull().default(0),
    // 0/1。管理員按了停止;loop 在下一個檢查點收尾。
    stopRequested: integer("stop_requested").notNull().default(0),
    // JSON:任務清單、重複呼叫的計數、已載入的 tool。
    state: text("state").notNull(),
  },
  (t) => [index("agent_runs_created").on(t.createdAt)],
);

export const agentChanges = sqliteTable(
  "agent_changes",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull(),
    // staged 時為 NULL;放上確認卡時才有。
    setId: text("set_id"),
    userId: text("user_id").notNull(),
    // 同一次執行裡的編號(畫面與模型看到的 c1、c2…)。
    seq: integer("seq").notNull(),
    createdAt: integer("created_at").notNull(),
    tool: text("tool").notNull(),
    // 完整的參數,不截斷:執行的就是這一份。
    args: text("args").notNull(),
    risk: text("risk", { enum: ["draft", "live", "sensitive"] }).notNull(),
    // 卡片發出時看到的版本(agent-runs.ts 的 ChangeBasis);staged 時為 NULL。
    basis: text("basis"),
    state: text("state", {
      enum: ["staged", "pending", "approved", "rejected", "running", "done", "failed", "stale"],
    }).notNull(),
    decidedAt: integer("decided_at"),
    reason: text("reason"),
    result: text("result"),
    error: text("error"),
  },
  (t) => [
    index("agent_changes_set").on(t.setId, t.seq),
    index("agent_changes_run").on(t.runId, t.state),
    index("agent_changes_created").on(t.createdAt),
  ],
);

// 排程心跳(migrations/0018_heartbeats.sql,手寫,照 0006–0017 precedent)。
// 一個 key 一列:cron tick、lazy sweep、各 core job 最後一次發生的 epoch ms。
// key 沿用搬家前的 settings key 字串(ext.cron.lastTick / core.jobs.lastSweep /
// core.jobs.lastRun.<id>)。執行期契約見 src/lib/heartbeats.ts。
//
// 刻意不放在 settings:心跳每分鐘寫一次,放在 settings 會每分鐘推動 settings 的
// 版本戳,讓整包設定快取每分鐘失效一次(完整理由見 migration 檔頭)。本表不參與
// 任何版本戳(src/lib/request-stamps.ts)。
export const heartbeats = sqliteTable("heartbeats", {
  key: text("key").primaryKey(),
  at: integer("at").notNull(),
});

// migrations/0019_record_status_notes.sql:每一筆紀錄的狀態描述(後台才看得到)。
// 鍵 = 狀態組 `<extId>:<setId>`(src/ext/record-status.ts)+ 紀錄 id + 狀態。描述不參與任何
// 轉移,只給人看;不存歷史,updated_by / updated_at 記最後一次誰改的。執行期契約見
// src/lib/record-status-notes.ts。
export const recordStatusNotes = sqliteTable(
  "record_status_notes",
  {
    statusSet: text("status_set").notNull(),
    recordId: text("record_id").notNull(),
    status: text("status").notNull(),
    note: text("note").notNull(),
    // 無 .references():刪掉一個管理員不該抹掉他留過的描述(同 ai_usage 的先例)。
    updatedBy: text("updated_by"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.statusSet, t.recordId, t.status] })],
);

// migrations/0024_registry_notices.sql:上新通知(registry 協定的 notices,1.56.0)。
// 執行期契約見 src/lib/registry-notice-store.ts;解析與挑選規則見 src/lib/registry-notices.ts。
//
// 每個來源一列通知快取。刻意不放在 settings(同 heartbeats 的理由:更新會推動設定版本戳)。
// fetched_at 在開始抓的那一刻就寫上,12 小時內同一個來源最多抓一次。
export const registryNotices = sqliteTable("registry_notices", {
  source: text("source").primaryKey(),
  // 解析、消毒過的 RegistryNotice[](JSON)。
  notices: text("notices").notNull(),
  fetchedAt: integer("fetched_at").notNull(),
});

// 每位管理員看過哪些通知(「只跳一次」= 每位管理員一次)。seen_at 同時是「24 小時內最多
// 一則」的依據。
export const registryNoticeSeen = sqliteTable(
  "registry_notice_seen",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    noticeId: text("notice_id").notNull(),
    seenAt: integer("seen_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.source, t.noticeId] })],
);

// migrations/0026_user_fields.sql:會員自訂資料(插件記在這個人身上的東西,`<插件 id>.<欄位>` → JSON)。
// 執行期契約:src/lib/user-fields.ts。
export const userFields = sqliteTable(
  "user_fields",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    value: text("value").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] })],
);

// migrations/0025_mcp_connections.sql:AI 連線(外部 AI App 經 MCP 操作後台)的授權資料。
// 碼、權杖、client secret 一律只存 SHA-256 hex;四張表各自的壽命與取捨寫在 migration 檔頭,
// 執行期契約見 src/lib/mcp/。
//
// App 的動態登記。redirect_uris = JSON 字串陣列(登記時已驗過);secret_hash NULL = 公開
// client(只靠 PKCE)。
export const mcpClients = sqliteTable(
  "mcp_clients",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    redirectUris: text("redirect_uris").notNull(),
    secretHash: text("secret_hash"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("mcp_clients_created_idx").on(t.createdAt)],
);

// 一條連線 = 一個 App × 一位管理員。scope 是 "read" | "write"(write 含 read),住在這裡
// 而不是權杖上:重新連線改了權限,手上的權杖立刻跟著變。
export const mcpGrants = sqliteTable(
  "mcp_grants",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => mcpClients.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    scope: text("scope", { enum: ["read", "write"] }).notNull(),
    // RFC 8707:這條連線的權杖只對這個 MCP 網址有效。
    resource: text("resource").notNull(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
  },
  (t) => [
    uniqueIndex("mcp_grants_client_user_idx").on(t.clientId, t.userId),
    index("mcp_grants_user_idx").on(t.userId),
  ],
);

// 授權碼:一次性(取用 = DELETE … RETURNING),幾分鐘內有效。
export const mcpCodes = sqliteTable(
  "mcp_codes",
  {
    codeHash: text("code_hash").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => mcpGrants.id, { onDelete: "cascade" }),
    redirectUri: text("redirect_uri").notNull(),
    // PKCE S256 的 code_challenge(base64url),換權杖時比對 verifier。
    codeChallenge: text("code_challenge").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("mcp_codes_grant_idx").on(t.grantId)],
);

// access(一小時)與 refresh(30 天,用一次換一把)權杖。
export const mcpTokens = sqliteTable(
  "mcp_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => mcpGrants.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["access", "refresh"] }).notNull(),
    expiresAt: integer("expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("mcp_tokens_grant_idx").on(t.grantId)],
);
