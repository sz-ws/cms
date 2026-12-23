import { DrizzleQueryError } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema";
import { getDB } from "./cf";

/**
 * 查詢失敗時,drizzle 把整句查詢**連同每一個值**寫進錯誤訊息(`params: …`)。訪客寫的訊息、會員的
 * email 因此會跟著錯誤進到伺服器的 log、錯誤回報與助理看得到的失敗原因。這裡讓值從一開始就不在:
 * drizzle 建錯誤時指定 `params`(在記下 stack 之前),由這個 setter 接走,訊息只留查詢本身。
 */
Object.defineProperty(DrizzleQueryError.prototype, "params", {
  configurable: true,
  get: () => [],
  set(this: DrizzleQueryError) {
    this.message = `Failed query: ${this.query}`;
  },
});

export function db() {
  return drizzle(getDB(), { schema });
}
