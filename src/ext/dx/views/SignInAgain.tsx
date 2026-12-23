import type { getMessages } from "@/lib/i18n/index";

/** 存檔時登入已過期:內容還在這一頁,開新分頁登入完回來再按一次儲存。 */
export function SignInAgain({ m }: {
  m: Pick<ReturnType<typeof getMessages>, "extForm.error.signInExpired" | "extForm.error.signInAgain">;
}) {
  return (
    <>
      {m["extForm.error.signInExpired"]}{" "}
      <a href="/login" target="_blank" rel="noopener" className="font-medium underline underline-offset-2">
        {m["extForm.error.signInAgain"]}
      </a>
    </>
  );
}
