import type { Category, Group, Payment, PaymentMethod, PaymentPreset, RecurringOccurrenceSkip, RecurringPayment, UserSettings } from "./types";

export type PaymentExportRecord = Payment & {
  groupName: string | null;
  paymentMethodName: string | null;
  categoryName: string | null;
};

export type PaymentExportData = {
  schemaVersion: 6;
  exportedAt: string;
  payments: PaymentExportRecord[];
  groups: Group[];
  categories: Category[];
  recurringPayments: RecurringPayment[];
  recurringOccurrenceSkips: RecurringOccurrenceSkip[];
  paymentPresets: PaymentPreset[];
  paymentMethods: PaymentMethod[];
  settings: UserSettings | null;
};

const csvColumns: Array<{ key: keyof PaymentExportRecord; label: string }> = [
  { key: "id", label: "id" },
  { key: "amount", label: "amount" },
  { key: "paidAt", label: "paidAt" },
  { key: "title", label: "title" },
  { key: "groupId", label: "groupId" },
  { key: "groupName", label: "groupName" },
  { key: "paymentMethodId", label: "paymentMethodId" },
  { key: "paymentMethodName", label: "paymentMethodName" },
  { key: "createdAt", label: "createdAt" },
  { key: "updatedAt", label: "updatedAt" },
  { key: "deletedAt", label: "deletedAt" },
  { key: "isSecret", label: "isSecret" },
  { key: "categoryId", label: "categoryId" },
  { key: "categoryName", label: "categoryName" },
  { key: "recurringPaymentId", label: "recurringPaymentId" },
  { key: "recurringOccurrenceDate", label: "recurringOccurrenceDate" },
];

export type PaymentCsvExportOptions = { includeSecret?: boolean };

export function buildPaymentExportData(
  payments: readonly Payment[],
  groups: readonly Group[],
  paymentMethods: readonly PaymentMethod[],
  settings: UserSettings | null,
  exportedAt: string,
  categories: readonly Category[],
  recurringPayments: readonly RecurringPayment[] = [],
  paymentPresets: readonly PaymentPreset[] = [],
  recurringOccurrenceSkips: readonly RecurringOccurrenceSkip[] = [],
): PaymentExportData {
  return {
    schemaVersion: 6,
    exportedAt,
    payments: payments
      // Preserve deleted recurring-payment tombstones in the JSON backup.
      // Otherwise restoring a backup could permit the scheduler to charge
      // an already-processed occurrence again after its Payment was deleted.
      .filter((payment) => !payment.deletedAt || Boolean(payment.recurringPaymentId && payment.recurringOccurrenceDate))
      .map((payment) => ({
        ...payment,
        isSecret: payment.isSecret === true,
        categoryId: payment.categoryId ?? null,
        recurringPaymentId: payment.recurringPaymentId ?? null,
        recurringOccurrenceDate: payment.recurringOccurrenceDate ?? null,
        groupName: groups.find((group) => group.id === payment.groupId)?.name ?? null,
        paymentMethodName: paymentMethods.find((method) => method.id === payment.paymentMethodId)?.name ?? null,
        categoryName: categories.find((category) => category.id === payment.categoryId)?.name ?? null,
      })),
    groups: [...groups],
    categories: [...categories],
    recurringPayments: recurringPayments.map((rule) => ({ ...rule, presetId: rule.presetId ?? null })),
    recurringOccurrenceSkips: [...recurringOccurrenceSkips],
    paymentPresets: [...paymentPresets],
    paymentMethods: [...paymentMethods],
    settings,
  };
}

function escapeCsvCell(value: unknown, protectFormula = false) {
  let text = value === null || value === undefined ? "" : String(value);
  if (protectFormula && /^[=+@-]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function serializePaymentExportCsv(data: PaymentExportData, { includeSecret = false }: PaymentCsvExportOptions = {}) {
  const header = csvColumns.map((column) => escapeCsvCell(column.label)).join(",");
  const rows = data.payments
    .filter((payment) => !payment.deletedAt && (includeSecret || !payment.isSecret))
    .map((payment) => csvColumns.map((column) => escapeCsvCell(payment[column.key], column.key === "title" || column.key === "groupName" || column.key === "paymentMethodName" || column.key === "categoryName")).join(","));
  return `\uFEFF${[header, ...rows].join("\r\n")}\r\n`;
}

export function serializePaymentExportJson(data: PaymentExportData) {
  return `${JSON.stringify(data, null, 2)}\n`;
}
