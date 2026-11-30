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
