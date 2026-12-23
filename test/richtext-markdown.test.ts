import { describe, expect, it } from "vitest";
import type { JSONContent } from "@tiptap/core";
import {
  hasMarkdownTable,
  markdownToRichtext,
  richtextBlocksToMarkdown,
  richtextToMarkdown,
} from "../src/ext/dx/fields/richtext-markdown";
import { isValidRichtextDoc } from "../src/ext/dx/fields/richtext-schema";

const parse = (md: string, origin?: string) => markdownToRichtext(md, { origin }).doc.content ?? [];
const t = (text: string, ...marks: string[]): JSONContent => ({
  type: "text",
  ...(marks.length ? { marks: marks.map((type) => ({ type })) } : {}),
  text,
});
const link = (text: string, href: string): JSONContent => ({ type: "text", marks: [{ type: "link", attrs: { href } }], text });
const p = (...content: JSONContent[]): JSONContent => (content.length ? { type: "paragraph", content } : { type: "paragraph" });
const doc = (...content: JSONContent[]): JSONContent => ({ type: "doc", content });
const li = (...content: JSONContent[]): JSONContent => ({ type: "listItem", content });

/**
 * 「畫出來一樣」的比法:逐字比字與標記。空白上的標記看不出來(不比),段落頭尾的空白不會畫(去掉),
 * 清單沒寫 start 就是 1。跟轉換器各寫各的,轉換器的 bug 才不會在這裡被同一個假設蓋過去。
 */
function canonical(node: JSONContent): unknown {
  if (node.type === "codeBlock") {
    return { type: "codeBlock", language: node.attrs?.language ?? null, text: (node.content ?? []).map((c) => c.text ?? "").join("") };
  }
  if (node.type === "paragraph" || node.type === "heading") {
    const chars: [string, string][] = [];
    for (const child of node.content ?? []) {
      if (child.type === "hardBreak") {
        chars.push(["\n", ""]);
        continue;
      }
      const marks = (child.marks ?? []).map((m) => (m.type === "link" ? `link:${m.attrs?.href}` : m.type)).sort().join(",");
      for (const ch of child.text ?? "") chars.push([ch, ch === " " ? "" : marks]);
    }
    while (chars[0]?.[0] === " ") chars.shift();
    while (chars[chars.length - 1]?.[0] === " ") chars.pop();
    // 只有空白與換行的一段:換行之間的空白不會畫。
    const drawn = chars.some(([ch]) => ch !== " " && ch !== "\n") ? chars : chars.filter(([ch]) => ch === "\n");
    return { type: node.type, level: node.type === "heading" ? node.attrs?.level : undefined, chars: drawn };
  }
  if (node.type === "image") return { type: "image", src: node.attrs?.src, alt: node.attrs?.alt ?? "", title: node.attrs?.title ?? "" };
  return {
    type: node.type,
    ...(node.type === "orderedList" ? { start: node.attrs?.start ?? 1 } : {}),
    content: (node.content ?? []).map(canonical),
  };
}

function expectRoundTrip(source: JSONContent) {
  const markdown = richtextToMarkdown(source);
  const back = markdownToRichtext(markdown).doc;
  expect(canonical(back), markdown).toEqual(canonical(source));
  expect(isValidRichtextDoc(back)).toBe(true);
}

describe("Markdown → richtext", () => {
  it("reads every allowed block", () => {
    const blocks = parse(
      "# Top\n\n## Second\n\n### Third\n\n- a\n  - b\n- c\n\n3. x\n4. y\n\n> quoted\n> more\n\n```ts\nconst a = 1;\n\n```\n\n---\n\n![A cat](/api/files/core/2026/10/cat.png)",
    );
    expect(blocks.map((b) => b.type)).toEqual([
      "heading", "heading", "heading", "bulletList", "orderedList", "blockquote", "codeBlock", "horizontalRule", "image",
    ]);
    expect(blocks.slice(0, 3).map((b) => b.attrs?.level)).toEqual([2, 2, 3]);
    expect(blocks[3]!.content![0]!.content!.map((b) => b.type)).toEqual(["paragraph", "bulletList"]);
    expect(blocks[4]!.attrs).toEqual({ start: 3 });
    expect(blocks[6]).toEqual({ type: "codeBlock", attrs: { language: "ts" }, content: [t("const a = 1;\n")] });
    expect(blocks[8]!.attrs).toEqual({ src: "/api/files/core/2026/10/cat.png", alt: "A cat" });
  });

  it("reads every allowed mark, including next to Chinese punctuation", () => {
    expect(parse("a **b** *c* ~~d~~ `e*` [f](https://x.test/a_(b))")).toEqual([
      p(t("a "), t("b", "bold"), t(" "), t("c", "italic"), t(" "), t("d", "strike"), t(" "), t("e*", "code"), t(" "), link("f", "https://x.test/a_(b)")),
    ]);
    expect(parse("請看**「重點」**文字")).toEqual([p(t("請看"), t("「重點」", "bold"), t("文字"))]);
    expect(parse("***both***")).toEqual([p(t("both", "bold", "italic"))]);
    expect(parse("snake_case_name and 2 * 3 * 4")).toEqual([p(t("snake_case_name and 2 * 3 * 4"))]);
  });

  it("drops raw HTML but keeps its words; script and style go entirely", () => {
    expect(parse('<div onclick="x()">Hi <b>there</b></div><!-- note -->')).toEqual([p(t("Hi there"))]);
    expect(parse("a<script>alert(1)</script>b <style>p{}</style>c")).toEqual([p(t("ab c"))]);
    expect(parse("<iframe src=https://x.test></iframe>")).toEqual([]);
    expect(parse("1 < 2 && 3 > 2")).toEqual([p(t("1 < 2 && 3 > 2"))]);
    expect(JSON.stringify(parse("<img src=x onerror=alert(1)>text"))).not.toContain("onerror");
  });

  it("keeps only http(s) and mailto links; the words of any other link stay", () => {
    const { doc: out, droppedLinks } = markdownToRichtext(
      "[a](javascript:alert(1)) [b](data:text/html,x) [c](//evil.test) [d](JaVaScRiPt:x) [e](mailto:a@x.test) [f](/about) <https://ok.test/>",
    );
    expect(out.content).toEqual([
      p(t("a b c d "), link("e", "mailto:a@x.test"), t(" f "), link("https://ok.test/", "https://ok.test/")),
    ]);
    expect(droppedLinks).toEqual(["javascript:alert(1)", "data:text/html,x", "//evil.test", "JaVaScRiPt:x", "/about"]);
  });

  it("completes a link to a page of this site when the site address is known", () => {
    expect(parse("[f](/about?x=1#y)", "https://site.test")).toEqual([p(link("f", "https://site.test/about?x=1#y"))]);
  });

  it("puts an image written inside a sentence on its own", () => {
    expect(parse("before ![x](core/2026/10/a.png) after")).toEqual([
      p(t("before")),
      { type: "image", attrs: { src: "/api/files/core/2026/10/a.png", alt: "x" } },
      p(t("after")),
    ]);
  });

  it("a line break inside a paragraph is a space, none between Chinese characters, and two spaces or a backslash break the line", () => {
    expect(parse("one\ntwo")).toEqual([p(t("one two"))]);
    expect(parse("第一行\n第二行")).toEqual([p(t("第一行第二行"))]);
    expect(parse("one  \ntwo\\\nthree")).toEqual([p(t("one"), { type: "hardBreak" }, t("two"), { type: "hardBreak" }, t("three"))]);
  });

  it("reads list styles models commonly write", () => {
    // `1. ` 底下只縮兩格。
    const [list] = parse("1. a\n  - b\n  - c\n2. d");
    expect(list!.content).toHaveLength(2);
    expect(list!.content![0]!.content![1]!.content).toHaveLength(2);
    // 項目之間空行。
    expect(parse("- a\n\n- b\n\n  more")[0]!.content).toHaveLength(2);
    expect(parse("text\n- a\n- b").map((b) => b.type)).toEqual(["paragraph", "bulletList"]);
    expect(parse("In\n2026. a year").map((b) => b.type)).toEqual(["paragraph"]);
  });

  it("notices a table, which the editor does not have", () => {
    expect(hasMarkdownTable("| a | b |\n|---|:-:|\n| 1 | 2 |")).toBe(true);
    expect(hasMarkdownTable("```\n|---|---|\n```\n\n---\n\na | b")).toBe(false);
  });

  it("takes any input without throwing and always yields a valid document", () => {
    const nasty = ["*".repeat(3000), "[".repeat(3000), "`".repeat(500) + "a", "> ".repeat(300) + "x", "- ".repeat(300) + "x", "<!--".repeat(500), "![](", "[a](<", "\\", "&#0;&#xD800;", "a](b)", "~~~", "* * *\n***\n- - -"];
    for (const md of nasty) expect(isValidRichtextDoc(markdownToRichtext(md).doc), md.slice(0, 20)).toBe(true);
  });

  it("stays fast on input built to be slow", () => {
    const started = Date.now();
    for (const md of ["*a_ ".repeat(20_000), "[a](".repeat(20_000), "<a ".repeat(20_000), "`a``b".repeat(15_000), "**a*".repeat(20_000)]) markdownToRichtext(md);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("richtext → Markdown", () => {
  it("writes what a person would write", () => {
    const source = doc(
      { type: "heading", attrs: { level: 2 }, content: [t("Hello")] },
      p(t("A "), t("bold", "bold"), t(" word and "), link("a link", "https://x.test/")),
      { type: "bulletList", content: [li(p(t("one")), { type: "bulletList", content: [li(p(t("deep")))] }), li(p(t("two")))] },
    );
    expect(richtextToMarkdown(source)).toBe("## Hello\n\nA **bold** word and [a link](https://x.test/)\n\n- one\n  - deep\n- two");
  });

  it("numbers blocks the way edit_text does", () => {
    const source = doc(p(t("a")), { type: "horizontalRule" }, p(), p(t("b")));
    expect(richtextBlocksToMarkdown(source)).toEqual(["a", "---", "<br>", "b"]);
    expect(richtextBlocksToMarkdown("old plain text\n\nsecond")).toEqual(["old plain text", "second"]);
    expect(richtextToMarkdown(undefined)).toBe("");
  });

  it("leaves out a stored link that the site would not draw", () => {
    expect(richtextToMarkdown(doc(p(link("x", "javascript:alert(1)"))))).toBe("x");
  });

  it("round-trips text that looks like Markdown", () => {
    for (const line of [
      "# not a heading", "- not a list", "+ x", "1. not a list", "12) x", "> x", "---", "- - -", "***", "___", "```", "~~~", "~~x~~", "a*b*c", "_x_",
      "[x](y)", "![x](y)", "![x]", "`x`", "\\", "a\\", "\\*", "<b>x</b>", "<!-- x -->", "&amp; &#65; & <3", "<https://x.test>", "10~20", "~", "#", "=====",
      "|---|---|", "snake_case _x", "a  b", "ends with !",
    ]) {
      expectRoundTrip(doc(p(t(line))));
      expectRoundTrip(doc({ type: "heading", attrs: { level: 3 }, content: [t(line)] }));
      expectRoundTrip(doc({ type: "bulletList", content: [li(p(t(line)))] }));
      expectRoundTrip(doc({ type: "blockquote", content: [p(t(line)), p(t(line, "bold"))] }));
    }
    expectRoundTrip(doc(p(t("wow!"), link("x", "https://x.test/"))));
  });
});

// ── 隨機文件 ────────────────────────────────────────────────────────────────

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function randomDoc(seed: number): JSONContent {
  const rnd = mulberry32(seed);
  const int = (n: number) => Math.floor(rnd() * n);
  const pick = <T,>(items: readonly T[]): T => items[int(items.length)]!;
  const pieces = ["a", "word", "中文", "「引」", "。", " ", " ", "*", "**", "_", "~", "~~", "`", "``", "[", "]", "(", ")", "!", "\\", "<", ">", "<b>", "&", "&amp;", "#", "-", "+", "1.", "2)", "|", "\"", ":", "/", "　", "é", "0"];
  const words = () => Array.from({ length: 1 + int(5) }, () => pick(pieces)).join("");
  const inline = (): JSONContent[] => {
    const out: JSONContent[] = [];
    for (let n = int(6); n > 0; n--) {
      if (rnd() < 0.12) {
        out.push({ type: "hardBreak" });
        continue;
      }
      const marks: { type: string; attrs?: Record<string, unknown> }[] = [];
      if (rnd() < 0.12) marks.push({ type: "code" });
      else {
        if (rnd() < 0.2) marks.push({ type: "link", attrs: { href: pick(["https://x.test/a", "https://x.test/(b)?c=1&d=_e_", "mailto:a@x.test", "https://x.test/中 文"]) } });
        for (const type of ["bold", "italic", "strike"]) if (rnd() < 0.3) marks.push({ type });
      }
      out.push({ type: "text", ...(marks.length ? { marks } : {}), text: words() });
    }
    return out;
  };
  const para = () => p(...inline());
  const block = (depth: number): JSONContent => {
    const kind = int(depth > 2 ? 5 : 9);
    switch (kind) {
      case 0:
      case 1:
        return para();
      case 2: {
        const content = inline().filter((n) => n.type === "text");
        return { type: "heading", attrs: { level: pick([2, 3]) }, ...(content.length ? { content } : {}) };
      }
      case 3:
        return { type: "image", attrs: { src: "/api/files/core/2026/10/a.png", alt: rnd() < 0.3 ? "" : words().replace(/　/g, "x").trim().replace(/ +/g, " "), ...(rnd() < 0.3 ? { title: 'say "hi" \\ there' } : {}) } };
      case 4:
        return rnd() < 0.5
          ? { type: "horizontalRule" }
          : { type: "codeBlock", ...(rnd() < 0.5 ? { attrs: { language: "js" } } : {}), content: [t(pick(["x = 1\n\n  y", "```\nin\n```", "- a\n> b", "\n\n", "\ttab"]))] };
      case 5:
      case 6:
        return { type: "bulletList", content: items(depth) };
      case 7:
        return { type: "orderedList", attrs: { start: pick([1, 1, 0, 3, 10]) }, content: items(depth) };
      default:
        return { type: "blockquote", content: Array.from({ length: 1 + int(3) }, () => block(depth + 1)) };
    }
  };
  const items = (depth: number) => Array.from({ length: 1 + int(3) }, () => li(para(), ...Array.from({ length: int(3) }, () => block(depth + 1))));
  return doc(...Array.from({ length: 1 + int(5) }, () => block(0)));
}

describe("round trip of random documents", () => {
  it("markdownToRichtext(richtextToMarkdown(doc)) draws the same document", () => {
    for (let seed = 1; seed <= 3_000; seed++) {
      const source = randomDoc(seed);
      const markdown = richtextToMarkdown(source);
      const back = markdownToRichtext(markdown).doc;
      const same = JSON.stringify(canonical(back)) === JSON.stringify(canonical(source));
      if (!same) expect(canonical(back), `seed ${seed}\n${markdown}`).toEqual(canonical(source));
    }
  });

  it("each block converts on its own to the same thing it is inside the document", () => {
    for (let seed = 1; seed <= 500; seed++) {
      const source = randomDoc(seed);
      richtextBlocksToMarkdown(source).forEach((markdown, i) => {
        expect(markdownToRichtext(markdown).doc.content!.map(canonical), `seed ${seed}`).toEqual([canonical(source.content![i]!)]);
      });
    }
  });
});
