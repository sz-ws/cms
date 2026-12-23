import { requestScope } from "@/lib/request-scope";

// 助理一次準備或核可很多筆時,每一筆各自問「風險多高、標題是什麼、會改到什麼」,十筆就是幾十趟一模一樣、
// 只差 id 的查詢。同一刻開始的那幾個在這裡併成一趟。這不是快取:問過就丟,下一刻再問會重讀 ——
// 執行前的比對靠的就是重讀。

interface Waiting<V> {
  ids: Set<string>;
  rows: Promise<Map<string, V>>;
}

/**
 * 照 id 讀幾筆。同一個請求裡、同一輪 microtask 內、同一個 `kind` 的呼叫共用一次 `load`。
 * 不在請求範圍裡(`next dev`、測試)就各讀各的:查詢不能跨請求共用。
 */
export async function readTogether<V>(
  kind: string,
  ids: readonly string[],
  load: (ids: readonly string[]) => Promise<Map<string, V>>,
): Promise<Map<string, V>> {
  const scope = requestScope();
  if (!scope) return load(ids);
  const slot = `read-together:${kind}`;
  let waiting = scope.get(slot) as Waiting<V> | undefined;
  if (!waiting) {
    const wanted = new Set<string>();
    waiting = {
      ids: wanted,
      rows: Promise.resolve().then(() => {
        scope.delete(slot);
        return load([...wanted]);
      }),
    };
    scope.set(slot, waiting);
  }
  for (const id of ids) waiting.ids.add(id);
  const rows = await waiting.rows;
  return new Map(ids.flatMap((id) => (rows.has(id) ? [[id, rows.get(id)!] as const] : [])));
}
