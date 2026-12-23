import type { AgentChangeItem } from "@/ext/agent-loop";
import { flattenArgs } from "./args";

// 核可卡每一項的摘錄:不打開也看得出這一項會改什麼。一次擺十項的時候,人看的就是這幾行。
//
// 只從 server 給的預覽(或送出去的參數)挑字,不加任何說法。改既有的字時挑「變了的那一段」,
// 前後留幾個字當位置;挑不完的寫明還有幾處,不讓摘錄看起來像全部。

export interface ExcerptPart {
  /** 哪個欄位。 */
  label?: string;
  /** 變動的地方前後沒變的字。 */
  lead?: string;
  tail?: string;
  before?: string;
  after?: string;
  /** 站內圖片的路徑。 */
  image?: string;
}

export interface ChangeExcerpt {
  parts: ExcerptPart[];
  /** 摘錄以外還有幾處改動。 */
  more: number;
}

const MAX_PARTS = 2;
const MAX_CHARS = 160;
const CONTEXT_CHARS = 14;

interface Group {
  label?: string;
  removed: string[];
  added: string[];
  image?: string;
}

const clip = (chars: readonly string[], max: number): string =>
  chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");

const isWord = (char: string | undefined): boolean => char !== undefined && /[A-Za-z0-9]/.test(char);

/** 兩段字 → 變了的那一段。英文不從字的中間切開。 */
export function changedPart(before: string, after: string): Pick<ExcerptPart, "lead" | "tail" | "before" | "after"> {
  const a = [...before];
  const b = [...after];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const cutsWord = (at: number, list: readonly string[]) => isWord(list[at - 1]) && isWord(list[at]);
  while (start > 0 && (cutsWord(start, a) || cutsWord(start, b))) start--;
  while (end > 0 && (cutsWord(a.length - end, a) || cutsWord(b.length - end, b))) end--;
  const lead = a.slice(0, start);
  const tail = a.slice(a.length - end);
  const gone = a.slice(start, a.length - end);
  const added = b.slice(start, b.length - end);
  return {
    ...(lead.length > 0 ? { lead: `${lead.length > CONTEXT_CHARS ? "…" : ""}${lead.slice(-CONTEXT_CHARS).join("")}` } : {}),
    ...(gone.length > 0 ? { before: clip(gone, added.length > 0 ? MAX_CHARS / 2 : MAX_CHARS) } : {}),
    ...(added.length > 0 ? { after: clip(added, MAX_CHARS) } : {}),
    ...(tail.length > 0 ? { tail: clip(tail, CONTEXT_CHARS) } : {}),
  };
}

function groupsOf(item: AgentChangeItem): Group[] {
  if (!item.preview) return [];
  const groups: Group[] = [];
  let heading: string | undefined;
  let current: Group | null = null;
  for (const line of item.preview.lines) {
    if (!("text" in line)) continue;
    // 沒有帶欄位名稱的標題,是它底下那幾行的名字。
    if (line.heading && line.label === undefined && line.change !== "removed") {
      heading = line.text;
      current = null;
      continue;
    }
    if (line.change === "kept") continue;
    const label = line.label ?? heading;
    if (!current || current.label !== label || (line.image && current.image)) {
      current = { ...(label ? { label } : {}), removed: [], added: [] };
      groups.push(current);
    }
    if (line.text) current[line.change].push(line.text);
    if (line.image) current.image = line.image;
  }
  // 只有標題的預覽(例:新區塊有哪些部分)還是有東西可看。
  if (groups.length === 0 && heading) groups.push({ removed: [], added: [heading] });
  return groups;
}

/** 沒有預覽的 tool:參數裡看得懂的前幾格。編號與型別代號不算。 */
function fromArgs(item: AgentChangeItem): Group[] {
  return flattenArgs(item.args).flatMap(({ key, value, hint }) =>
    value === null || value === "" || hint === "json" || key === "id" || key === "type" ? [] : [{ label: key, removed: [], added: [value] }],
  );
}

export function changeExcerpt(item: AgentChangeItem): ChangeExcerpt {
  const all = item.preview ? groupsOf(item) : fromArgs(item);
  // 新增的那一筆,標題已經寫在上面那一行了。
  const rest = all.filter((group) => !(group.removed.length === 0 && group.added.length === 1 && group.added[0] === item.title));
  const groups = rest.length > 0 ? rest : all;
  const parts = groups.slice(0, MAX_PARTS).map(({ label, removed, added, image }): ExcerptPart => ({
    ...(label ? { label } : {}),
    ...changedPart(removed.join(" "), added.join(" ")),
    ...(image ? { image } : {}),
  }));
  // 預覽本身畫不下的那幾行也是沒看到的改動。
  const cut = item.preview?.lines.some((line) => line.change === "more") ? 1 : 0;
  return { parts, more: groups.length - parts.length + cut };
}
