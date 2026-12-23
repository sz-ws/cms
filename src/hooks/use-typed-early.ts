"use client";

import { useEffect, type RefObject } from "react";

/** 瀏覽器會把換行與頭尾空白改掉,只差這些不算人打的字。 */
const bare = (text: string) => text.replace(/\s/g, "");

/**
 * 網路慢的時候,表單先看得到、過一會兒才接上程式。這段時間打的字留在輸入框裡,可是 React 不知道,下一次
 * 重畫就換回原本的值,字不見了。所以接上的那一刻看一眼:框裡的字跟 value 不一樣,就當作剛剛輸入的。
 */
export function useTypedEarly(
  ref: RefObject<HTMLInputElement | HTMLTextAreaElement | null>,
  value: string,
  onTyped: (value: string) => void,
): void {
  useEffect(() => {
    const typed = ref.current?.value;
    if (typed !== undefined && bare(typed) !== bare(value)) onTyped(typed);
    // 只在接上的那一次看;之後由 onChange 負責。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
