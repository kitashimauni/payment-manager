import { describe, expect, it } from "vitest";
import { addCalendarDays, nextOccurrenceDate, occurrencesThrough, recurringPaymentId, todayInJapan } from "../src/lib/recurring";
import type { RecurringPayment } from "../src/lib/types";

const rule: RecurringPayment = {
  id: "rent", name: "Rent", amount: 100000, amountType: "fixed", recordingMode: "automatic",
  paymentMethodId: "cash", groupId: null, categoryId: null,
  startDate: "2024-01-31", endDate: null, frequency: "monthly", isActive: true,
  createdAt: "2024-01-01T00:00:00.000Z", updatedAt: "2024-01-01T00:00:00.000Z", deletedAt: null,
};

describe("Japan-local recurring schedule", () => {
  it("clamps each month to the anchored 31st without drifting", () => {
    expect(occurrencesThrough(rule, "2024-01-01", "2024-05-31")).toEqual([
      "2024-01-31", "2024-02-29", "2024-03-31", "2024-04-30", "2024-05-31",
    ]);
    expect(nextOccurrenceDate(rule, "2024-02-29")).toBe("2024-03-31");
  });

  it("clamps leap-day anniversaries to Feb 28 during non-leap years", () => {
    const yearly = { ...rule, frequency: "yearly" as const, startDate: "2024-02-29" };
    expect(occurrencesThrough(yearly, "2024-01-01", "2028-03-01")).toEqual([
      "2024-02-29", "2025-02-28", "2026-02-28", "2027-02-28", "2028-02-29",
    ]);
  });

  it("handles weekly anchor, inclusive start/end, and a missed previous month", () => {
    const weekly = { ...rule, frequency: "weekly" as const, startDate: "2024-03-01", endDate: "2024-03-20" };
    expect(occurrencesThrough(weekly, "2024-03-08", "2024-04-01")).toEqual(["2024-03-08", "2024-03-15"]);
    expect(nextOccurrenceDate(weekly, "2024-03-15")).toBeNull();
    expect(occurrencesThrough(rule, "2024-03-01", "2024-05-01")).toEqual(["2024-03-31", "2024-04-30"]);
  });

  it("does not schedule stopped or ended rules while retaining historical occurrences", () => {
    expect(nextOccurrenceDate({ ...rule, isActive: false }, "2024-02-01")).toBeNull();
    expect(occurrencesThrough({ startDate: rule.startDate, endDate: rule.endDate, frequency: rule.frequency }, "2024-01-01", "2024-02-29")).toHaveLength(2);
    expect(nextOccurrenceDate({ ...rule, endDate: "2024-02-29" }, "2024-02-29")).toBeNull();
  });

  it("formats JST across UTC midnight and gives deterministic occurrence IDs", () => {
    expect(todayInJapan(new Date("2026-11-29T15:10:00.000Z"))).toBe("2026-11-30");
    expect(todayInJapan(new Date("2026-11-29T14:59:00.000Z"))).toBe("2026-11-29");
    expect(addCalendarDays("2024-02-28", 1)).toBe("2024-02-29");
    expect(recurringPaymentId("rent", "2024-02-29")).toBe("recurring:rent:2024-02-29");
  });
});
