import { MEDIA_UPLOAD_MAX_BYTES } from "@/lib/media-upload";
import { isMediaKey } from "../media-key";

// 內文編輯器用的上傳(POST /api/media/upload):一個檔案,或一個要由站台去抓的網址。
// 失敗不 throw,回一個說得出原因的代碼(每個代碼在字典裡有一句話)。

export type ImageSource = { file: File } | { url: string };

export type ImageUploadFailure =
  /** 不是前台畫得出來的圖片格式(HEIC、SVG、PDF…)。 */
  | "unsupported"
  | "too_large"
  /** 一次貼太多張。 */
  | "too_many"
  /** 圖片只存在原本那個 App 或分頁裡(file:、blob:),或那個網址不給抓。 */
  | "unreachable"
  | "rate_limited"
  | "expired"
  | "forbidden"
  | "network"
  | "failed";

export type UploadedImage = { src: string } | { failure: ImageUploadFailure };

/** 編輯器收的格式 → 副檔名(媒體庫用副檔名認圖片)。 */
const EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
};

export function isUploadableImage(file: Pick<File, "type">): boolean {
  return Object.prototype.hasOwnProperty.call(EXTENSIONS, file.type.toLowerCase());
}

/** `data:image/…;base64,…` → 檔案;不是收得下的圖片就是 null。 */
export function dataUrlToFile(url: string): File | null {
  const match = /^data:([a-z]+\/[a-z0-9.+-]+)(?:;[^,;]*)*;base64,/i.exec(url);
  const type = match?.[1]?.toLowerCase();
  if (!match || !type || !isUploadableImage({ type })) return null;
  try {
    const binary = atob(url.slice(match[0].length).replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new File([bytes], `image.${EXTENSIONS[type]}`, { type });
  } catch {
    return null;
  }
}

/** API 的回應 → 結果。 */
export function readUploadResponse(status: number, body: unknown): UploadedImage {
  if (status >= 200 && status < 300) {
    const key = (body as { key?: unknown } | null)?.key;
    return typeof key === "string" && isMediaKey(key) ? { src: `/api/files/${key}` } : { failure: "failed" };
  }
  const code = (body as { error?: unknown } | null)?.error;
  if (code === "not_an_image") return { failure: "unsupported" };
  if (code === "url_not_allowed" || code === "fetch_failed" || code === "timeout") return { failure: "unreachable" };
  if (status === 413) return { failure: "too_large" };
  if (status === 429) return { failure: "rate_limited" };
  if (status === 401) return { failure: "expired" };
  if (status === 403) return { failure: "forbidden" };
  return { failure: "failed" };
}

/** 送出的表單;連送都不必送的(格式、大小、抓不到的位址)直接回失敗。 */
export function uploadForm(source: ImageSource): FormData | { failure: ImageUploadFailure } {
  const form = new FormData();
  if ("url" in source && /^https?:\/\//i.test(source.url)) {
    form.append("url", source.url);
    return form;
  }
  const file = "file" in source ? source.file : dataUrlToFile(source.url);
  if (!file) return { failure: "url" in source && source.url.startsWith("data:") ? "unsupported" : "unreachable" };
  if (!isUploadableImage(file)) return { failure: "unsupported" };
  if (file.size > MEDIA_UPLOAD_MAX_BYTES) return { failure: "too_large" };
  form.append("file", file, /\.(png|jpe?g|gif|webp|avif)$/i.test(file.name) ? file.name : `image.${EXTENSIONS[file.type.toLowerCase()]}`);
  return form;
}

/** 上傳一張。`onProgress` 收 0–1;用 XMLHttpRequest 是因為 fetch 說不出上傳了多少。 */
export function uploadImage(source: ImageSource, onProgress: (fraction: number) => void): Promise<UploadedImage> {
  const form = uploadForm(source);
  if (!(form instanceof FormData)) return Promise.resolve(form);
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/media/upload");
    xhr.responseType = "json";
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => resolve(readUploadResponse(xhr.status, xhr.response));
    xhr.onerror = () => resolve({ failure: "network" });
    xhr.onabort = () => resolve({ failure: "network" });
    xhr.send(form);
  });
}
