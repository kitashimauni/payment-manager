import { describe, expect, it } from "vitest";
import {
  ALL_FILTER,
  DEFAULT_PAYMENT_SEARCH_FILTERS,
  filterPayments,
  groupVisiblePaymentsByDay,
  isPaymentVisible,
  isPaymentAmountFilterValid,
  isPaymentSearchActive,
  NO_GROUP_FILTER,
  NO_CATEGORY_FILTER,
} from "../src/lib/payment-search";
import type { Payment } from "../src/lib/types";

function payment(id: string, overrides: Partial<Payment> = {}): Payment {
  const timestamp = "2026-09-01T12:00:00.000Z";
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

describe("payment history search", () => {
  it("keeps exact visible daily totals across the safe integer boundary", () => {
    const max = payment("max", { amount: Number.MAX_SAFE_INTEGER });
    const two = payment("two", { amount: 2 });
    const hidden = payment("secret", { amount: 1, isSecret: true });
    const all = [max, two, hidden];
    const visible = groupVisiblePaymentsByDay(filterPayments(all, DEFAULT_PAYMENT_SEARCH_FILTERS));
    expect(visible[0].total).toBe(BigInt("9007199254740993"));
    const revealed = groupVisiblePaymentsByDay(filterPayments(all, DEFAULT_PAYMENT_SEARCH_FILTERS, { includeSecrets: true }));
    expect(revealed[0].total).toBe(BigInt("9007199254740994"));
  });

  it("filters exact zero and includes a zero-only day without increasing totals", () => {
    const zero = payment("zero", { amount: 0 });
    const positive = payment("positive", { amount: 100 });
    const filters = { ...DEFAULT_PAYMENT_SEARCH_FILTERS, minAmount: "0", maxAmount: "0" };
    expect(isPaymentAmountFilterValid("0")).toBe(true);
    expect(isPaymentSearchActive(filters)).toBe(true);
    expect(groupVisiblePaymentsByDay(filterPayments([zero, positive], filters)))
      .toMatchObject([{ items: [zero], total: BigInt(0) }]);
    expect(filterPayments([zero, positive], { ...filters, maxAmount: "" })).toHaveLength(2);
  });

  it("totals only matching rows by local day and omits hidden-only days", () => {
    const evening = payment("evening", { paidAt: new Date("2026-09-01T23:59:00+09:00").toISOString(), amount: 400 });
    const morning = payment("morning", { paidAt: new Date("2026-09-01T09:00:00+09:00").toISOString(), amount: 700 });
    const midnight = payment("midnight", { paidAt: new Date("2026-09-02T00:00:00+09:00").toISOString(), amount: 200, isSecret: true });
    const payments = [
      morning, evening, midnight,
      payment("hidden", { paidAt: morning.paidAt, amount: 250, isSecret: true }),
      payment("excluded", { paidAt: morning.paidAt, amount: 1000 }),
      payment("deleted", { paidAt: morning.paidAt, amount: 500, deletedAt: evening.paidAt }),
    ];
    const filters = { ...DEFAULT_PAYMENT_SEARCH_FILTERS, maxAmount: "900" };
    const visible = groupVisiblePaymentsByDay(filterPayments(payments, filters));
    expect(visible).toMatchObject([{ items: [evening, morning], total: BigInt(1100) }]);
    const revealed = groupVisiblePaymentsByDay(filterPayments(payments, filters, { includeSecrets: true }));
    expect(revealed.map((day) => day.total)).toEqual([BigInt(200), BigInt(1350)]);
  });

  it("filters categories independently from groups, including unclassified and secrets", () => {
    const payments = [
      payment("trip-food", { groupId: "trip", categoryId: "food" }),
      payment("trip-transport", { groupId: "trip", categoryId: "transport" }),
      payment("other-food", { groupId: null, categoryId: "food" }),
      payment("unclassified", { groupId: "trip", categoryId: null }),
      payment("hidden-food", { groupId: "trip", categoryId: "food", isSecret: true }),
    ];
    expect(isPaymentSearchActive({ ...DEFAULT_PAYMENT_SEARCH_FILTERS, categoryId: "food" })).toBe(true);
    expect(filterPayments(payments, { ...DEFAULT_PAYMENT_SEARCH_FILTERS, categoryId: "food", groupId: "trip" }).map((item) => item.id)).toEqual(["trip-food"]);
    expect(filterPayments(payments, { ...DEFAULT_PAYMENT_SEARCH_FILTERS, categoryId: NO_CATEGORY_FILTER }).map((item) => item.id)).toEqual(["unclassified"]);
    expect(filterPayments(payments, { ...DEFAULT_PAYMENT_SEARCH_FILTERS, categoryId: "food", groupId: "trip" }, { includeSecrets: true }).map((item) => item.id)).toEqual(["hidden-food", "trip-food"]);
  });
  it("hides secrets from ordinary searches and includes them only with an explicit reveal", () => {
    const payments = [
      payment("regular", { title: "Coffee" }),
      payment("secret", { title: "Coffee", isSecret: true }),
      payment("secret-deleted", { title: "Coffee", isSecret: true, deletedAt: "2026-09-10T12:00:00.000Z" }),
    ];
    const search = { ...DEFAULT_PAYMENT_SEARCH_FILTERS, query: "coffee" };

    expect(isPaymentVisible(payments[1])).toBe(false);
    expect(isPaymentVisible(payments[1], true)).toBe(true);
    expect(filterPayments(payments, search).map((item) => item.id)).toEqual(["regular"]);
    expect(filterPayments(payments, search, { includeSecrets: true }).map((item) => item.id)).toEqual(["regular", "secret"]);
  });
  it("does not transform invalid amount input such as exponent notation", () => {
    expect(isPaymentAmountFilterValid("1e3")).toBe(false);
    expect(filterPayments([payment("one-thousand", { amount: 1000 }), payment("thirteen", { amount: 13 })], { ...DEFAULT_PAYMENT_SEARCH_FILTERS, minAmount: "1e3" }).map((item) => item.id)).toEqual(["one-thousand", "thirteen"]);
  });

  it("matches a partial title without regard to letter case", () => {
    const payments = [
      payment("coffee", { title: "Coffee beans" }),
      payment("tea", { title: "Tea" }),
      payment("deleted-coffee", { title: "Coffee archive", deletedAt: "2026-09-02T12:00:00.000Z" }),
    ];

    expect(filterPayments(payments, { ...DEFAULT_PAYMENT_SEARCH_FILTERS, query: "COFFEE" }).map((item) => item.id)).toEqual(["coffee"]);
  });

  it("combines amount, date, group, and archived payment method filters", () => {
    const payments = [
      payment("target", {
        amount: 1500,
        title: "ホテル代",
        groupId: "trip",
        paymentMethodId: "archived-method",
        paidAt: "2026-09-01T12:00:00.000Z",
      }),
      payment("wrong-amount", { amount: 900, title: "ホテル代", groupId: "trip", paymentMethodId: "archived-method" }),
      payment("wrong-date", { amount: 1500, title: "ホテル代", groupId: "trip", paymentMethodId: "archived-method", paidAt: "2026-09-04T12:00:00.000Z" }),
      payment("wrong-group", { amount: 1500, title: "ホテル代", groupId: "other", paymentMethodId: "archived-method" }),
    ];

    expect(
      filterPayments(payments, {
        ...DEFAULT_PAYMENT_SEARCH_FILTERS,
        query: "ホテル",
        minAmount: "1500",
        maxAmount: "1500",
        fromDate: "2026-09-01",
        toDate: "2026-09-02",
        groupId: "trip",
        paymentMethodId: "archived-method",
      }).map((item) => item.id),
    ).toEqual(["target"]);
  });

  it("supports explicit groupless filtering and omits logical deletes", () => {
    const payments = [
      payment("groupless"),
      payment("grouped", { groupId: "trip" }),
      payment("deleted-groupless", { deletedAt: "2026-09-02T12:00:00.000Z" }),
    ];

    expect(filterPayments(payments, { ...DEFAULT_PAYMENT_SEARCH_FILTERS, groupId: NO_GROUP_FILTER }).map((item) => item.id)).toEqual(["groupless"]);
  });

  it("returns the active history in date order when conditions are cleared", () => {
    const payments = [
      payment("older", { paidAt: "2026-08-30T12:00:00.000Z" }),
      payment("newer", { paidAt: "2026-09-03T12:00:00.000Z" }),
      payment("deleted", { deletedAt: "2026-09-04T12:00:00.000Z" }),
    ];

    expect(isPaymentSearchActive(DEFAULT_PAYMENT_SEARCH_FILTERS)).toBe(false);
    expect(filterPayments(payments, DEFAULT_PAYMENT_SEARCH_FILTERS).map((item) => item.id)).toEqual(["newer", "older"]);
    expect(isPaymentSearchActive({ ...DEFAULT_PAYMENT_SEARCH_FILTERS, groupId: ALL_FILTER })).toBe(false);
  });
});

it("orders by payment time, then registration time, then stable id", () => {
  const payments = [
    payment("b"), payment("a"),
    payment("new", { createdAt: "2026-09-01T12:00:01.000Z" }),
    payment("later", { paidAt: "2026-09-01T12:00:00.001Z" }),
  ];
  expect(filterPayments(payments, DEFAULT_PAYMENT_SEARCH_FILTERS).map(item => item.id)).toEqual(["later", "new", "a", "b"]);
});
