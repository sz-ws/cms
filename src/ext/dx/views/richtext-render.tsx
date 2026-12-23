import { Fragment, type ReactNode } from "react";
import type { JSONContent } from "@tiptap/core";
import { toDoc, isEmptyDoc, richtextImageSrc } from "../fields/richtext-schema";
import { buildSrcSet } from "@/lib/image-variants";
// 只要型別:這支渲染是純的,客戶站的 client component 也可能用它,不能把 storage 拉進來。
import type { MediaDims } from "./media-dims";

// C.5b §3: SAFE public rendering of richtext Tiptap JSON.
//
// Security posture (Phase E reviewed): we do NOT use dangerouslySetInnerHTML and
// do NOT ship an HTML string at all. Instead we walk the Tiptap JSON and emit
// React elements for a CLOSED allowlist of node/mark types that matches
// richtext-extensions.ts. Any unknown node type is dropped; any unknown mark is
// ignored. Text content is rendered as plain React text (auto-escaped by React),
// so no markup can be injected via the stored JSON.
//
// Links: http(s)/mailto and site-relative paths ("/blog/x") are honoured;
// anything else (javascript:, data:, "//host", "/\host") is rendered as plain
// text with no href. Links that leave the site get a forced rel/target; links
// inside it (relative, or on one of the site's own origins) are ordinary links.
// Images: src must resolve to our own /api/files/<key> path — any other
// src is dropped (no arbitrary remote/tracking images, no data: URIs).

const ALLOWED_LINK_PROTO = /^(https?:|mailto:)/i;
const FILES_PREFIX = "/api/files/";
const ALLOWED_IMG_SRC = /^\/api\/files\/[^\s"'<>]+$/;

const EXTERNAL_LINK = { rel: "noopener noreferrer nofollow", target: "_blank" } as const;

type Mark = { type?: string; attrs?: Record<string, unknown> };

/**
 * "/path" on this site. Browsers drop tabs and newlines from an href and read
 * "\\" as "/", so either one could turn "/x" into "//host"; both are refused
 * anywhere in the value, along with other control characters and spaces.
 */
function isSitePathHref(href: string): boolean {
  return href.startsWith("/") && !href.startsWith("//") && !/[\s\\\u0000-\u001f\u007f]/.test(href);
}

/** The href to print and whether it stays on this site; null when it is unsafe. */
function safeLink(href: unknown, origins: readonly string[]): { href: string; internal: boolean } | null {
  if (typeof href !== "string") return null;
  const trimmed = href.trim();
  if (isSitePathHref(trimmed)) return { href: trimmed, internal: true };
  if (!ALLOWED_LINK_PROTO.test(trimmed)) return null;
  try {
    return { href: trimmed, internal: origins.includes(new URL(trimmed).origin) };
  } catch {
    return { href: trimmed, internal: false };
  }
}

export interface RichtextRenderOptions {
  /** This site's own origins (lib/site-origins.ts `siteOrigins()`); links to them are ordinary links. */
  origins?: readonly string[];
  /** Native sizes and library alt text by storage key (media-dims.ts). */
  dims?: MediaDims;
}

/** Wrap a text run in its allowed marks (bold/italic/strike/code/link). */
function applyMarks(text: string, marks: Mark[] | undefined, keyBase: string, opts: RichtextRenderOptions): ReactNode {
  if (!marks || marks.length === 0) return text;
  return marks.reduce<ReactNode>((acc, mark, i) => {
    const k = `${keyBase}-m${i}`;
    switch (mark.type) {
      case "bold":
        return <strong key={k}>{acc}</strong>;
      case "italic":
        return <em key={k}>{acc}</em>;
      case "strike":
        return <s key={k}>{acc}</s>;
      case "code":
        return <code key={k}>{acc}</code>;
      case "link": {
        const link = safeLink(mark.attrs?.href, opts.origins ?? []);
        if (!link) return acc; // unsafe href → plain text, no anchor
        return (
          <a key={k} href={link.href} {...(link.internal ? {} : EXTERNAL_LINK)}>
            {acc}
          </a>
        );
      }
      default:
        return acc; // unknown mark → ignored
    }
  }, text);
}

function renderInline(nodes: JSONContent[] | undefined, keyBase: string, opts: RichtextRenderOptions): ReactNode {
  if (!nodes) return null;
  return nodes.map((node, i) => {
    const k = `${keyBase}-i${i}`;
    if (node.type === "text") {
      return (
        <Fragment key={k}>{applyMarks(node.text ?? "", node.marks as Mark[], k, opts)}</Fragment>
      );
    }
    if (node.type === "hardBreak") return <br key={k} />;
    return null; // only text/hardBreak are valid inline nodes
  });
}

function renderBlock(node: JSONContent, key: string, opts: RichtextRenderOptions): ReactNode {
  switch (node.type) {
    case "paragraph":
      return <p key={key}>{renderInline(node.content, key, opts)}</p>;
    case "heading": {
      const level = Number(node.attrs?.level);
      const inner = renderInline(node.content, key, opts);
      // Only h2/h3 exist in our schema (h1 is the page title).
      return level === 3 ? <h3 key={key}>{inner}</h3> : <h2 key={key}>{inner}</h2>;
    }
    case "bulletList":
      return <ul key={key}>{renderList(node.content, key, opts)}</ul>;
    case "orderedList":
      return <ol key={key}>{renderList(node.content, key, opts)}</ol>;
    case "blockquote":
      return <blockquote key={key}>{renderNodes(node.content, key, opts)}</blockquote>;
    case "codeBlock":
      return (
        <pre key={key}>
          <code>{renderInline(node.content, key, opts)}</code>
        </pre>
      );
    case "horizontalRule":
      return <hr key={key} />;
    case "image": {
      // 1.69.1 之前存進來的文件可能只有 media key 或完整網址;認得出來就照畫。
      const src = richtextImageSrc(node.attrs?.src) ?? node.attrs?.src;
      // Phase E §12: belt-and-suspenders — don't rely solely on the
      // downstream /api/files/<key> route to reject traversal; refuse any
      // src containing ".." here too, even though ALLOWED_IMG_SRC's
      // no-slash-after-prefix shape already makes a traversal segment hard
      // to construct.
      if (
        typeof src !== "string" ||
        !ALLOWED_IMG_SRC.test(src) ||
        src.includes("..")
      )
        return null;
      const own = typeof node.attrs?.alt === "string" ? node.attrs.alt : "";
      // srcSet 為 undefined(gif/svg 等不可轉換型別)時整個屬性不輸出。width/height 來自檔案的
      // metadata(呼叫端查好給 dims),瀏覽器先留好位置,圖到了文字不會往下跳;查不到就不放。
      const imageKey = src.slice(FILES_PREFIX.length);
      const srcSet = buildSrcSet(imageKey, 640);
      const dims = opts.dims?.get(imageKey);
      const sized = dims?.width !== undefined && dims.height !== undefined;
      // 這張圖自己沒寫替代文字:用媒體庫的。
      const alt = own.trim() ? own : (dims?.alt ?? own);
      return (
        // eslint-disable-next-line @next/next/no-img-element -- dynamic storage-key source resolved to /api/files/<key>.
        <img
          key={key}
          src={src}
          {...(srcSet ? { srcSet, sizes: "(max-width: 672px) 100vw, 640px" } : {})}
          {...(sized ? { width: dims.width, height: dims.height } : {})}
          alt={alt}
          loading="lazy"
          decoding="async"
          className={sized ? "h-auto max-w-full rounded" : "max-w-full rounded"}
        />
      );
    }
    default:
      return null; // unknown block type → dropped
  }
}

function renderList(items: JSONContent[] | undefined, keyBase: string, opts: RichtextRenderOptions): ReactNode {
  if (!items) return null;
  return items.map((item, i) => {
    const k = `${keyBase}-li${i}`;
    if (item.type !== "listItem") return null;
    return <li key={k}>{renderNodes(item.content, k, opts)}</li>;
  });
}

function renderNodes(nodes: JSONContent[] | undefined, keyBase: string, opts: RichtextRenderOptions): ReactNode {
  if (!nodes) return null;
  return nodes.map((node, i) => renderBlock(node, `${keyBase}-b${i}`, opts));
}

/**
 * Render a richtext value (Tiptap doc, legacy string, or undefined) to safe
 * React elements. Returns null for empty content so callers can skip the field.
 * `dims` also supplies library alt text for pictures that carry none of their own.
 */
export function renderRichtext(value: unknown, opts: RichtextRenderOptions = {}): ReactNode {
  const doc = toDoc(value);
  if (isEmptyDoc(doc)) return null;
  return renderNodes(doc.content, "rt", opts);
}

// richtextToPlainText lives in ../fields/richtext-schema (JSX-free) so non-React
// callers can use it without pulling this renderer in. Re-exported for callers
// that already import from this module.
export { richtextToPlainText } from "../fields/richtext-schema";
