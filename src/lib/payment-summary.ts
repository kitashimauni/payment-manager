import { todayInJapan } from "./recurring";
import type { Category, Group, Payment, PaymentMethod } from "./types";

export type SummaryPeriod = {
  fromDate: string;
  toDate: string;
};

export type PaymentSummaryRow = {
  id: string;
  label: string;
  total: bigint;
  count: number;
};

export type PaymentSummary = {
  total: bigint;
  count: number;
  byGroup: PaymentSummaryRow[];
  byCategory: PaymentSummaryRow[];
  byPaymentMethod: PaymentSummaryRow[];
};

export function getMonthPeriod(referenceDate: Date, monthOffset = 0): SummaryPeriod {
  const [year, month] = todayInJapan(referenceDate).split("-").map(Number);
  const first = new Date(Date.UTC(year, month - 1 + monthOffset, 1));
  const last = new Date(Date.UTC(year, month + monthOffset, 0));
  return { fromDate: first.toISOString().slice(0, 10), toDate: last.toISOString().slice(0, 10) };
}

export function formatSummaryPeriod(period: SummaryPeriod) {
  return `${period.fromDate.replace(/-/g, "/")} 〜 ${period.toDate.replace(/-/g, "/")}`;
}

export function isSummaryPeriodValid(period: SummaryPeriod) {
  return Boolean(period.fromDate && period.toDate && period.fromDate <= period.toDate);
}

function localDateKey(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  return todayInJapan(date);
}

function sortRows(rows: PaymentSummaryRow[]) {
  return rows.sort((left, right) => {
    // A sort comparator must return a number, not a bigint. Compare exactly
    // and only use counts/labels to break ties.
    if (left.total !== right.total) return left.total > right.total ? -1 : 1;
    return right.count - left.count || left.label.localeCompare(right.label, "ja");
  });
}

function addToRow(rows: Map<string, PaymentSummaryRow>, id: string, label: string, amount: bigint) {
  const current = rows.get(id);
  if (current) {
    current.total += amount;
    current.count += 1;
    return;
  }
  rows.set(id, { id, label, total: amount, count: 1 });
}

export function summarizePayments(
  payments: readonly Payment[],
  groups: readonly Group[],
  paymentMethods: readonly PaymentMethod[],
  period: SummaryPeriod,
  categories: readonly Category[] = [],
): PaymentSummary {
  const groupRows = new Map<string, PaymentSummaryRow>();
  const categoryRows = new Map<string, PaymentSummaryRow>();
  const methodRows = new Map<string, PaymentSummaryRow>();
  let total = BigInt(0);
  let count = 0;

  payments.forEach((payment) => {
    if (payment.deletedAt) return;
    const paidDate = localDateKey(payment.paidAt);
    if (!paidDate || paidDate < period.fromDate || paidDate > period.toDate) return;

    const amount = BigInt(payment.amount);
    total += amount;
    count += 1;

    const group = payment.groupId ? groups.find((item) => item.id === payment.groupId) : undefined;
    addToRow(groupRows, payment.groupId ?? "__no-group__", group?.name ?? (payment.groupId ? "不明なグループ" : "グループなし"), amount);

    const category = payment.categoryId ? categories.find((item) => item.id === payment.categoryId) : undefined;
    const categoryLabel = !payment.categoryId
      ? "未分類"
      : category
        ? `${category.name}${!category.isActive || category.deletedAt ? "（アーカイブ済み）" : ""}`
        : "不明なカテゴリ";
    addToRow(categoryRows, payment.categoryId ?? "__no-category__", categoryLabel, amount);

    const method = paymentMethods.find((item) => item.id === payment.paymentMethodId);
    const methodLabel = method
      ? `${method.name}${!method.isActive || method.deletedAt ? "（アーカイブ済み）" : ""}`
      : "不明な方法";
    addToRow(methodRows, payment.paymentMethodId, methodLabel, amount);
  });

  return {
    total,
    count,
    byGroup: sortRows(Array.from(groupRows.values())),
    byCategory: sortRows(Array.from(categoryRows.values())),
    byPaymentMethod: sortRows(Array.from(methodRows.values())),
  };
}
