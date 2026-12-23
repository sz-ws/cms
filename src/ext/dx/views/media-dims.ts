import { headFile } from "@/lib/storage";
import type { DeclarativeField, DeclarativeLeafField } from "../manifest";
import type { JSONContent } from "@tiptap/core";
import { richtextImageSrc, toDoc } from "../fields/richtext-schema";
import { isMediaKey } from "../media-key";

// 公開 DetailView 的圖片原生尺寸與替代文字查詢(兩者都在 R2 的 metadata,一次 head 就有)。
//
// 為什麼需要這一層:render 端手上只有一個 storage key(欄位值就是字串),尺寸
// 住在 R2 的 customMetadata。要在 <img> 上寫出 width/height 免 CLS,就得先問一次
// R2。這裡把「一頁會用到的所有 media key」收齊,一次平行 head 完,而不是每個
// <img> 各問一次。
//
// 成本:每張圖一次 R2 head(只讀 metadata,不計輸出流量),與 DetailView 既有的
// relation 解析同一批 await。
//
// richtext 內嵌圖也查(2.0 起頁面算一次就整頁存起來,這些 head 是每次內容更新一次,不是每個訪客
// 一次)。使用者想插幾張就幾張,所以有上限:一頁最多查 RICHTEXT_IMAGES_MAX 張,後面的只是少了
// 尺寸與媒體庫的替代文字。

/** 一頁最多替幾張內嵌圖查尺寸。 */
export const RICHTEXT_IMAGES_MAX = 40;

export interface Dims {
  width?: number;
  height?: number;
  /** 媒體庫裡的替代文字。 */
  alt?: string;
}

/** key → 原生尺寸與替代文字。兩樣都查不到的 key 不會出現在 map 裡。 */
export type MediaDims = ReadonlyMap<string, Dims>;

/** 空 map 常數,省掉呼叫端到處寫 `new Map()`。 */
export const NO_MEDIA_DIMS: MediaDims = new Map();

const FILES_PREFIX = "/api/files/";

/** 內文裡的圖,照出現的順序;src 的認法同 renderer(richtextImageSrc)。 */
function collectRichtext(value: unknown, out: Set<string>): void {
  let left = RICHTEXT_IMAGES_MAX;
  const walk = (node: JSONContent): void => {
    if (left <= 0) return;
    if (node.type === "image") {
      const src = richtextImageSrc(node.attrs?.src);
      if (src !== null) {
        out.add(src.slice(FILES_PREFIX.length));
        left--;
      }
    }
    if (Array.isArray(node.content)) node.content.forEach(walk);
  };
  walk(toDoc(value));
}

/** 值是合法 media key 就收進 set。 */
function collectValue(value: unknown, out: Set<string>): void {
  if (typeof value !== "string" || value.length === 0) return;
  if (!isMediaKey(value)) return;
  out.add(value);
}

function collectLeaves(
  fields: readonly DeclarativeLeafField[],
  data: Record<string, unknown>,
  out: Set<string>,
): void {
  for (const f of fields) {
    if (f.type === "media") collectValue(data[f.key], out);
    if (f.type === "gallery") collectGallery(data[f.key], out);
    if (f.type === "richtext") collectRichtext(data[f.key], out);
  }
}

/** 1.66.0:gallery 的每一張。 */
function collectGallery(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) for (const el of value) collectValue(el, out);
}

function asObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function asObjectArray(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v)
    ? v.filter(
        (el): el is Record<string, unknown> =>
          el !== null && typeof el === "object" && !Array.isArray(el),
      )
    : [];
}

/**
 * 從欄位定義 + 一筆 entry 資料收集所有 media key。
 * 涵蓋頂層 media / gallery / richtext(內嵌圖)欄與 group / repeater / blocks 的 leaf 子欄
 * ——— 也就是 structural-render 會真的 render 出 <img> 的每一處。
 */
export function collectMediaKeys(
  fields: readonly DeclarativeField[],
  data: Record<string, unknown>,
): string[] {
  const out = new Set<string>();
  for (const f of fields) {
    if (f.type === "media") {
      collectValue(data[f.key], out);
      continue;
    }
    if (f.type === "gallery") {
      collectGallery(data[f.key], out);
      continue;
    }
    if (f.type === "richtext") {
      collectRichtext(data[f.key], out);
      continue;
    }
    if (f.type === "group") {
      collectLeaves(f.fields ?? [], asObject(data[f.key]), out);
      continue;
    }
    if (f.type === "repeater") {
      for (const row of asObjectArray(data[f.key])) {
        collectLeaves(f.fields ?? [], row, out);
      }
      continue;
    }
    if (f.type === "blocks") {
      const byName = new Map((f.blocks ?? []).map((b) => [b.name, b]));
      for (const item of asObjectArray(data[f.key])) {
        const name = typeof item["block"] === "string" ? item["block"] : "";
        const def = byName.get(name);
        if (def) collectLeaves(def.fields, item, out);
      }
    }
  }
  return [...out];
}

/**
 * 平行查一組 key 的原生尺寸與替代文字。
 *
 * 單一 key 查失敗(檔案被刪、R2 短暫錯誤)只是少了這些屬性,不該讓整個
 * 公開頁掛掉 —— 所以每個查詢各自 catch,結果就是那個 key 不進 map。
 */
export async function loadMediaDims(keys: readonly string[]): Promise<MediaDims> {
  if (keys.length === 0) return NO_MEDIA_DIMS;
  const entries = await Promise.all(
    keys.map(async (key): Promise<[string, Dims] | null> => {
      try {
        const file = await headFile(key);
        if (!file) return null;
        const info: Dims = {
          ...(file.width !== undefined && file.height !== undefined ? { width: file.width, height: file.height } : {}),
          ...(file.alt ? { alt: file.alt } : {}),
        };
        return Object.keys(info).length > 0 ? [key, info] : null;
      } catch {
        return null;
      }
    }),
  );
  return new Map(entries.filter((e): e is [string, Dims] => e !== null));
}
