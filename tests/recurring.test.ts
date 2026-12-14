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

  it("starts on the first selected weekday in an eligible Monday-based week", () => {
    const weekly = { ...rule, frequency: "weekly" as const, startDate: "2024-01-03", endDate: "2024-01-18" };
    const thursday = { ...weekly, schedule: { interval: 1, weekdays: [4] } };
    expect(occurrencesThrough(thursday, "2024-01-01", "2024-01-31")).toEqual(["2024-01-04", "2024-01-11", "2024-01-18"]);
    const alternating = { ...weekly, schedule: { interval: 2, weekdays: [4] } };
    expect(occurrencesThrough(alternating, "2024-01-01", "2024-01-31")).toEqual(["2024-01-04", "2024-01-18"]);
    expect(nextOccurrenceDate(alternating, "2024-01-04")).toBe("2024-01-18");
    expect(nextOccurrenceDate(alternating, "2024-01-18")).toBeNull();
    const twice = { ...weekly, schedule: { interval: 1, weekdays: [4, 1] } };
    expect(occurrencesThrough(twice, "2024-01-01", "2024-01-31")).toEqual([
      "2024-01-04", "2024-01-08", "2024-01-11", "2024-01-15", "2024-01-18",
    ]);
    const weekend = { ...weekly, schedule: { interval: 2, weekdays: [0, 1] } };
    expect(occurrencesThrough(weekend, "2024-01-01", "2024-01-31")).toEqual(["2024-01-07", "2024-01-15"]);
    expect(nextOccurrenceDate(weekend, "2024-01-08")).toBe("2024-01-15");
  });

  it("distinguishes an explicit day from month end, even after a short month", () => {
    const monthly = { ...rule, startDate: "2023-01-31" };
    const dates = (monthDay: number | "last") => occurrencesThrough(
      { ...monthly, schedule: { interval: 1, monthDay } }, "2023-01-01", "2023-03-31",
    );
    expect(dates(30)).toEqual(["2023-02-28", "2023-03-30"]);
    expect(dates("last")).toEqual(["2023-01-31", "2023-02-28", "2023-03-31"]);
    const everyOther = { ...rule, schedule: { interval: 2 } };
    expect(occurrencesThrough(everyOther, "2024-02-01", "2024-06-01")).toEqual(["2024-03-31", "2024-05-31"]);
    expect(nextOccurrenceDate(everyOther, "2024-03-31")).toBe("2024-05-31");
  });

  it("preserves the original phase across leap years and long catch-up gaps", () => {
    const daily = { ...rule, frequency: "daily" as const, schedule: { interval: 2 }, startDate: "2024-02-27" };
    expect(occurrencesThrough(daily, "2024-02-28", "2024-03-03")).toEqual(["2024-02-29", "2024-03-02"]);
    const yearly = { ...rule, frequency: "yearly" as const, schedule: { interval: 2 }, startDate: "2024-02-29" };
    expect(occurrencesThrough(yearly, "2025-01-01", "2028-03-01")).toEqual(["2026-02-28", "2028-02-29"]);
    expect(nextOccurrenceDate(yearly, "2099-12-31")).toBe("2100-02-28");
    expect(nextOccurrenceDate({ ...yearly, schedule: { interval: 9999 } }, "2024-03-01")).toBeNull();
    expect(nextOccurrenceDate(rule, "9999-12-31")).toBeNull();
  });

  it("keeps old weekly, monthly and yearly dates and IDs when edited with default options", () => {
    for (const frequency of ["weekly", "monthly", "yearly"] as const) {
      const old = { ...rule, frequency, startDate: "2024-02-29" };
      const ids = (input: RecurringPayment) =>
        occurrencesThrough(input, "2024-01-01", "2028-03-01").map((date) => recurringPaymentId(input.id, date));
      expect(ids({ ...old, schedule: { interval: 1 } })).toEqual(ids(old));
    }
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
