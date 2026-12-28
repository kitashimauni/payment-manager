import { describe, expect, it } from "vitest";
import { isPaymentAmount, parsePaymentAmount } from "../src/lib/payment-amount";

describe("payment amount validation", () => {
  it("accepts zero and the safe integer bounds without losing precision", () => {
    for (const amount of [0, 1, 2147483648, Number.MAX_SAFE_INTEGER]) {
      expect(isPaymentAmount(amount)).toBe(true);
      expect(parsePaymentAmount(String(amount))).toBe(amount);
    }
    expect(parsePaymentAmount("0000")).toBe(0);
  });

  it("does not coerce blanks, negatives, fractions, or unsafe values into a payment", () => {
    for (const input of ["", " ", "-0", "-1", "1.5", "1e3", "NaN", "Infinity", "9007199254740992", "1,000"]) {
      expect(parsePaymentAmount(input)).toBeNull();
    }
    for (const amount of [null, undefined, "", "0", -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(isPaymentAmount(amount)).toBe(false);
    }
  });
});
