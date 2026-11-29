import type { Payment, SyncPaymentPayload } from "./types";

export function createPayment({
  id,
  amount,
  paymentMethodId,
  title,
  currentGroupId,
  isSecret = false,
  timestamp,
}: {
  id: string;
  amount: number;
  paymentMethodId: string;
  title: string;
  currentGroupId: string | null | undefined;
  isSecret?: boolean;
  timestamp: string;
}): Payment {
  return {
    id,
    amount,
    paymentMethodId,
    title: title.trim() || null,
    groupId: currentGroupId ?? null,
    isSecret,
    paidAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    deletedAt: null,
  };
}

/** Pre-feature IndexedDB records and older sync/backup payloads omit the flag. */
export function normalizePayment(payment: SyncPaymentPayload): Payment {
  return { ...payment, isSecret: payment.isSecret === true };
}
