import { sql, type SQL } from "drizzle-orm";

// commerce-kit:優惠碼用量和訂單一起變動時用的 SQL 片段(和訂單的寫入放在同一個 batch)。
// 表名由呼叫端傳入開發者常數,這裡再驗一次才拼進 sql.raw(同 promo.ts、orders.ts)。

const TABLE_RE = /^[a-z][a-z0-9_]{2,60}$/;

function tableSql(table: string): SQL {
  if (!TABLE_RE.test(table)) throw new Error(`[commerce-kit] invalid table name "${table}"`);
  return sql.raw(table);
}

/** 這個碼現在可以用,而且折扣內容還是試算時的那一份。資格條件同 promo.ts 的 redeemPromo。 */
export function promoEligible(
  promo: { table: string; code: string; subtotal: number; type: string; value: number },
  now: number = Date.now(),
): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${tableSql(promo.table)}
    WHERE code = ${promo.code} AND type = ${promo.type} AND value = ${promo.value}
      AND enabled = 1
      AND (starts_at IS NULL OR starts_at <= ${now})
      AND (ends_at IS NULL OR ends_at >= ${now})
      AND (max_uses IS NULL OR used < max_uses)
      AND min_subtotal <= ${promo.subtotal}
  )`;
}

/** `where` 選到的那張訂單用的優惠碼。訂單成立之後才刪掉重建的同名優惠碼是另一張,不算。 */
function promoOfOrder(orderTable: string, where: SQL): SQL {
  const orders = tableSql(orderTable);
  return sql`code = (SELECT promo_code FROM ${orders} WHERE ${where})
    AND created_at <= (SELECT created_at FROM ${orders} WHERE ${where})`;
}

/** 還回一次用量。要排在改訂單狀態的那一句前面:`where` 是「還沒改」的條件。 */
export function promoGiveBack(promoTable: string, orderTable: string, where: SQL, now: number): SQL {
  return sql`UPDATE ${tableSql(promoTable)} SET used = used - 1, updated_at = ${now}
    WHERE used > 0 AND ${promoOfOrder(orderTable, where)}`;
}

/** 重新成立一張已經還過用量的訂單:再佔一次。不看上限與期限(折扣早就給了,錢也照折扣後的金額收了)。 */
export function promoTakeAgain(promoTable: string, orderTable: string, where: SQL, now: number): SQL {
  return sql`UPDATE ${tableSql(promoTable)} SET used = used + 1, updated_at = ${now}
    WHERE ${promoOfOrder(orderTable, where)}`;
}
