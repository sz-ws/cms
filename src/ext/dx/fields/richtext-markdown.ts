import type { JSONContent } from "@tiptap/core";
import { DOC_TYPE, richtextImageSrc, toDoc } from "./richtext-schema";

// richtext(Tiptap JSON)↔ Markdown,給 AI 工具用(dx/agent-tools.ts)。
//
// 為什麼:一篇 25 段的文章,Tiptap JSON 有六成是結構,模型讀得貴、寫得更容易錯。Markdown 是各家
// 模型都熟的寫法,而 richtext-schema.ts 允許的節點與標記它幾乎都表達得出來。
//
// 為什麼自己寫、不引套件:
//   - 允許的節點是一個封閉的小集合(richtext-schema.ts),一般的 Markdown 套件會多做 HTML、表格、
//     參照連結,再一樣一樣擋掉;它們也只管「讀」,不管「寫回去」。
//   - CommonMark 的強調規則要求 `**` 旁邊是空白或標點,`**「重點」**文字` 在標準規則下不成立。
//     中文幾乎每次都這樣寫,所以這裡的規則放寬成「`**` 的內側不是空白就算」。
//
// ── 規則 ────────────────────────────────────────────────────────────────────
//   - 原始 HTML 一律丟掉:標籤與註解拿掉、字留著(script / style 連內容一起丟)。唯一的例外是
//     `<br>` = 換行;一段只有 `<br>` = 空的段落(編輯器裡多按一次 Enter 的那種)。
//   - 連結只留 http(s) 與 mailto(前台只畫這幾種,見 views/richtext-render.tsx)。`/about` 這種站內
//     路徑在知道站台網址時補成完整網址。其餘的連結拿掉、字留著,並記在 droppedLinks。
//   - 圖片是獨立的一塊;寫在段落中間的圖把段落切開。src 收斂成 /api/files/<key>,認不出來的原樣
//     留著,由工具的 schema 退回(agent-field-schema.ts)。
//   - 標題只有兩層(h1 是頁面標題):# 與 ## → 2,### 以下 → 3。
//   - code 標記不跟別的標記並存(編輯器的規則):跟粗體疊在一起留 code,跟連結疊在一起留連結。
//
// 保證(test/richtext-markdown.test.ts 用隨機文件驗):markdownToRichtext(richtextToMarkdown(doc))
// 畫出來跟 doc 一樣。純函式,不 throw。

export interface MarkdownToRichtextOptions {
  /** 站台網址(origin)。站內路徑的連結用它補成完整網址;沒有就拿掉連結。 */
  origin?: string | null;
}

export interface MarkdownToRichtextResult {
  doc: JSONContent;
  /** 被拿掉的連結(原本的寫法),給呼叫端當警告。 */
  droppedLinks: string[];
}

interface ParseContext {
  origin: string | null;
  dropped: string[];
}

/** 引用與清單最多巢狀幾層;再深的當成一般段落(richtext-schema 的深度上限是 50 個節點)。 */
const MAX_NESTING = 16;
const MAX_DROPPED_LINKS = 20;

type MarkName = "link" | "bold" | "code" | "italic" | "strike";
/** 標記的順序照編輯器存出來的樣子(link 的 priority 最高,其餘照 StarterKit)。 */
const MARK_ORDER: readonly MarkName[] = ["link", "bold", "code", "italic", "strike"];

// ───────────────────────────────────────────────────────────── 行內:Markdown → 節點

interface TextToken {
  t: "text";
  text: string;
  code: boolean;
  marks: Set<MarkName>;
  href?: string;
}
interface BreakToken {
  t: "break";
}
interface ImageToken {
  t: "image";
  src: string;
  alt: string;
  title: string;
}
interface DelimToken {
  t: "delim";
  ch: "*" | "_" | "~";
  n: number;
  open: boolean;
  close: boolean;
  /** 不再參與配對(剩下的 n 個字照原樣當文字)。 */
  dead: boolean;
}
interface BracketToken {
  t: "bracket";
  image: boolean;
  active: boolean;
}
type Token = TextToken | BreakToken | ImageToken | DelimToken | BracketToken;
type Inline = TextToken | BreakToken | ImageToken;

const ASCII_PUNCT = /[!-/:-@[-`{-~]/;
const LATIN_WORD = /[A-Za-z0-9_À-ɏ]/;
const AUTOLINK = /<(https?:\/\/[^\s<>]*|mailto:[^\s<>]*)>/iy;
const HTML_TAG = /<(\/?)([A-Za-z][A-Za-z0-9-]*)(?:[\s/][^<>]*)?>/y;
const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos|nbsp));/y;
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

const isSpace = (ch: string | undefined): boolean =>
  ch === undefined || ch === "" || ch === " " || ch === "\t" || ch === "\n";

function matchAt(re: RegExp, text: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(text);
}

function text(value: string, code = false): TextToken {
  return { t: "text", text: value, code, marks: new Set() };
}

/** 連結的網址:能用就回正規化後的,不能用回 null。 */
function resolveHref(raw: string, origin: string | null): string | null {
  const value = raw.trim();
  if (/^https?:\/\//i.test(value)) {
    try {
      new URL(value);
      return value;
    } catch {
      return null;
    }
  }
  if (/^mailto:[^\s]+$/i.test(value)) return value;
  if (origin && value.startsWith("/") && !value.startsWith("//")) return `${origin}${value}`;
  return null;
}

/** `](` 之後的目的地與標題。回傳 null = 這不是連結。 */
function parseDestination(
  s: string,
  start: number,
): { dest: string; title: string; end: number } | null {
  let i = start;
  const skipSpaces = () => {
    while (i < s.length && isSpace(s[i])) i++;
  };
  skipSpaces();
  let dest = "";
  if (s[i] === "<") {
    i++;
    while (i < s.length && s[i] !== ">" && s[i] !== "<" && s[i] !== "\n") {
      if (s[i] === "\\" && ASCII_PUNCT.test(s[i + 1] ?? "")) i++;
      dest += s[i++];
    }
    if (s[i] !== ">") return null;
    i++;
  } else {
    let depth = 0;
    while (i < s.length && !isSpace(s[i])) {
      const ch = s[i]!;
      if (ch === "\\" && ASCII_PUNCT.test(s[i + 1] ?? "")) {
        dest += s[i + 1];
        i += 2;
        continue;
      }
      if (ch === "(") {
        if (++depth > 32) return null;
      } else if (ch === ")") {
        if (depth === 0) break;
        depth--;
      }
      dest += ch;
      i++;
    }
    if (depth !== 0) return null;
  }
  const afterDest = i;
  skipSpaces();
  let title = "";
  const quote = s[i];
  if (i > afterDest && (quote === '"' || quote === "'")) {
    i++;
    while (i < s.length && s[i] !== quote) {
      if (s[i] === "\\" && ASCII_PUNCT.test(s[i + 1] ?? "")) i++;
      title += s[i++];
    }
    if (s[i] !== quote) return null;
    i++;
    skipSpaces();
  }
  if (s[i] !== ")") return null;
  return { dest: dest.replaceAll("&amp;", "&"), title: title.replace(/\s+/g, " ").trim(), end: i + 1 };
}

const MARK_OF: Record<string, MarkName> = { "*2": "bold", "_2": "bold", "*1": "italic", "_1": "italic", "~2": "strike" };

/** 配對強調符號、把標記加到夾在中間的字上,並把沒配對到的符號變回文字。 */
function resolveEmphasis(tokens: readonly Token[]): Inline[] {
  const at = tokens.flatMap((token, i) => (token.t === "delim" ? [i] : []));
  const delim = (k: number) => tokens[at[k]!] as DelimToken;
  /** 每個 token 被哪些範圍包住:開頭加、結尾減,最後掃一次。 */
  const opens = new Map<number, MarkName[]>();
  const closes = new Map<number, MarkName[]>();
  const push = (map: Map<number, MarkName[]>, i: number, mark: MarkName) =>
    map.set(i, [...(map.get(i) ?? []), mark]);
  /** 這一類的收尾符號,往回找過、確定沒有的界線(避免整份重找)。 */
  const bottom = new Map<string, number>();

  for (let c = 0; c < at.length; c++) {
    const closer = delim(c);
    while (closer.close && !closer.dead && closer.n > 0) {
      const key = `${closer.ch}${closer.open ? 1 : 0}${closer.n % 3}`;
      const floor = bottom.get(key) ?? -1;
      let found = -1;
      for (let o = c - 1; o > floor; o--) {
        const opener = delim(o);
        if (opener.dead || opener.n === 0 || !opener.open || opener.ch !== closer.ch) continue;
        const ambiguous = opener.close || closer.open;
        if (closer.ch !== "~" && ambiguous && (opener.n + closer.n) % 3 === 0 && (opener.n % 3 !== 0 || closer.n % 3 !== 0)) {
          continue;
        }
        found = o;
        break;
      }
      if (found < 0) {
        bottom.set(key, c - 1);
        break;
      }
      const opener = delim(found);
      const used = closer.ch === "~" || (opener.n >= 2 && closer.n >= 2) ? 2 : 1;
      const mark = MARK_OF[`${closer.ch}${used}`]!;
      push(opens, at[found]!, mark);
      push(closes, at[c]!, mark);
      for (let k = found + 1; k < c; k++) delim(k).dead = true;
      opener.n -= used;
      closer.n -= used;
    }
  }

  const active = new Map<MarkName, number>();
  const out: Inline[] = [];
  const withActive = (token: TextToken): TextToken => ({
    ...token,
    marks: new Set([...token.marks, ...[...active].flatMap(([mark, n]) => (n > 0 ? [mark] : []))]),
  });
  tokens.forEach((token, i) => {
    // 收尾符號剩下的字在範圍外面,所以先關再輸出;開頭符號剩下的字也在外面,所以先輸出再開。
    for (const mark of closes.get(i) ?? []) active.set(mark, (active.get(mark) ?? 0) - 1);
    if (token.t === "delim") {
      if (token.n > 0) out.push(withActive(text(token.ch.repeat(token.n))));
    } else if (token.t === "bracket") {
      out.push(withActive(text(token.image ? "![" : "[")));
    } else {
      out.push(token.t === "text" ? withActive(token) : token);
    }
    for (const mark of opens.get(i) ?? []) active.set(mark, (active.get(mark) ?? 0) + 1);
  });
  return out;
}

/** 一段行內 Markdown(`\n` = 換行)→ 字、換行、圖片。 */
function parseInline(s: string, ctx: ParseContext): Inline[] {
  const tokens: Token[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer) tokens.push(text(buffer));
    buffer = "";
  };
  const add = (token: Token) => {
    flush();
    tokens.push(token);
  };
  const missingFence = new Set<number>();
  let commentsClosed = true;
  let i = 0;

  while (i < s.length) {
    const ch = s[i]!;
    if (ch === "\\") {
      const next = s[i + 1] ?? "";
      if (next === "\n") {
        add({ t: "break" });
        i += 2;
      } else if (next !== "" && ASCII_PUNCT.test(next)) {
        buffer += next;
        i += 2;
      } else {
        buffer += ch;
        i++;
      }
      continue;
    }
    if (ch === "\n") {
      add({ t: "break" });
      i++;
      continue;
    }
    if (ch === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      let end = -1;
      if (!missingFence.has(n)) {
        for (let j = i + n; j < s.length; ) {
          if (s[j] !== "`") {
            j++;
            continue;
          }
          let m = 1;
          while (s[j + m] === "`") m++;
          if (m === n) {
            end = j;
            break;
          }
          j += m;
        }
        if (end < 0) missingFence.add(n);
      }
      if (end < 0) {
        buffer += "`".repeat(n);
        i += n;
        continue;
      }
      let code = s.slice(i + n, end).replaceAll("\n", " ");
      if (code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") code = code.slice(1, -1);
      add(text(code, true));
      i = end + n;
      continue;
    }
    if (ch === "<") {
      const auto = matchAt(AUTOLINK, s, i);
      if (auto) {
        const href = resolveHref(auto[1]!, ctx.origin);
        add(href ? { ...text(auto[1]!), href } : text(auto[1]!));
        i += auto[0].length;
        continue;
      }
      if (commentsClosed && s.startsWith("<!--", i)) {
        const end = s.indexOf("-->", i + 4);
        if (end >= 0) {
          flush();
          i = end + 3;
          continue;
        }
        commentsClosed = false;
      }
      const tag = matchAt(HTML_TAG, s, i);
      if (tag) {
        const name = tag[2]!.toLowerCase();
        flush();
        i += tag[0].length;
        if (name === "br") tokens.push({ t: "break" });
        else if (tag[1] === "" && (name === "script" || name === "style")) {
          const close = s.toLowerCase().indexOf(`</${name}`, i);
          const end = close < 0 ? -1 : s.indexOf(">", close);
          i = end < 0 ? s.length : end + 1;
        }
        continue;
      }
      buffer += ch;
      i++;
      continue;
    }
    if (ch === "&") {
      const entity = matchAt(ENTITY, s, i);
      if (entity) {
        const code = entity[1] ? Number(entity[1]) : entity[2] ? parseInt(entity[2], 16) : null;
        const valid = code === null || (code >= 32 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff));
        buffer += code === null ? NAMED_ENTITIES[entity[3]!]! : valid ? String.fromCodePoint(code) : "";
        i += entity[0].length;
        continue;
      }
      buffer += ch;
      i++;
      continue;
    }
    if (ch === "[" || (ch === "!" && s[i + 1] === "[")) {
      add({ t: "bracket", image: ch === "!", active: true });
      i += ch === "!" ? 2 : 1;
      continue;
    }
    if (ch === "]") {
      flush();
      i++;
      let open = tokens.length - 1;
      while (open >= 0 && tokens[open]!.t !== "bracket") open--;
      if (open < 0) {
        buffer += "]";
        continue;
      }
      const bracket = tokens[open] as BracketToken;
      const target = bracket.active && s[i] === "(" ? parseDestination(s, i + 1) : null;
      if (!target) {
        // 不是連結:括號變回字。
        tokens[open] = text(bracket.image ? "![" : "[");
        buffer += "]";
        continue;
      }
      const inner = resolveEmphasis(tokens.splice(open).slice(1));
      i = target.end;
      if (bracket.image) {
        const alt = inner.map((token) => (token.t === "text" ? token.text : token.t === "image" ? token.alt : " ")).join("");
        tokens.push({ t: "image", src: target.dest, alt: alt.replace(/\s+/g, " ").trim(), title: target.title });
        continue;
      }
      const href = resolveHref(target.dest, ctx.origin);
      if (!href && ctx.dropped.length < MAX_DROPPED_LINKS) ctx.dropped.push(target.dest.slice(0, 200));
      for (const token of inner) tokens.push(token.t === "text" && href ? { ...token, href } : token);
      // 連結裡不能再有連結:前面還開著的 `[` 不再算連結的開頭。
      for (const token of tokens) if (token.t === "bracket" && !token.image) token.active = false;
      continue;
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      let n = 1;
      while (s[i + n] === ch) n++;
      if (ch === "~" && n !== 2) {
        buffer += "~".repeat(n);
        i += n;
        continue;
      }
      const before = s[i - 1];
      const after = s[i + n];
      const word = (c: string | undefined) => ch === "_" && c !== undefined && LATIN_WORD.test(c);
      add({
        t: "delim",
        ch,
        n,
        open: !isSpace(after) && !word(before),
        close: !isSpace(before) && !word(after),
        dead: false,
      });
      i += n;
      continue;
    }
    buffer += ch;
    i++;
  }
  flush();
  return resolveEmphasis(tokens);
}

/** 標記收斂成編輯器做得出來的組合(見檔頭):code 不與別的標記並存,有連結時留連結。 */
function settledMarks(marks: ReadonlySet<MarkName>, code: boolean, href: string | undefined): MarkName[] {
  const all = new Set(marks);
  if (href) all.add("link");
  if (code && !href) return ["code"];
  all.delete("code");
  return MARK_ORDER.filter((mark) => all.has(mark));
}

function textNode(token: TextToken): JSONContent {
  const names = settledMarks(token.marks, token.code, token.href);
  return {
    type: "text",
    ...(names.length > 0
      ? { marks: names.map((type) => (type === "link" ? { type, attrs: { href: token.href } } : { type })) }
      : {}),
    text: token.text,
  };
}

const sameMarks = (a: JSONContent, b: JSONContent): boolean =>
  JSON.stringify(a.marks ?? []) === JSON.stringify(b.marks ?? []);

/** 行內內容 → 節點:相鄰同標記的字併起來,頭尾的空白去掉。 */
function inlineNodes(tokens: readonly (TextToken | BreakToken)[]): JSONContent[] {
  const out: JSONContent[] = [];
  for (const token of tokens) {
    if (token.t === "break") {
      out.push({ type: "hardBreak" });
      continue;
    }
    if (token.text === "") continue;
    const node = textNode(token);
    const last = out[out.length - 1];
    if (last?.type === "text" && sameMarks(last, node)) out[out.length - 1] = { ...last, text: `${last.text}${node.text}` };
    else out.push(node);
  }
  const trimEdge = (end: "start" | "end") => {
    while (out.length > 0) {
      const at = end === "start" ? 0 : out.length - 1;
      const node = out[at]!;
      if (node.type !== "text") return;
      const trimmed = (node.text ?? "").replace(end === "start" ? /^[ \t]+/ : /[ \t]+$/, "");
      if (trimmed) {
        out[at] = { ...node, text: trimmed };
        return;
      }
      out.splice(at, 1);
    }
  };
  trimEdge("start");
  trimEdge("end");
  return out;
}

/** 一段行內 Markdown → 一個以上的區塊:圖片自成一塊,其餘的字用 `wrap` 包起來。 */
function inlineBlocks(source: string, ctx: ParseContext, wrap: (content: JSONContent[]) => JSONContent): JSONContent[] {
  const tokens = parseInline(source, ctx);
  // 只有 `<br>` 的一段:n 個 = 空段落裡有 n-1 個換行(見檔頭)。
  if (tokens.length > 0 && tokens.every((token) => token.t === "break")) {
    return [wrap(tokens.slice(1).map(() => ({ type: "hardBreak" })))];
  }
  if (!tokens.some((token) => token.t === "image")) {
    const content = inlineNodes(tokens as (TextToken | BreakToken)[]);
    return content.length > 0 ? [wrap(content)] : [];
  }
  const out: JSONContent[] = [];
  let run: (TextToken | BreakToken)[] = [];
  const flush = () => {
    // 圖片前後的換行只是「圖片在下一行」,不留。
    while (run[0]?.t === "break") run.shift();
    while (run[run.length - 1]?.t === "break") run.pop();
    const content = inlineNodes(run);
    if (content.length > 0) out.push(wrap(content));
    run = [];
  };
  for (const token of tokens) {
    if (token.t !== "image") {
      run.push(token);
      continue;
    }
    flush();
    out.push({
      type: "image",
      attrs: {
        src: richtextImageSrc(token.src) ?? token.src,
        alt: token.alt,
        ...(token.title ? { title: token.title } : {}),
      },
    });
  }
  flush();
  return out;
}

const paragraph = (content: JSONContent[]): JSONContent =>
  content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" };

const heading = (level: number) => (content: JSONContent[]): JSONContent => ({
  type: "heading",
  attrs: { level },
  ...(content.length > 0 ? { content } : {}),
});

// ───────────────────────────────────────────────────────────── 區塊:Markdown → 節點

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^`]*)$/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>/;
const SETEXT = /^ {0,3}(?:={3,}|-{3,})[ \t]*$/;
const MARKER = /^([-+*]|\d{1,9}[.)])(?=[ \t]|$)/;
const BLANK = /^[ \t]*$/;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]/u;

/** 開頭的空白有幾格(tab 補到 4 的倍數)。 */
function indentOf(line: string): number {
  let columns = 0;
  for (const ch of line) {
    if (ch === " ") columns++;
    else if (ch === "\t") columns += 4 - (columns % 4);
    else break;
  }
  return columns;
}

/** 去掉開頭最多 n 格空白。 */
function dedent(line: string, n: number): string {
  let columns = 0;
  let i = 0;
  while (i < line.length && columns < n) {
    if (line[i] === " ") columns++;
    else if (line[i] === "\t") columns += 4 - (columns % 4);
    else break;
    i++;
  }
  return " ".repeat(Math.max(0, columns - n)) + line.slice(i);
}

interface Marker {
  indent: number;
  /** 同一種才算同一個清單:`-`、`*`、`+`、`.`、`)`。 */
  kind: string;
  start: number;
  /** 內容從第幾格開始。 */
  content: number;
  rest: string;
}

function listMarker(line: string): Marker | null {
  if (RULE.test(line)) return null;
  const indent = indentOf(line);
  const body = dedent(line, indent);
  const match = MARKER.exec(body);
  if (!match) return null;
  const mark = match[1]!;
  const after = body.slice(mark.length);
  const gap = indentOf(after);
  const width = BLANK.test(after) || gap > 4 ? 1 : gap;
  const ordered = mark.length > 1;
  return {
    indent,
    kind: ordered ? mark.slice(-1) : mark,
    start: ordered ? Number(mark.slice(0, -1)) : 1,
    content: indent + mark.length + width,
    rest: dedent(after, width),
  };
}

/** 這一行會打斷正在寫的段落。編號清單只有從 1 開始的才算(「2026. 年」不是清單)。 */
function interruptsParagraph(line: string): boolean {
  if (ATX.test(line) || FENCE.test(line) || QUOTE.test(line) || RULE.test(line)) return true;
  const marker = listMarker(line);
  return marker !== null && marker.indent < 4 && marker.start === 1 && !BLANK.test(marker.rest);
}

/** 段落的幾行 → 一段行內文字:一般換行是空白(中文之間不加),行尾兩個空白或 `\` 是換行。 */
function joinLines(lines: readonly string[]): string {
  let out = "";
  lines.forEach((line, i) => {
    const body = line.replace(/^[ \t]+/, "");
    if (i === lines.length - 1) {
      out += body.replace(/[ \t]+$/, "");
      return;
    }
    const slashes = /\\+$/.exec(body)?.[0].length ?? 0;
    if (slashes % 2 === 1) {
      out += `${body.slice(0, -1)}\n`;
    } else if (/ {2,}$/.test(body)) {
      out += `${body.replace(/ +$/, "")}\n`;
    } else {
      const flat = body.replace(/[ \t]+$/, "");
      const next = lines[i + 1]!.replace(/^[ \t]+/, "");
      out += CJK.test(flat.slice(-1)) && CJK.test(next.slice(0, 1)) ? flat : `${flat} `;
    }
  });
  return out;
}

function parseList(lines: readonly string[], from: number, first: Marker, ctx: ParseContext, depth: number): { node: JSONContent; next: number } {
  const items: JSONContent[] = [];
  let i = from;
  let marker: Marker | null = first;
  while (marker) {
    let content = marker.content;
    const item = [marker.rest];
    i++;
    while (i < lines.length) {
      const line = lines[i]!;
      if (BLANK.test(line)) {
        let j = i;
        while (j < lines.length && BLANK.test(lines[j]!)) j++;
        if (j >= lines.length || indentOf(lines[j]!) < content) break;
        for (; i < j; i++) item.push("");
        continue;
      }
      const indent = indentOf(line);
      const nested = listMarker(line);
      // `1. ` 底下常見只縮兩格的 `- `:照樣算下一層。
      if (indent < content && nested && indent >= marker.indent + 2) content = indent;
      if (indent >= content) item.push(dedent(line, content));
      else if (nested || interruptsParagraph(line) || BLANK.test(lines[i - 1]!)) break;
      else item.push(line.replace(/^[ \t]+/, ""));
      i++;
    }
    const blocks = parseBlocks(item, ctx, depth + 1);
    // 編輯器的 listItem 一定從段落開始。
    items.push({ type: "listItem", content: blocks[0]?.type === "paragraph" ? blocks : [paragraph([]), ...blocks] });

    let j = i;
    while (j < lines.length && BLANK.test(lines[j]!)) j++;
    const sibling: Marker | null = j < lines.length ? listMarker(lines[j]!) : null;
    if (!sibling || sibling.kind !== first.kind || sibling.indent >= 4) break;
    i = j;
    marker = sibling;
  }
  const ordered = first.kind === "." || first.kind === ")";
  return {
    node: ordered
      ? { type: "orderedList", attrs: { start: first.start }, content: items }
      : { type: "bulletList", content: items },
    next: i,
  };
}

function parseBlocks(lines: readonly string[], ctx: ParseContext, depth: number): JSONContent[] {
  const out: JSONContent[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (BLANK.test(line)) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence && !(fence[1]!.startsWith("~") && fence[2]!.includes("~"))) {
      const close = new RegExp(`^ {0,3}${fence[1]![0]}{${fence[1]!.length},}[ \\t]*$`);
      const indent = indentOf(line);
      const code: string[] = [];
      for (i++; i < lines.length && !close.test(lines[i]!); i++) code.push(dedent(lines[i]!, indent));
      i++;
      const language = /^[\w+#.-]{1,40}/.exec(fence[2]!)?.[0];
      const body = code.join("\n");
      out.push({
        type: "codeBlock",
        ...(language ? { attrs: { language } } : {}),
        ...(body ? { content: [{ type: "text", text: body }] } : {}),
      });
      continue;
    }

    const atx = ATX.exec(line);
    if (atx) {
      const source = (atx[2] ?? "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "").replace(/^[ \t]+|[ \t]+$/g, "");
      const wrap = heading(atx[1]!.length <= 2 ? 2 : 3);
      const blocks = inlineBlocks(source, ctx, wrap);
      out.push(...(blocks.length > 0 ? blocks : source === "" ? [wrap([])] : []));
      i++;
      continue;
    }

    if (RULE.test(line)) {
      out.push({ type: "horizontalRule" });
      i++;
      continue;
    }

    if (depth < MAX_NESTING && QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && !BLANK.test(lines[i]!)) {
        const current = lines[i]!;
        if (QUOTE.test(current)) inner.push(current.replace(/^ {0,3}> ?/, ""));
        else if (interruptsParagraph(current) || BLANK.test(inner[inner.length - 1] ?? "")) break;
        else inner.push(current);
        i++;
      }
      const blocks = parseBlocks(inner, ctx, depth + 1);
      out.push({ type: "blockquote", content: blocks.length > 0 ? blocks : [paragraph([])] });
      continue;
    }

    const marker = depth < MAX_NESTING ? listMarker(line) : null;
    if (marker) {
      const list = parseList(lines, i, marker, ctx, depth);
      out.push(list.node);
      i = list.next;
      continue;
    }

    const body = [line];
    let isHeading = false;
    for (i++; i < lines.length && !BLANK.test(lines[i]!); i++) {
      if (SETEXT.test(lines[i]!)) {
        isHeading = true;
        i++;
        break;
      }
      if (interruptsParagraph(lines[i]!)) break;
      body.push(lines[i]!);
    }
    out.push(...inlineBlocks(joinLines(body), ctx, isHeading ? heading(2) : paragraph));
  }
  return out;
}

/** Markdown → richtext 文件。規則見檔頭;任何輸入都有結果,不 throw。 */
export function markdownToRichtext(
  markdown: string,
  options: MarkdownToRichtextOptions = {},
): MarkdownToRichtextResult {
  const ctx: ParseContext = { origin: options.origin ?? null, dropped: [] };
  const lines = markdown.replace(/\r\n?/g, "\n").replaceAll("\u0000", "").split("\n");
  return { doc: { type: DOC_TYPE, content: parseBlocks(lines, ctx, 0) }, droppedLinks: ctx.dropped };
}

/**
 * Markdown 表格的分隔列(`|---|---|`)。richtext 沒有表格,讀進來只會變成一段豎線,所以工具的
 * schema 先問這個、退回並說清楚。程式碼區塊裡的不算。
 */
export function hasMarkdownTable(markdown: string): boolean {
  let fence: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== null) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = null;
      continue;
    }
    if (mark) fence = mark;
    else if (line.length < 2_000 && line.includes("|") && line.includes("--") && /^[ \t|:-]+$/.test(line)) return true;
  }
  return false;
}

// ───────────────────────────────────────────────────────────── 節點 → Markdown

interface Run {
  text: string;
  marks: ReadonlySet<MarkName>;
  href?: string;
  isBreak?: boolean;
}

/** 讀出來的連結:前台會畫的,加上站內路徑(匯入的舊資料會有;寫回去時補成完整網址)。 */
function readableHref(href: unknown): string | undefined {
  if (typeof href !== "string") return undefined;
  const value = href.trim();
  return resolveHref(value, null) ?? (value.startsWith("/") && !value.startsWith("//") ? value : undefined);
}

function toRuns(content: readonly JSONContent[] | undefined): Run[] {
  const runs: Run[] = [];
  for (const node of content ?? []) {
    if (node.type === "hardBreak") {
      runs.push({ text: "", marks: new Set(), isBreak: true });
      continue;
    }
    if (node.type !== "text" || !node.text) continue;
    const types = new Set((node.marks ?? []).map((mark) => mark.type as MarkName));
    const href = readableHref(node.marks?.find((mark) => mark.type === "link")?.attrs?.href);
    types.delete("link");
    const marks = new Set(settledMarks(types, types.has("code"), href));
    const flat = node.text.replace(/[ \t]*[\r\n]+[ \t]*/g, " ");
    const last = runs[runs.length - 1];
    const same = last && !last.isBreak && last.href === href && last.marks.size === marks.size && [...marks].every((mark) => last.marks.has(mark));
    if (same) runs[runs.length - 1] = { ...last, text: last.text + flat };
    else runs.push({ text: flat, marks, ...(href ? { href } : {}) });
  }
  // 換行夾在同一種標記中間時跟著算進去,`**第一行<br>第二行**` 才不會拆成兩段。
  return runs.map((run, i) => {
    const before = runs[i - 1];
    const after = runs[i + 1];
    if (!run.isBreak || !before || !after || before.isBreak || after.isBreak) return run;
    const href = before.href === after.href ? before.href : undefined;
    const marks = new Set([...before.marks].filter((mark) => mark !== "code" && after.marks.has(mark) && (mark !== "link" || href)));
    return { ...run, marks, ...(href ? { href } : {}) };
  });
}

function escapeText(value: string): string {
  return value.replace(/[\\*`[\]]|_|~|<(?=[A-Za-z/!?])|&(?=#?[A-Za-z0-9]+;)|!(?=\[)/g, (ch, at: number) => {
    const before = value[at - 1] ?? "";
    const after = value[at + 1] ?? "";
    if (ch === "_") return LATIN_WORD.test(before) && LATIN_WORD.test(after) ? ch : `\\${ch}`;
    // 旁邊是空白也要跳脫:頭尾的空白會移到標記外面,`~` 就貼到 `~~` 上了。
    if (ch === "~") return !isSpace(before) && !isSpace(after) && before !== "~" && after !== "~" ? ch : `\\${ch}`;
    return `\\${ch}`;
  });
}

function codeSpan(value: string): string {
  const longest = Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = /^[ `]|[ `]$/.test(value) && value.trim() !== "" ? " " : "";
  return `${fence}${pad}${value}${pad}${fence}`;
}

function destination(value: string): string {
  if (value !== "" && /^[^\s()<>\\]+$/.test(value)) return value;
  return `<${value.replace(/[<>\\\r\n]/g, (ch) => encodeURIComponent(ch))}>`;
}

const DELIMITER: Partial<Record<MarkName, string>> = { bold: "**", italic: "*", strike: "~~" };

/** 接在一起:兩邊的強調符號相鄰會被讀成一個,中間放一個會被丟掉的註解隔開。 */
function joinPieces(left: string, right: string, rightIsMark: boolean): string {
  // 結尾的 `!` 一定還沒跳脫(escapeText 只跳脫後面接著 `[` 的)。
  if (left.endsWith("!") && right.startsWith("[")) return `${left.slice(0, -1)}\\!${right}`;
  const edge = left.slice(-1);
  const escaped = /(?:^|[^\\])(?:\\\\)*\\[*~]$/.test(left);
  return rightIsMark && !escaped && (edge === "*" || edge === "~") && right.startsWith(edge)
    ? `${left}<!-- -->${right}`
    : left + right;
}

function inlineMarkdown(runs: readonly Run[], active: ReadonlySet<MarkName>): string {
  let out = "";
  for (let i = 0; i < runs.length; ) {
    const run = runs[i]!;
    let best: { mark: MarkName; end: number } | null = null;
    for (const mark of MARK_ORDER) {
      if (mark === "code" || active.has(mark) || !run.marks.has(mark)) continue;
      let end = i + 1;
      while (end < runs.length && runs[end]!.marks.has(mark) && (mark !== "link" || runs[end]!.href === run.href)) end++;
      if (!best || end > best.end) best = { mark, end };
    }
    if (!best) {
      out = joinPieces(out, run.isBreak ? "<br>" : run.marks.has("code") ? codeSpan(run.text) : escapeText(run.text), false);
      i++;
      continue;
    }
    const inner = inlineMarkdown(runs.slice(i, best.end), new Set([...active, best.mark]));
    if (best.mark === "link" && BLANK.test(inner)) {
      out += inner; // 只有空白的連結點不到,也看不到。
    } else if (best.mark === "link") {
      out = joinPieces(out, `[${inner}](${destination(run.href ?? "")})`, false);
    } else {
      // 空白放到符號外面:`** 粗 **` 不成立。
      const [, lead = "", core = "", tail = ""] = /^([ \t]*)([\s\S]*?)([ \t]*)$/.exec(inner) ?? [];
      const mark = DELIMITER[best.mark]!;
      out = core ? joinPieces(out + lead, `${mark}${core}${mark}`, true) + tail : out + inner;
    }
    i = best.end;
  }
  return out;
}

/** 段落開頭長得像別種區塊(`# `、`- `、`1. `、`>`、`---`)的字要跳脫。 */
function guardStart(line: string): string {
  if (/^(?:#{1,6}(?=[ \t]|$)|>|[-+](?=[ \t]|$)|-(?:[ \t]*-){2,}[ \t]*$)/.test(line)) return `\\${line}`;
  return line.replace(/^(\d{1,9})([.)])(?=[ \t]|$)/, "$1\\$2");
}

const isBlankRun = (run: Run): boolean => run.isBreak === true || BLANK.test(run.text);

function paragraphMarkdown(node: JSONContent): string {
  const runs = toRuns(node.content);
  if (runs.every(isBlankRun)) {
    return "<br>".repeat(runs.filter((run) => run.isBreak).length + 1);
  }
  return guardStart(inlineMarkdown(runs, new Set()).replace(/^[ \t]+|[ \t]+$/g, ""));
}

function indentLines(value: string, prefix: string): string {
  return value
    .split("\n")
    .map((line, i) => (i === 0 || line === "" ? line : prefix + line))
    .join("\n");
}

function listMarkdown(node: JSONContent, alternate: boolean): string {
  const ordered = node.type === "orderedList";
  const start = Number.isInteger(node.attrs?.start) && Number(node.attrs?.start) >= 0 ? Number(node.attrs?.start) : 1;
  return (node.content ?? [])
    .filter((item) => item.type === "listItem")
    .map((item, i) => {
      const marker = ordered ? `${start + i}${alternate ? ")" : "."} ` : alternate ? "* " : "- ";
      return marker + indentLines(blocksMarkdown(item.content, true) || "<br>", " ".repeat(marker.length));
    })
    .join("\n");
}

function blockMarkdown(node: JSONContent, alternate = false): string {
  switch (node.type) {
    case "paragraph":
      return paragraphMarkdown(node);
    case "heading": {
      const runs = toRuns(node.content);
      const inner = runs.every(isBlankRun) ? "" : inlineMarkdown(runs, new Set()).replace(/^[ \t]+|[ \t]+$/g, "");
      const marks = Number(node.attrs?.level) === 3 ? "###" : "##";
      return inner ? `${marks} ${inner.replace(/(^|[ \t])(#+)$/, "$1\\$2")}` : marks;
    }
    case "bulletList":
    case "orderedList":
      return listMarkdown(node, alternate);
    case "blockquote":
      return (blocksMarkdown(node.content) || "<br>")
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n");
    case "codeBlock": {
      const body = (node.content ?? [])
        .map((child) => (child.type === "hardBreak" ? "\n" : (child.text ?? "")))
        .join("")
        .replace(/\r\n?/g, "\n");
      const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((run) => run.length));
      const fence = "`".repeat(longest + 1);
      const language = /^[\w+#.-]{1,40}$/.test(String(node.attrs?.language ?? "")) ? String(node.attrs?.language) : "";
      return body ? `${fence}${language}\n${body}\n${fence}` : `${fence}${language}\n${fence}`;
    }
    case "horizontalRule":
      return "---";
    case "image": {
      const alt = typeof node.attrs?.alt === "string" ? node.attrs.alt.replace(/\s+/g, " ").trim() : "";
      const title = typeof node.attrs?.title === "string" ? node.attrs.title.replace(/\s+/g, " ").trim() : "";
      const src = typeof node.attrs?.src === "string" ? node.attrs.src : "";
      const label = title ? ` "${title.replace(/["\\]/g, "\\$&")}"` : "";
      return `![${escapeText(alt)}](${destination(richtextImageSrc(src) ?? src)}${label})`;
    }
    default:
      return "";
  }
}

function blocksMarkdown(nodes: readonly JSONContent[] | undefined, inItem = false): string {
  let out = "";
  let previous: JSONContent | null = null;
  let alternate = false;
  for (const node of nodes ?? []) {
    // 相鄰的兩個同類清單換一種符號,不然會併成一個。
    alternate = previous?.type === node.type ? !alternate : false;
    const piece = blockMarkdown(node, alternate);
    if (piece === "") continue;
    // 清單項目的字下面直接接下一層清單,不空行(省字,也是大家的寫法)。
    const tight =
      inItem &&
      previous?.type === "paragraph" &&
      (node.type === "bulletList" || (node.type === "orderedList" && piece.startsWith("1.")));
    out += out === "" ? piece : `${tight ? "\n" : "\n\n"}${piece}`;
    previous = node;
  }
  return out;
}

/** richtext 的值(文件、舊的純字串、沒有值)→ Markdown。 */
export function richtextToMarkdown(value: unknown): string {
  return blocksMarkdown(toDoc(value).content);
}

/** 每個最上層區塊各自的 Markdown;位置就是 edit_text 認得的 index。 */
export function richtextBlocksToMarkdown(value: unknown): string[] {
  return (toDoc(value).content ?? []).map((node) => blockMarkdown(node));
}
