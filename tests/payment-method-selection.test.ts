import { describe, expect, it } from "vitest";
import { resolveSelectedPaymentMethodId } from "../src/lib/payment-method-selection";

const cash = { id: "cash" };
const visa = { id: "visa" };
const card = { id: "card" };

describe("recording screen payment method selection", () => {
  it("preserves the current choice rather than the last recorded method on refresh", () => {
    expect(resolveSelectedPaymentMethodId("visa", "cash", [cash, visa])).toBe("visa");
    expect(resolveSelectedPaymentMethodId("visa", "cash", [card, visa, cash])).toBe("visa");
  });

  it("restores the remembered active method on initial display or revisit", () => {
    expect(resolveSelectedPaymentMethodId("", "visa", [cash, visa])).toBe("visa");
  });

  it("falls back to the remembered method when the selected method is no longer active", () => {
    expect(resolveSelectedPaymentMethodId("visa", "card", [cash, card])).toBe("card");
  });

  it("falls back to the first active method if neither choice is available", () => {
    expect(resolveSelectedPaymentMethodId("visa", "card", [cash])).toBe("cash");
    expect(resolveSelectedPaymentMethodId("", null, [card, cash])).toBe("card");
  });

  it("clears the selection when there are no active methods", () => {
    expect(resolveSelectedPaymentMethodId("visa", "cash", [])).toBe("");
  });

  it("selects an available method when the empty list is refreshed with active methods", () => {
    expect(resolveSelectedPaymentMethodId("", "visa", [cash, visa])).toBe("visa");
  });
});
