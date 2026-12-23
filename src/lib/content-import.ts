import { z } from "zod";
import { getDB } from "./cf";
import { trashedAmong } from "./content-trash";
import type { RestoreOutcome, RestoreResult, RestoreSkip } from "./content-format";
import { revisionKeep, snapshotStatement } from "./revisions";
import { refillIndexLater } from "./search";
import { getDefaultContentLocale } from "./settings";
import { checkedContentData, contentWritten, ContentValidationError } from "@/ext/dx/content-provider";
import { totalsChanged } from "@/ext/dx/content-totals";
import { toTypeDef } from "@/ext/dx/runtime";
import { listDeclarativeTypes, type DeclarativeTypeInfo } from "@/ext/dx/type-directory";

// 從匯出檔(content-export.ts)把內容寫回來,一次一批。瀏覽器讀檔、切批(content-import-file.ts),這裡
// 只看到幾筆 entry,所以檔案多大都不影響 Worker。
//
// 跟 provider.create 不同的地方只有「id、slug、時間照檔案」;欄位驗證是同一支。檔案可能被人改過,所以
// 每一筆都重新驗。預設什麼都不蓋掉:網站上已經有而且不一樣的,要 overwrite 才換,換掉之前的樣子進版本紀錄。
// 同一份檔案再跑一次,每一筆都是 same。
//
// 不觸發 content:* hook:幾千筆還原會變成幾千封 webhook。頁面快取、總數、搜尋索引在這裡補。

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LOCALE_RE = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;
// slug 不重算(規則改過,重算會換掉舊網址),只擋不可能是一段網址的。
const SLUG_RE = /^[^\s/\\?#%\p{Cc}]{1,200}$/u;

const time = z.number().int().min(0).max(8.64e15);

const entrySchema = z.object({
  kind: z.literal("entry"),
  type: z.string().min(1).max(100),
  id: z.string().regex(ID_RE),
  slug: z.string().refine((slug) => slug === "" || SLUG_RE.test(slug)).nullable(),
  status: z.enum(["draft", "published"]),
  publishAt: time.nullable(),
  data: z.record(z.string(), z.unknown()),
  dataRaw: z.undefined().optional(),
  createdAt: time,
  updatedAt: time,
  extra: z.record(z.string(), z.unknown()).optional(),
});

/** 匯出把這兩欄放在 extra(見 EntryRecord.extra)。 */
const extraSchema = z.strictObject({
  locale: z.string().max(35).regex(LOCALE_RE).optional(),
  translation_group: z.string().max(64).regex(ID_RE).or(z.literal("")).optional(),
});

/** contents 的一列。 */
interface Row {
  id: string;
  type: string;
  locale: string;
  translation_group: string;
  slug: string | null;
  status: string;
  publish_at: number | null;
  data: string;
  created_at: number;
  updated_at: number;
}

const COLUMNS = ["id", "type", "locale", "translation_group", "slug", "status", "publish_at", "data", "created_at", "updated_at"] as const;
/** D1 一句最多 100 個參數。 */
const ROWS_PER_INSERT = Math.floor(100 / COLUMNS.length);

interface Planned {
  index: number;
  row: Row;
  existing: Row | undefined;
}

/** key 的順序不算不同。 */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

function canonicalStored(data: string): string | null {
  try {
    return canonical(JSON.parse(data));
  } catch {
    return null;
  }
}

/** updated_at 不比:還原會更新它,而且只有它不同就等於沒改過。 */
function sameEntry(existing: Row, row: Row, data: readonly Record<string, unknown>[]): boolean {
  const columns = ["type", "locale", "translation_group", "slug", "status", "publish_at", "created_at"] as const;
  if (columns.some((c) => existing[c] !== row[c])) return false;
  const stored = canonicalStored(existing.data);
  return data.some((d) => canonical(d) === stored);
}

function firstProblem(error: z.ZodError): string {
  const issue = error.issues[0];
  return `${issue?.path.join(".") || "entry"}: ${issue?.message ?? "invalid"}`;
}

const listed = "(SELECT value FROM json_each(?1))";

async function rowsById(ids: readonly string[]): Promise<Map<string, Row>> {
  const { results } = await getDB()
    .prepare(`SELECT ${COLUMNS.join(", ")} FROM contents WHERE id IN ${listed}`)
    .bind(JSON.stringify(ids))
    .all<Row>();
  return new Map(results.map((row) => [row.id, row]));
}

const addressKey = (row: Pick<Row, "type" | "locale" | "slug">) => JSON.stringify([row.type, row.locale, row.slug]);
const groupKey = (row: Pick<Row, "translation_group" | "locale">) => JSON.stringify([row.translation_group, row.locale]);

/** 這些列要用的網址與翻譯位置,現在是誰的(contents 的兩個唯一索引)。 */
async function holders(rows: readonly Row[]): Promise<{ address: Map<string, string>; group: Map<string, string> }> {
  const places = JSON.stringify(rows.map((r) => ({ t: r.type, l: r.locale, s: r.slug, g: r.translation_group })));
  const field = (name: string) => `json_extract(j.value, '$.${name}')`;
  const select = "SELECT c.id, c.type, c.locale, c.slug, c.translation_group FROM json_each(?1) AS j CROSS JOIN contents AS c ON";
  const d1 = getDB();
  const [address, group] = await d1.batch<Row>([
    d1.prepare(`${select} c.type = ${field("t")} AND c.locale = ${field("l")} AND c.slug = ${field("s")}`).bind(places),
    d1.prepare(`${select} c.translation_group = ${field("g")} AND c.locale = ${field("l")}`).bind(places),
  ]);
  return {
    address: new Map(address.results.map((r) => [addressKey(r), r.id])),
    group: new Map(group.results.map((r) => [groupKey(r), r.id])),
  };
}

/** 寫進去,一個 D1 batch:全部成立或全部沒有。回傳真的動到的 id。 */
async function write(
  created: readonly Row[],
  replaced: readonly { row: Row; existing: Row }[],
  opts: { messageTypes: ReadonlySet<string>; actorId: string },
): Promise<Set<string>> {
  const d1 = getDB();
  const now = Date.now();
  const keepHistory = (await revisionKeep()) > 0;
  const createdIds = created.map((r) => r.id);
  const replacedIds = replaced.map((r) => r.row.id);
  const savedAt = Math.max(now, ...replaced.map((r) => r.existing.updated_at + 1));
  const messages = created.filter((r) => opts.messageTypes.has(r.type)).map((r) => r.id);

  const statements: D1PreparedStatement[] = [];
  if (keepHistory && replaced.length > 0) {
    statements.push(snapshotStatement(replacedIds, { reason: "update", actorId: null, now, onlyIfMissing: true }));
  }
  const firstUpdate = statements.length;
  for (const { row, existing } of replaced) {
    statements.push(
      d1
        .prepare(
          `UPDATE contents SET locale = ?2, translation_group = ?3, slug = ?4, status = ?5, publish_at = ?6, data = ?7, created_at = ?8, updated_at = ?9
           WHERE id = ?1 AND updated_at = ?10 RETURNING id`,
        )
        .bind(
          row.id, row.locale, row.translation_group, row.slug, row.status, row.publish_at, row.data, row.created_at,
          savedAt,
          existing.updated_at, // 看過之後又有人存了:不蓋。
        ),
    );
  }
  for (let i = 0; i < created.length; i += ROWS_PER_INSERT) {
    const chunk = created.slice(i, i + ROWS_PER_INSERT);
    const tuple = `(${COLUMNS.map(() => "?").join(", ")})`;
    statements.push(
      d1
        .prepare(`INSERT INTO contents (${COLUMNS.join(", ")}) VALUES ${chunk.map(() => tuple).join(", ")}`)
        .bind(...chunk.flatMap((row) => COLUMNS.map((c) => row[c]))),
    );
  }
  if (keepHistory && created.length > 0) {
    statements.push(snapshotStatement(createdIds, { reason: "create", actorId: opts.actorId, now }));
  }
  if (keepHistory && replaced.length > 0) {
    statements.push(snapshotStatement(replacedIds, { reason: "restore", actorId: opts.actorId, now, savedAt }));
  }
  if (messages.length > 0) {
    // 收件匣的訊息一定有這一列,排程發佈才絕不會碰到它(見 jobs.ts 的 publish-due)。
    statements.push(
      d1
        .prepare(
          `INSERT OR IGNORE INTO content_submissions (content_id, type, state, replied_at, updated_at)
           SELECT id, type, 'unread', NULL, ?2 FROM contents WHERE id IN ${listed}`,
        )
        .bind(JSON.stringify(messages), now),
    );
  }
  const results = await d1.batch<{ id: string }>(statements);
  const updated = results.slice(firstUpdate, firstUpdate + replaced.length).flatMap((r) => r.results.map((x) => x.id));
  return new Set([...createdIds, ...updated]);
}

/** 寫完之後:總數、公開頁、搜尋。都不影響已經寫好的內容。 */
async function afterWrite(done: readonly Planned[]): Promise<void> {
  for (const type of new Set(done.map((p) => p.row.type))) {
    await totalsChanged(type);
    const visible = done.some((p) => p.row.type === type && (p.row.status === "published" || p.existing?.status === "published"));
    contentWritten(type, null, visible ? "published" : "draft");
  }
  try {
    await refillIndexLater(done.flatMap((p) => (p.existing ? [p.row.id] : [])));
  } catch (error) {
    console.error("[restore] search index not marked for refill", error);
  }
}

/**
 * 還原一批。`write: false` 只說會怎樣;`overwrite` 才換掉網站上不一樣的。結果與 records 同順序、同長度。
 */
export async function restoreEntries(
  records: readonly unknown[],
  opts: { write: boolean; overwrite: boolean; actorId: string },
): Promise<RestoreResult[]> {
  const results: RestoreResult[] = records.map(() => ({ id: null, type: null, slug: null, outcome: "skipped", written: false }));
  const settle = (index: number, outcome: RestoreOutcome, reason?: RestoreSkip, detail?: string) => {
    results[index] = { ...results[index]!, outcome, ...(reason ? { reason } : {}), ...(detail ? { detail } : {}) };
  };

  // ---- 形狀 ----
  const entries: { index: number; entry: z.infer<typeof entrySchema>; place: z.infer<typeof extraSchema> }[] = [];
  const seen = new Set<string>();
  records.forEach((record, index) => {
    const loose = (record && typeof record === "object" ? record : {}) as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === "string" ? v.slice(0, 200) : null);
    results[index] = { ...results[index]!, id: text(loose.id), type: text(loose.type), slug: text(loose.slug) };
    const entry = entrySchema.safeParse(record);
    if (!entry.success) return settle(index, "skipped", "invalid", firstProblem(entry.error));
    const extra = entry.data.extra ?? {};
    if (Object.keys(extra).some((key) => key !== "locale" && key !== "translation_group")) {
      return settle(index, "skipped", "newer_site", Object.keys(extra).join(", ").slice(0, 200));
    }
    const place = extraSchema.safeParse(extra);
    if (!place.success) return settle(index, "skipped", "invalid", firstProblem(place.error));
    if (seen.has(entry.data.id)) return settle(index, "skipped", "invalid", "id: appears twice");
    seen.add(entry.data.id);
    entries.push({ index, entry: entry.data, place: place.data });
  });
  if (entries.length === 0) return results;

  // ---- 跟網站上的比 ----
  const ids = entries.map(({ entry }) => entry.id);
  const [existingRows, trashed, types, defaultLocale] = await Promise.all([
    rowsById(ids),
    trashedAmong(ids),
    listDeclarativeTypes(),
    getDefaultContentLocale(),
  ]);
  const typeOf = new Map<string, DeclarativeTypeInfo>(types.map((t) => [t.typeKey, t]));

  const planned: Planned[] = [];
  for (const { index, entry, place } of entries) {
    const existing = existingRows.get(entry.id);
    if (existing && existing.type !== entry.type) {
      settle(index, "skipped", "id_taken", existing.type);
      continue;
    }
    const row: Row = {
      id: entry.id,
      type: entry.type,
      locale: place.locale ?? existing?.locale ?? defaultLocale,
      translation_group: place.translation_group || existing?.translation_group || entry.id,
      slug: entry.slug,
      status: entry.status,
      publish_at: entry.publishAt,
      data: "",
      created_at: entry.createdAt,
      updated_at: entry.updatedAt,
    };
    // 原樣就一樣的不必驗:欄位定義後來變嚴,也不該把沒動過的內容說成有問題。
    if (existing && sameEntry(existing, row, [entry.data])) {
      settle(index, "same");
      continue;
    }
    const type = typeOf.get(entry.type);
    if (!type) {
      settle(index, "skipped", "unknown_type", entry.type);
      continue;
    }
    let data: Record<string, unknown>;
    try {
      data = checkedContentData(toTypeDef(type.extId, type.contentType), entry.data);
    } catch (error) {
      if (!(error instanceof ContentValidationError)) throw error;
      settle(index, "skipped", "invalid", error.message.slice(0, 300));
      continue;
    }
    if (existing && sameEntry(existing, row, [data])) {
      settle(index, "same");
      continue;
    }
    if (!existing && trashed.has(entry.id)) {
      settle(index, "skipped", "in_trash");
      continue;
    }
    planned.push({ index, row: { ...row, data: JSON.stringify(data) }, existing });
  }
  if (planned.length === 0) return results;

  // ---- 位置有沒有被別人用掉 ----
  const { address, group } = await holders(planned.map((p) => p.row));
  const free = planned.filter(({ index, row }) => {
    const mine = (holder: string | undefined) => holder === undefined || holder === row.id;
    if (row.slug !== null && !mine(address.get(addressKey(row)))) {
      settle(index, "skipped", "address_taken", row.slug);
      return false;
    }
    if (!mine(group.get(groupKey(row)))) {
      settle(index, "skipped", "translation_taken", row.locale);
      return false;
    }
    // 同一批裡的兩筆也不能搶同一個位置。
    if (row.slug !== null) address.set(addressKey(row), row.id);
    group.set(groupKey(row), row.id);
    return true;
  });
  const now = Date.now();
  for (const { index, row, existing } of free) {
    settle(index, existing ? "differs" : "new");
    const due = row.status === "draft" && row.publish_at !== null && row.publish_at <= now && !typeOf.get(row.type)?.submission;
    if (due) results[index] = { ...results[index]!, due: true };
  }

  const chosen = opts.write ? free.filter((p) => !p.existing || opts.overwrite) : [];
  if (chosen.length === 0) return results;
  const written = await write(
    chosen.filter((p) => !p.existing).map((p) => p.row),
    chosen.flatMap((p) => (p.existing ? [{ row: p.row, existing: p.existing }] : [])),
    { messageTypes: new Set(types.filter((t) => t.submission).map((t) => t.typeKey)), actorId: opts.actorId },
  );
  const done = chosen.filter((p) => written.has(p.row.id));
  for (const { index } of done) results[index] = { ...results[index]!, written: true };
  if (done.length > 0) await afterWrite(done);
  return results;
}
