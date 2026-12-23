import { getSetting } from "@/lib/settings";
import { getSiteLocale } from "@/lib/i18n/server";
import type { ProviderRegistry } from "@/ext/providers";
import { isManualPaymentProvider, transferReportSpec } from "@/ext/payment-kit/manual";
import { localizedReportSpec, type TransferReportSpec } from "@/ext/payment-kit/report-spec";
import {
  listCheckoutFields,
  publicCheckoutFields,
  type PublicCheckoutField,
} from "@/ext/commerce-kit/checkout-fields";

// 商店的頁面(server)要問 provider 的事(0.9.0):這一次請求的 registry、匯款方式要客人回報什麼、
// 插件宣告的結帳欄位。同 core 的 services.ts:getExtRuntime → buildProviderRegistry。動態 import,
// 免得頁面模組一載入就把整個 extension registry 拉進來。

export const TRANSFER_PROVIDER_KEY = "ext.shop.transferProvider";

type Registry = Pick<ProviderRegistry, "getById" | "list">;

/** 這一次請求的 provider registry(已啟用的插件)。 */
export async function shopProviders(): Promise<ProviderRegistry> {
  const [{ getExtRuntime }, { buildProviderRegistry }] = await Promise.all([
    import("@/ext/loader"),
    import("@/ext/services"),
  ]);
  return buildProviderRegistry(await getExtRuntime());
}

/**
 * 商店的匯款方式(設定 ext.shop.transferProvider)要客人回報什麼。沒設匯款方式、那個插件沒啟用、
 * 或它沒說 → 預設(帳號末五碼)。沒改過的參考碼名稱照網站語言寫。
 */
export async function loadTransferReportSpec(providers?: Registry): Promise<TransferReportSpec> {
  const providerId = (await getSetting<string>(TRANSFER_PROVIDER_KEY, "")).trim();
  const provider = providerId ? (providers ?? (await shopProviders())).getById<unknown>("payment", providerId) : null;
  return localizedReportSpec(await transferReportSpec(provider), await getSiteLocale());
}

/**
 * 用匯款付的訂單,付款方式會是哪幾個:現在設定的那一個,加上每一個啟用中的人工收款方式。店家換了或關掉匯款之後,
 * 之前的訂單還在等錢,照樣要列在對帳佇列、標記得了已收款。
 */
export async function loadTransferProviders(providers?: Registry): Promise<string[]> {
  const current = (await getSetting<string>(TRANSFER_PROVIDER_KEY, "")).trim();
  const registry = providers ?? (await shopProviders());
  const manual = registry.list("payment").map(({ id }) => id).filter((id) => isManualPaymentProvider(registry.getById<unknown>("payment", id)));
  return [...new Set([...(current ? [current] : []), ...manual])];
}

/** 插件宣告的結帳欄位(給結帳頁畫;label 是網站語言)。 */
export async function loadCheckoutFields(providers?: Registry): Promise<PublicCheckoutField[]> {
  return publicCheckoutFields(await listCheckoutFields(providers ?? (await shopProviders())), await getSiteLocale());
}

/** 訂單 meta 的名字 → 欄位名稱(後台訂單列表用;宣告它的插件停用了就沒有)。 */
export async function loadCheckoutFieldLabels(providers?: Registry): Promise<Record<string, string>> {
  const fields = await loadCheckoutFields(providers);
  return Object.fromEntries(fields.map((field) => [field.name, field.label]));
}
