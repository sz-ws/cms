import { authErrorResponse } from "./auth";
import { assertSameOrigin, originErrorResponse } from "./security";

// 每一支 API 開頭的檢查:不該進來的,直接拿到要回的那個 Response。
//
//   const user = await guardMutation(req, () => requireAuth("admin"));
//   if (user instanceof Response) return user;
//
// 「誰可以」仍然寫在每一支 route 裡(requireAuth / requireMediaAccess …),這裡只負責順序
// (先看來源再看身分)與把錯誤換成固定的回應。會改東西的一律用 guardMutation;guard 只給讀取用。
// 其他錯誤照樣往外丟,不會被當成「可以進來」。

/** 會改東西的請求(POST / PUT / PATCH / DELETE):同源,而且有權限。 */
export async function guardMutation<T>(req: Request, access: () => Promise<T>): Promise<T | Response> {
  return refuseCrossOrigin(req) ?? guard(access);
}

/** 只讀的請求:有權限就好。 */
export async function guard<T>(access: () => Promise<T>): Promise<T | Response> {
  try {
    return await access();
  } catch (error) {
    const refusal = authErrorResponse(error);
    if (refusal) return refusal;
    throw error;
  }
}

/** 還沒登入也能打的那幾支(登入、忘記密碼…)只檢查來源;同源時是 null。 */
export function refuseCrossOrigin(req: Request): Response | null {
  try {
    assertSameOrigin(req);
    return null;
  } catch (error) {
    const refusal = originErrorResponse(error);
    if (refusal) return refusal;
    throw error;
  }
}
