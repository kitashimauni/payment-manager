import type { Payment, SyncPaymentPayload } from "./types";

export function createPayment({
  id,
  amount,
  paymentMethodId,
  title,
  currentGroupId,
  categoryId = null,
  recurringPaymentId = null,
  recurringOccurrenceDate = null,
  isSecret = false,
  timestamp,
}: {
  id: string;
  amount: number;
  paymentMethodId: string;
  title: string;
  currentGroupId: string | null | undefined;
  categoryId?: string | null;
  recurringPaymentId?: string | null;
  recurringOccurrenceDate?: string | null;
  isSecret?: boolean;
  timestamp: string;
}): Payment {
  return {
    id,
    amount,
    paymentMethodId,
    title: title.trim() || null,
    groupId: currentGroupId ?? null,
    categoryId,
    recurringPaymentId,
    recurringOccurrenceDate,
    isSecret,
    paidAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    deletedAt: null,
  };
}

/** Pre-feature IndexedDB records and older sync/backup payloads omit the flag. */
export function normalizePayment(payment: SyncPaymentPayload): Payment {
  return {
    ...payment,
    isSecret: payment.isSecret === true,
    categoryId: payment.categoryId ?? null,
    ...(payment.recurringPaymentId === undefined ? {} : { recurringPaymentId: payment.recurringPaymentId }),
    ...(payment.recurringOccurrenceDate === undefined ? {} : { recurringOccurrenceDate: payment.recurringOccurrenceDate }),
  };
}

function compareIds(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

// Keep a run contiguous even when two executions share both timestamps.
// Only use the execution prefix for records with explicit line metadata.
function historyGroup(payment: Payment) {
  if (payment.presetItemOrder == null || !payment.id.startsWith("preset:")) return payment.id;
  const separator = payment.id.indexOf(":", "preset:".length);
  return separator < 0 ? payment.id : payment.id.slice(0, separator);
}

export function comparePayments(a: Payment, b: Payment) {
  return Date.parse(b.paidAt) - Date.parse(a.paidAt) ||
    Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
    compareIds(historyGroup(a), historyGroup(b)) ||
    (a.presetItemOrder ?? -1) - (b.presetItemOrder ?? -1) ||
    compareIds(a.id, b.id);
}
