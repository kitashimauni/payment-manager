import { isCivilDate, todayInJapan } from "./recurring";
import type { Group, Payment, PaymentMethod } from "./types";

export const yen = new Intl.NumberFormat("ja-JP", {
  style: "currency",
  currency: "JPY",
  maximumFractionDigits: 0,
});

export function formatYen(amount: number | bigint) {
  return yen.format(amount);
}

export function formatDate(value: string) {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
    weekday: "short",
  }).format(new Date(value));
}

export function formatTime(value: string) {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

export function formatDateTimeInput(value: string) {
  return `${todayInJapan(new Date(value))}T${formatTime(value)}`;
}

/** The datetime-local field represents Japan time even on a device overseas. */
export function parseJapanDateTimeInput(value: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d$/.exec(value);
  if (!match || !isCivilDate(match[1])) return null;
  return new Date(`${value}:00.000+09:00`).toISOString();
}

export function paymentLabel(
  payment: Payment,
  paymentMethods: PaymentMethod[],
  groups: Group[],
) {
  return {
    method:
      paymentMethods.find((method) => method.id === payment.paymentMethodId)
        ?.name ?? "不明な方法",
    group: groups.find((group) => group.id === payment.groupId)?.name,
    title: payment.title || undefined,
  };
}
