"use client";

import { useState } from "react";
import { buildPaymentExportData, serializePaymentExportCsv, serializePaymentExportJson } from "@/lib/payment-export";
import type { Category, Group, Payment, PaymentMethod, PaymentPreset, RecurringOccurrenceSkip, RecurringPayment, UserSettings } from "@/lib/types";

function localDateInputValue(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function downloadFile(content: string, filename: string, type: string) {
  const blob = new Blob([content], { type: `${type};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function PaymentExport({ payments, groups, categories, paymentMethods, recurringPayments = [], paymentPresets = [], recurringOccurrenceSkips = [], settings }: { payments: Payment[]; groups: Group[]; categories: Category[]; paymentMethods: PaymentMethod[]; recurringPayments?: RecurringPayment[]; paymentPresets?: PaymentPreset[]; recurringOccurrenceSkips?: RecurringOccurrenceSkip[]; settings: UserSettings | null }) {
  const [message, setMessage] = useState("");
  const [includeSecretInCsv, setIncludeSecretInCsv] = useState(false);
  const availablePaymentCount = payments.filter((payment) => !payment.deletedAt).length;
  const secretCount = payments.filter((payment) => !payment.deletedAt && payment.isSecret === true).length;
  const availableCsvCount = includeSecretInCsv ? availablePaymentCount : availablePaymentCount - secretCount;
  // Preserve recurring occurrence tombstones for safe restoration even with no live payments.
  const recurringTombstoneCount = payments.filter((payment) => payment.deletedAt && payment.recurringPaymentId && payment.recurringOccurrenceDate).length;
  const hasJsonData = availablePaymentCount > 0 || recurringTombstoneCount > 0 || groups.length > 0 || categories.length > 0 || recurringPayments.length > 0 || paymentPresets.length > 0 || recurringOccurrenceSkips.length > 0 || paymentMethods.length > 0 || Boolean(settings);

  function exportFile(format: "csv" | "json") {
    const exportedAt = new Date().toISOString();
    const data = buildPaymentExportData(payments, groups, paymentMethods, settings, exportedAt, categories, recurringPayments, paymentPresets, recurringOccurrenceSkips);
    const date = localDateInputValue(new Date());
    if (format === "csv") {
      downloadFile(serializePaymentExportCsv(data, { includeSecret: includeSecretInCsv }), `payment-log-${date}.csv`, "text/csv");
      setMessage(`${availableCsvCount}件をCSVで出力しました（シークレット${includeSecretInCsv ? "含む" : "除外"}）`);
      return;
    }
    downloadFile(serializePaymentExportJson(data), `payment-log-${date}.json`, "application/json");
    setMessage(`${availablePaymentCount}件の支払いと${recurringPayments.length}件の定期ルール、${paymentPresets.length}件のプリセット、${recurringOccurrenceSkips.length}件の予定回スキップ状態をJSONで出力しました（シークレットを含む全件）`);
  }

  return (
    <section className="panel export-panel" aria-labelledby="payment-export-heading">
      <div className="panel-heading"><div><h2 id="payment-export-heading">データを書き出す</h2><p className="helper-text export-description">この端末に保存されている未削除の支払いは{availablePaymentCount}件（うちシークレット{secretCount}件）です。</p></div><span className="helper-text">{availablePaymentCount}件</span></div>
      <p className="helper-text">CSVは通常の支払いのみを出力します。必要な場合だけ、次のチェックを入れてシークレットも含めてください。履歴画面の表示設定とは連動しません。</p>
      <label className="helper-text" style={{ display: "inline-flex", alignItems: "center", gap: 8, marginBottom: 14 }}>
        <input type="checkbox" checked={includeSecretInCsv} onChange={(event) => setIncludeSecretInCsv(event.target.checked)} />
        CSVにシークレットを含める
      </label>
      <div className="export-actions">
        <button className="secondary-button" type="button" onClick={() => exportFile("csv")} disabled={availableCsvCount === 0}>CSVをダウンロード</button>
        <button className="secondary-button" type="button" onClick={() => exportFile("json")} disabled={!hasJsonData}>JSONをダウンロード</button>
      </div>
      <p className="helper-text export-note">JSONはシークレットを含む未削除の支払い全件、カテゴリ{categories.length}件、定期ルール{recurringPayments.length}件、プリセット{paymentPresets.length}件、予定回スキップ状態{recurringOccurrenceSkips.length}件をバックアップします。再生成防止のため削除済みの定期支払い記録{recurringTombstoneCount}件も保持します。CSVにはカテゴリと定期ルールの参照ID・予定日が含まれますが、削除済みの記録は含みません。シークレットは表示上の非表示であり、暗号化やアクセス制御ではありません。</p>
      {message ? <p className="helper-text export-message" aria-live="polite">{message}</p> : null}
    </section>
  );
}
