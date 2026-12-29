import { describe, expect, it } from "vitest";
import { getMonthPeriod, isSummaryPeriodValid, summarizePayments } from "../src/lib/payment-summary";
import type { Category, Group, Payment, PaymentMethod } from "../src/lib/types";

function payment(id: string, overrides: Partial<Payment> = {}): Payment {
  const timestamp = "2026-09-08T12:00:00.000Z";
  return {
    id,
    amount: 1200,
    paymentMethodId: "active-method",
    title: "テストの支払い",
    groupId: null,
    categoryId: null,
    paidAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    deletedAt: null,
    isSecret: false,
    ...overrides,
  };
}

const groups: Group[] = [
  { id: "trip", name: "京都旅行", status: "active", statusUpdatedAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null },
  { id: "work", name: "出張", status: "active", statusUpdatedAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null },
];

const paymentMethods: PaymentMethod[] = [
  { id: "active-method", name: "PayPay", sortOrder: 0, isActive: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null },
  { id: "archived-method", name: "旧カード", sortOrder: 1, isActive: false, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null },
];

const categories: Category[] = [
  { id: "food", name: "食費", isActive: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null },
  { id: "transport", name: "交通費", isActive: false, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null },
];

describe("payment summary", () => {
  it("adds and sorts exact totals above MAX_SAFE_INTEGER without rounding", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const groupA = { groupId: "trip", categoryId: "food", paymentMethodId: "active-method" };
    const groupB = { groupId: "work", categoryId: "transport", paymentMethodId: "archived-method" };
    const summary = summarizePayments([
      payment("max-a", { ...groupA, amount: max }),
      payment("plus-one", { ...groupA, amount: 1 }),
      payment("max-b", { ...groupB, amount: max }),
      payment("plus-two", { ...groupB, amount: 2 }),
    ], groups, paymentMethods, { fromDate: "2026-09-01", toDate: "2026-09-30" }, categories);

    const larger = BigInt("9007199254740993");
    const smaller = BigInt("9007199254740992");
    expect(summary.total).toBe(BigInt("18014398509481985"));
    expect(summary.count).toBe(4);
    expect(summary.byGroup.map(({ id, total, count }) => [id, total, count])).toEqual([
      ["work", larger, 2], ["trip", smaller, 2],
    ]);
    expect(summary.byCategory.map(({ id, total }) => [id, total])).toEqual([
      ["transport", larger], ["food", smaller],
    ]);
    expect(summary.byPaymentMethod.map(({ id, total }) => [id, total])).toEqual([
      ["archived-method", larger], ["active-method", smaller],
    ]);
  });

  it("counts zero payments in the total and each breakdown, even a zero-only category", () => {
    const summary = summarizePayments([
      payment("regular", { amount: 500, groupId: "trip", categoryId: "food" }),
      payment("free", { amount: 0, groupId: "work", categoryId: "transport", paymentMethodId: "archived-method" }),
      payment("deleted-free", { amount: 0, deletedAt: "2026-09-10T12:00:00.000Z" }),
    ], groups, paymentMethods, { fromDate: "2026-09-01", toDate: "2026-09-30" }, categories);
    expect(summary).toMatchObject({ total: BigInt(500), count: 2 });
    expect(summary.byGroup).toContainEqual({ id: "work", label: "出張", total: BigInt(0), count: 1 });
    expect(summary.byCategory).toContainEqual({ id: "transport", label: "交通費（アーカイブ済み）", total: BigInt(0), count: 1 });
    expect(summary.byPaymentMethod).toContainEqual({ id: "archived-method", label: "旧カード（アーカイブ済み）", total: BigInt(0), count: 1 });
  });

  it("reports separate category totals including archived, unclassified and secret payments", () => {
    const summary = summarizePayments([
      payment("regular-food", { amount: 500, groupId: "trip", categoryId: "food" }),
      payment("secret-food", { amount: 1000, groupId: "work", categoryId: "food", isSecret: true }),
      payment("archived-transport", { amount: 2500, groupId: "trip", categoryId: "transport" }),
      payment("unclassified", { amount: 200, groupId: "trip" }),
    ], groups, paymentMethods, { fromDate: "2026-09-01", toDate: "2026-09-30" }, categories);

    expect(summary.total).toBe(BigInt(4200));
    expect(summary.count).toBe(4);
    expect(summary.byCategory).toEqual([
      { id: "transport", label: "交通費（アーカイブ済み）", total: BigInt(2500), count: 1 },
      { id: "food", label: "食費", total: BigInt(1500), count: 2 },
      { id: "__no-category__", label: "未分類", total: BigInt(200), count: 1 },
    ]);
    expect(summary.byGroup).toContainEqual({ id: "trip", label: "京都旅行", total: BigInt(3200), count: 3 });
  });
  it("includes hidden payments in total, count and all breakdowns", () => {
    const summary = summarizePayments([
      payment("regular", { amount: 500, groupId: "trip" }),
      payment("secret", { amount: 2300, groupId: "trip", isSecret: true }),
    ], groups, paymentMethods, { fromDate: "2026-09-01", toDate: "2026-09-30" });

    expect(summary.total).toBe(BigInt(2800));
    expect(summary.count).toBe(2);
    expect(summary.byGroup).toContainEqual({ id: "trip", label: "京都旅行", total: BigInt(2800), count: 2 });
    expect(summary.byPaymentMethod).toContainEqual({ id: "active-method", label: "PayPay", total: BigInt(2800), count: 2 });
  });
  it("calculates the total and count for the selected month", () => {
    const payments = [
      payment("in-month-a", { amount: 1000, paidAt: "2026-09-01T12:00:00.000Z" }),
      payment("in-month-b", { amount: 2000, paidAt: "2026-09-30T12:00:00.000Z" }),
      payment("outside-period", { amount: 9000, paidAt: "2026-10-01T12:00:00.000Z" }),
      payment("deleted", { amount: 8000, deletedAt: "2026-09-02T12:00:00.000Z" }),
    ];

    expect(summarizePayments(payments, groups, paymentMethods, { fromDate: "2026-09-01", toDate: "2026-09-30" })).toMatchObject({
      total: BigInt(3000),
      count: 2,
    });
  });

  it("keeps groupless payments and archived payment methods in their own breakdowns", () => {
    const summary = summarizePayments([
      payment("groupless", { amount: 500, paymentMethodId: "archived-method", groupId: null }),
      payment("trip", { amount: 1500, paymentMethodId: "active-method", groupId: "trip" }),
      payment("work", { amount: 1000, paymentMethodId: "active-method", groupId: "work" }),
    ], groups, paymentMethods, { fromDate: "2026-09-01", toDate: "2026-09-30" });

    expect(summary.byGroup).toEqual([
      { id: "trip", label: "京都旅行", total: BigInt(1500), count: 1 },
      { id: "work", label: "出張", total: BigInt(1000), count: 1 },
      { id: "__no-group__", label: "グループなし", total: BigInt(500), count: 1 },
    ]);
    expect(summary.byPaymentMethod).toEqual([
      { id: "active-method", label: "PayPay", total: BigInt(2500), count: 2 },
      { id: "archived-method", label: "旧カード（アーカイブ済み）", total: BigInt(500), count: 1 },
    ]);
  });

  it("creates inclusive current and previous month periods", () => {
    const referenceDate = new Date(2026, 8, 8);
    expect(getMonthPeriod(referenceDate)).toEqual({ fromDate: "2026-09-01", toDate: "2026-09-30" });
    expect(getMonthPeriod(referenceDate, -1)).toEqual({ fromDate: "2026-08-01", toDate: "2026-08-31" });
    expect(getMonthPeriod(new Date(2026, 9, 1))).toEqual({ fromDate: "2026-10-01", toDate: "2026-10-31" });
  });

  it("rejects incomplete and reversed custom periods", () => {
    expect(isSummaryPeriodValid({ fromDate: "", toDate: "2026-09-30" })).toBe(false);
    expect(isSummaryPeriodValid({ fromDate: "2026-10-01", toDate: "2026-09-30" })).toBe(false);
    expect(isSummaryPeriodValid({ fromDate: "2026-09-01", toDate: "2026-09-30" })).toBe(true);
  });
});
