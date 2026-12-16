import type { PaymentMethod } from "./types";

/** Reconcile against the active, sorted methods returned by listPaymentMethods(). */
export function resolveSelectedPaymentMethodId(
  current: string,
  remembered: string | null,
  activeMethods: readonly Pick<PaymentMethod, "id">[],
): string {
  if (current && activeMethods.some((method) => method.id === current)) return current;
  if (remembered && activeMethods.some((method) => method.id === remembered)) return remembered;
  return activeMethods[0]?.id ?? "";
}
