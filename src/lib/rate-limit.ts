import { getDB } from "./cf";

// 04 §5:Login rate limit(D1 實作,無新依賴)。
// key = `ip:<CF-Connecting-IP>` 與 `email:<email>` 各一筆。
// 15 分鐘窗口內同 key 失敗 ≥ 10 次 → 429。
// 計數遞增必須是單一 statement(先讀後寫會有並發 race),而且要在驗密碼之前。

const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 10;

/**
 * 記一次並回傳「記完後的次數」。
 * 單一 statement(含 RETURNING):過窗(window_start 太舊)則同時 reset count=1、
 * window_start=now;否則 count = count + 1。同時進來的每一個都拿到自己的那個號碼,
 * 沒有先讀後寫的 race。
 * windowMs 為呼叫端指定的窗口長度(login 用 WINDOW_MS;其他 namespace 可帶自己的)。
 */
async function recordHit(
  key: string,
  now: number,
  windowMs: number,
): Promise<number> {
  const windowFloor = now - windowMs;
  // ON CONFLICT:若上一次 window_start 已過窗 → reset;否則遞增。
  const row = await getDB()
    .prepare(
      `INSERT INTO login_attempts (key, count, window_start)
       VALUES (?1, 1, ?2)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN login_attempts.window_start < ?3 THEN 1 ELSE login_attempts.count + 1 END,
         window_start = CASE WHEN login_attempts.window_start < ?3 THEN ?2 ELSE login_attempts.window_start END
       RETURNING count`,
    )
    .bind(key, now, windowFloor)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

/** 還回一次(不低於 0)。 */
async function giveBack(key: string): Promise<void> {
  await getDB()
    .prepare(`UPDATE login_attempts SET count = count - 1 WHERE key = ?1 AND count > 0`)
    .bind(key)
    .run();
}

/**
 * 密碼登入驗密碼**之前**先佔一次額度(ip 與 email 各一次);任一個超過上限 → true
 * (擋下,回 429)。先佔再驗:同時送出的一批請求也只有前 MAX_ATTEMPTS 個驗得到密碼
 * (以前是驗完失敗才記,整批都會通過檢查)。
 *
 * ip 先佔:已經被擋的 ip 不會再吃掉別人 email 的額度。被 email 擋下的那次把 ip 的還回去
 * —— 沒驗到密碼就不算這個 ip 猜了一次。
 */
export async function takeLoginAttempt(
  ip: string,
  email: string,
): Promise<boolean> {
  const now = Date.now();
  if ((await recordHit(`ip:${ip}`, now, WINDOW_MS)) > MAX_ATTEMPTS) return true;
  if ((await recordHit(`email:${email}`, now, WINDOW_MS)) > MAX_ATTEMPTS) {
    await giveBack(`ip:${ip}`);
    return true;
  }
  return false;
}

/** 密碼正確:這次不是失敗,ip 還回一次,email 的計數清掉(04 §5)。 */
export async function settleLoginSuccess(
  ip: string,
  email: string,
): Promise<void> {
  await Promise.all([giveBack(`ip:${ip}`), clearLoginFailures(email)]);
}

// 舊的兩段式(先查、失敗再記)。登入路由已改用 takeLoginAttempt;這兩支留給站台自己寫的
// 登入流程,新的程式不要用 —— 同時送出的請求會一起通過檢查。

/** 讀目前計數(不遞增);過窗視為 0。 */
async function currentCount(
  key: string,
  now: number,
  windowMs: number,
): Promise<number> {
  const row = await getDB()
    .prepare(`SELECT count, window_start FROM login_attempts WHERE key = ?1`)
    .bind(key)
    .first<{ count: number; window_start: number }>();
  if (!row) return 0;
  if (row.window_start < now - windowMs) return 0;
  return row.count;
}

/** 任一 key(ip / email)已達上限 → true。見上:新的程式用 takeLoginAttempt。 */
export async function isRateLimited(
  ip: string,
  email: string,
): Promise<boolean> {
  const now = Date.now();
  const [ipCount, emailCount] = await Promise.all([
    currentCount(`ip:${ip}`, now, WINDOW_MS),
    currentCount(`email:${email}`, now, WINDOW_MS),
  ]);
  return ipCount >= MAX_ATTEMPTS || emailCount >= MAX_ATTEMPTS;
}

/** 登入失敗:對 ip 與 email 兩個 key 各記一次。見上:新的程式用 takeLoginAttempt。 */
export async function recordLoginFailure(
  ip: string,
  email: string,
): Promise<void> {
  const now = Date.now();
  await Promise.all([
    recordHit(`ip:${ip}`, now, WINDOW_MS),
    recordHit(`email:${email}`, now, WINDOW_MS),
  ]);
}

/** 清除該 email 的登入失敗計數(登入成功、重設密碼)。 */
export async function clearLoginFailures(email: string): Promise<void> {
  await getDB()
    .prepare(`DELETE FROM login_attempts WHERE key = ?1`)
    .bind(`email:${email}`)
    .run();
}

// Phase E §4:generic rate limit, reusing the same `login_attempts` D1 counter
// (it's just a key/count/window_start table — nothing login-specific about the
// storage). Every non-login caller MUST pass a distinct `namespace` so its keys
// can never collide with login's own `ip:`/`email:` keys or with another
// caller's namespace (e.g. "media-upload", "registry-install", "callback").

export interface RateLimitOptions {
  /** Distinct per-caller prefix, e.g. "media-upload". Keeps keys isolated. */
  namespace: string;
  /** Max requests allowed inside the window. */
  limit: number;
  /** Window length in ms. */
  windowMs: number;
}

/**
 * Record one hit for `id` under `namespace` and report whether the caller
 * should be rejected (count after recording > limit). Single atomic upsert via
 * recordHit, so concurrent requests can't race past the limit.
 */
export async function hitRateLimit(
  id: string,
  opts: RateLimitOptions,
): Promise<boolean> {
  const now = Date.now();
  const key = `${opts.namespace}:${id}`;
  const count = await recordHit(key, now, opts.windowMs);
  return count > opts.limit;
}

/**
 * Give back one hit that `hitRateLimit` recorded for `id` under `namespace`
 * (never below zero). For a limit that should count failed attempts only:
 * record the hit before the attempt, so concurrent attempts cannot race past
 * the limit, then give it back when the attempt turns out not to be a failure.
 * Do not call it for an attempt that `hitRateLimit` rejected.
 */
export async function refundRateLimit(
  id: string,
  opts: Pick<RateLimitOptions, "namespace">,
): Promise<void> {
  await giveBack(`${opts.namespace}:${id}`);
}
