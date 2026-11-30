import { describe, expect, it } from "vitest";
import { amountCaretPosition, amountDigits, formatAmountInput } from "../src/lib/amount-input";

describe("amount input formatting", () => {
  it("groups digits for display without changing the stored value", () => {
    expect(formatAmountInput("")).toBe("");
    expect(formatAmountInput("1000")).toBe("1,000");
    expect(formatAmountInput("1234567")).toBe("1,234,567");
    expect(formatAmountInput("0001234")).toBe("0,001,234");
    expect(amountDigits("1,234,567")).toBe("1234567");
    expect(amountDigits("9a 0,1円")).toBe("901");
  });

  it("keeps the caret anchored to digits when separators appear", () => {
    expect(amountCaretPosition("1,234", 0)).toBe(0);
    expect(amountCaretPosition("1,234", 1)).toBe(1);
    expect(amountCaretPosition("1,234", 2)).toBe(3);
    expect(amountCaretPosition("1,234", 4)).toBe(5);
    expect(amountCaretPosition("1,234", 99)).toBe(5);
    expect(amountCaretPosition("", 0)).toBe(0);
  });
});
