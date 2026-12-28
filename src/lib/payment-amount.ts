/** All persisted amounts are non-negative JavaScript safe integers (yen). */
export function isPaymentAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Empty input is not a payment of zero yen. Reject signs, fractions and exponent notation. */
export function parsePaymentAmount(input: string): number | null {
  const trimmed = input.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const amount = Number(trimmed);
  return isPaymentAmount(amount) ? amount : null;
}
