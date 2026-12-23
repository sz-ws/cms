import { authErrorResponse } from "@/lib/auth";
import { requireMediaAccess } from "@/lib/access-api";
import { assertSameOrigin, originErrorResponse } from "@/lib/security";
import { hitRateLimit } from "@/lib/rate-limit";
import { MEDIA_UPLOAD_MAX_BYTES, saveMediaUpload } from "@/lib/media-upload";
import { fetchRemoteImage, ImageSourceError } from "@/lib/remote-image";
import { createServices } from "@/ext/services";

// C.5b §2: admin media upload. POST multipart/form-data { file } → stores via
// services.storage (scope "core") and returns { key, size, contentType, url }.
// Mirrors extensions/posts/api.ts upload handler: 25MB cap, pass the File (a
// Blob with known length) straight to R2. Origin-checked +
// requireAuth("admin") per src/app/api/users/route.ts convention.
//
// 1.60.0: the store step is lib/media-upload.ts#saveMediaUpload, shared with
// the AI upload tool (core.media.upload) so both write identical files.
//
// The form can carry `url` instead of `file`: the site downloads that picture
// (lib/remote-image.ts, same guards as the AI tool). The rich text editor sends it
// for pictures inside a pasted web page or document.

export async function POST(req: Request): Promise<Response> {
  try {
    assertSameOrigin(req);
  } catch (e) {
    const r = originErrorResponse(e);
    if (r) return r;
    throw e;
  }

  let user;
  try {
    user = await requireMediaAccess("upload");
  } catch (e) {
    const r = authErrorResponse(e);
    if (r) return r;
    throw e;
  }

  // Phase E §4: rate limit by user.id, 30/min.
  if (
    await hitRateLimit(user.id, {
      namespace: "media-upload",
      limit: 30,
      windowMs: 60_000,
    })
  ) {
    return Response.json({ error: "rate_limited" }, { status: 429 });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return Response.json({ error: "invalid_form" }, { status: 400 });
  }

  const url = form.get("url");
  if (typeof url === "string") return importFromUrl(url);

  const file = form.get("file");
  if (!(file instanceof File)) {
    return Response.json({ error: "no_file" }, { status: 400 });
  }
  if (file.size > MEDIA_UPLOAD_MAX_BYTES) {
    return Response.json({ error: "too_large" }, { status: 413 });
  }

  const services = await createServices("core");
  const saved = await saveMediaUpload(services, {
    filename: file.name,
    body: file,
    contentType: file.type || "application/octet-stream",
  });

  return Response.json(saved, { status: 201 });
}

async function importFromUrl(url: string): Promise<Response> {
  try {
    const image = await fetchRemoteImage(url, { maxBytes: MEDIA_UPLOAD_MAX_BYTES });
    const saved = await saveMediaUpload(await createServices("core"), {
      filename: `image.${image.format.ext}`,
      body: new Blob([image.bytes], { type: image.format.contentType }),
      contentType: image.format.contentType,
    });
    return Response.json(saved, { status: 201 });
  } catch (e) {
    if (!(e instanceof ImageSourceError)) throw e;
    return Response.json({ error: e.code }, { status: e.code === "too_large" ? 413 : 400 });
  }
}
