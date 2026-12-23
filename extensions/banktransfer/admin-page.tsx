import { getSetting } from "@/lib/settings";
import { getLocale } from "@/lib/i18n/server";
import { say } from "@/lib/i18n/localized";
import {
  CARD,
  Row,
  ConfiguredPill,
  PaymentOrdersTable,
  loadRecentOrders,
} from "@/ext/payment-kit/admin";

// 銀行轉帳 adminPage —— 設定狀態與付款列一覽。
// 對帳(核可/退回)在 shop extension 的「對帳佇列」頁,那裡有客人回報的匯款資料。

export async function BankTransferAdminPage() {
  const [bankName, bankCode, accountNumber, accountName, orders] =
    await Promise.all([
      getSetting<string>("ext.banktransfer.bankName", ""),
      getSetting<string>("ext.banktransfer.bankCode", ""),
      getSetting<string>("ext.banktransfer.accountNumber", ""),
      getSetting<string>("ext.banktransfer.accountName", ""),
      loadRecentOrders("ext_banktransfer_orders"),
    ]);
  const locale = await getLocale();
  const t = say(locale);
  const configured = Boolean(
    bankName.trim() && accountNumber.trim() && accountName.trim(),
  );

  return (
    <div className="flex max-w-3xl flex-col gap-5">
      <header>
        <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-ink/85">
          {t("Bank transfer", "銀行轉帳")}
        </h1>
        <p className="mt-1 text-[13.5px] leading-relaxed text-ink/55">
          {t("Bank transfers: checkout shows customers the account below. After a customer reports a transfer, approve it under “Transfers to verify” in the shop. Set the account and what customers report on the settings page.", "匯款收款：結帳時向客人出示下方帳戶，客人回報匯款後，到商店的「對帳佇列」核可入帳。收款帳戶與回報要填的資料在設定頁填寫。")}
        </p>
      </header>

      <section className={CARD}>
        <h2 className="mb-3 text-[15px] font-semibold tracking-[-0.01em] text-ink/85">
          {t("Status", "狀態")}
        </h2>
        <div className="flex flex-col gap-2.5">
          <Row label={t("Account", "收款帳戶")}>
            <ConfiguredPill configured={configured} locale={locale} />
            {configured ? (
              <span className="font-mono text-[12.5px] text-ink/60">
                {bankName}
                {bankCode ? t(` (${bankCode})`, `（${bankCode}）`) : ""} {accountNumber}
              </span>
            ) : (
              <span className="text-ink/50">
                {t("Checkout does not offer bank transfer until the bank name, account number and account name are filled in.", "銀行名稱、帳號、戶名填妥前，結帳頁不會出現匯款選項。")}
              </span>
            )}
          </Row>
          {configured ? <Row label={t("Account name", "戶名")}>{accountName}</Row> : null}
        </div>
      </section>

      <section className={CARD}>
        <h2 className="mb-3 text-[15px] font-semibold tracking-[-0.01em] text-ink/85">
          {t("Payments", "付款列")}
        </h2>
        <p className="mb-3 text-[13px] leading-relaxed text-ink/55">
          {t("Each transfer order has one row here. It changes from awaiting payment to paid once approved. Approve it under “Transfers to verify” in the shop, where the customer’s report is.", "每筆匯款訂單在這裡各有一列，核可後從待付款變成已付款。核可動作在商店的對帳佇列，那裡有客人回報的匯款資料。")}
        </p>
        <PaymentOrdersTable orders={orders} locale={locale} />
      </section>
    </div>
  );
}
