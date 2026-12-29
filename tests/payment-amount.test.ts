import { describe, expect, it } from "vitest";
import { formatYen } from "../src/lib/format";
import { isPaymentAmount, parsePaymentAmount, sumPaymentAmounts } from "../src/lib/payment-amount";

describe("payment amount validation", () => {
  it("sums and formats amounts exactly beyond Number.MAX_SAFE_INTEGER", () => {
    const sum = sumPaymentAmounts([{ amount: Number.MAX_SAFE_INTEGER }, { amount: 2 }, { amount: 0 }]);
    expect(sum).toBe(BigInt("9007199254740993"));
    expect(formatYen(sum)).toBe("￥9,007,199,254,740,993");
    expect(sumPaymentAmounts([])).toBe(BigInt(0));
    expect(formatYen(BigInt(0))).toBe(formatYen(0));
  });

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
