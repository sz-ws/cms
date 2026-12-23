// 垃圾桶放多久。純數字、沒有伺服器依賴:畫面上的文案與清除的 job(./content-trash.ts)用同一個。

/** 在垃圾桶裡放幾天才真的刪掉。 */
export const TRASH_KEEP_DAYS = 30;

export const TRASH_KEEP_MS = TRASH_KEEP_DAYS * 86_400_000;

/** 刪除的時間 → 真的刪掉的時間。 */
export const trashExpiry = (deletedAt: number): number => deletedAt + TRASH_KEEP_MS;
