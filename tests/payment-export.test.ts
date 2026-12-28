import { describe, expect, it } from "vitest";
import { buildPaymentExportData, serializePaymentExportCsv, serializePaymentExportJson } from "../src/lib/payment-export";
import type { Category, Group, Payment, PaymentMethod, PaymentPreset, RecurringOccurrenceSkip, RecurringPayment, UserSettings } from "../src/lib/types";

function payment(id: string, overrides: Partial<Payment> = {}): Payment {
  const timestamp = "2026-09-09T12:00:00.000Z";
  return {
    id,
    amount: 1280,
    paymentMethodId: "archived-method",
    title: "昼食, \"定食\"\r\n2行目",
    groupId: "trip",
    categoryId: "archived-category",
    recurringPaymentId: null,
    recurringOccurrenceDate: null,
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
];

const categories: Category[] = [
  { id: "archived-category", name: "食費", isActive: false, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null },
];

const paymentMethods: PaymentMethod[] = [
  { id: "archived-method", name: "旧カード", sortOrder: 0, isActive: false, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null },
];

const recurringPayments: RecurringPayment[] = [{
  id: "recurring-rent", name: "家賃", amount: 50000, amountType: "fixed", recordingMode: "automatic",
  paymentMethodId: "archived-method", groupId: "trip", categoryId: "archived-category",
  startDate: "2026-01-31", endDate: null, frequency: "monthly", isActive: false,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null,
}];

const paymentPresets: PaymentPreset[] = [{
  id: "preset-commute", name: "通勤", isActive: true,
  items: [{ id: "out", title: "行き", amount: 210, paymentMethodId: "archived-method", categoryId: "archived-category", groupId: "trip", isSecret: false }],
  statusUpdatedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null,
}];

const recurringOccurrenceSkips: RecurringOccurrenceSkip[] = [{
  id: "recurring-skip:recurring-rent:2026-01-31",
  recurringPaymentId: "recurring-rent",
  occurrenceDate: "2026-01-31",
  isSkipped: true,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null,
}];

const settings: UserSettings = { id: "local", currentGroupId: "trip", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };

describe("payment export", () => {
  it("builds an import-ready snapshot with readable relation names", () => {
    const activePayment = payment("active");
    const deletedPayment = payment("deleted", { deletedAt: "2026-09-09T13:00:00.000Z" });
    const data = buildPaymentExportData([activePayment, deletedPayment], groups, paymentMethods, settings, "2026-09-09T15:00:00.000Z", categories, recurringPayments, paymentPresets, recurringOccurrenceSkips);

    expect(data).toEqual({
      schemaVersion: 6,
      exportedAt: "2026-09-09T15:00:00.000Z",
      payments: [{ ...activePayment, groupName: "京都旅行", paymentMethodName: "旧カード", categoryName: "食費" }],
      groups,
      categories,
      recurringPayments: recurringPayments.map((rule) => ({ ...rule, presetId: null })),
      recurringOccurrenceSkips,
      paymentPresets,
      paymentMethods,
      settings,
    });
    expect(activePayment).toEqual(payment("active"));
  });

  it("quotes CSV values so commas, quotes, and newlines stay in one row", () => {
    const data = buildPaymentExportData([payment("csv")], groups, paymentMethods, settings, "2026-09-09T15:00:00.000Z", categories);
    const csv = serializePaymentExportCsv(data);

    expect(csv.startsWith("\uFEFF\"id\",\"amount\",\"paidAt\"")).toBe(true);
    expect(csv).toContain("\"昼食, \"\"定食\"\"\r\n2行目\"");
    expect(csv).toContain('"categoryId","categoryName"');
    expect(csv).toContain('"archived-category","食費"');
    expect(csv.endsWith("\r\n")).toBe(true);
  });

  it("prefixes formula-like free text before writing CSV", () => {
    const formulaPayments = ["=1+1", "+SUM(A1)", "-10", "@command"].map((title, index) => payment(`formula-${index}`, { title }));
    const csv = serializePaymentExportCsv(buildPaymentExportData(formulaPayments, groups, paymentMethods, settings, "2026-09-09T15:00:00.000Z", categories));

    for (const title of ["=1+1", "+SUM(A1)", "-10", "@command"]) expect(csv).toContain(`"'${title}"`);
  });

  it("serializes valid JSON that can be read back without changing the snapshot", () => {
    const data = buildPaymentExportData([payment("json")], groups, paymentMethods, settings, "2026-09-09T15:00:00.000Z", categories);

    expect(JSON.parse(serializePaymentExportJson(data))).toEqual(data);
  });

  it("backs up archived categories even when there are no payments", () => {
    const data = buildPaymentExportData([], [], [], null, "2026-09-09T15:00:00.000Z", categories);
    expect(JSON.parse(serializePaymentExportJson(data))).toMatchObject({
      schemaVersion: 6,
      payments: [],
      categories: [{ id: "archived-category", isActive: false }],
      recurringPayments: [],
    });
  });

  it("always backs up secret payments in JSON, but excludes them from CSV unless explicitly requested", () => {
    const visible = payment("visible-export");
    const secret = payment("secret-export", { isSecret: true });
    const data = buildPaymentExportData([visible, secret], groups, paymentMethods, settings, "2026-09-09T15:00:00.000Z", categories);
    const json = JSON.parse(serializePaymentExportJson(data));
    expect(json.payments).toEqual([
      expect.objectContaining({ id: visible.id, isSecret: false }),
      expect.objectContaining({ id: secret.id, isSecret: true }),
    ]);

    const defaultCsv = serializePaymentExportCsv(data);
    expect(defaultCsv).toContain('"visible-export"');
    expect(defaultCsv).not.toContain('"secret-export"');
    expect(defaultCsv).toContain('"isSecret"');
    const inclusiveCsv = serializePaymentExportCsv(data, { includeSecret: true });
    expect(inclusiveCsv).toContain('"visible-export"');
    expect(inclusiveCsv).toContain('"secret-export"');
    expect(inclusiveCsv).toContain('"true"');
  });

  it("exports legacy payments missing the secret flag as non-secret", () => {
    const legacy = payment("legacy-export");
    delete (legacy as Partial<Payment>).isSecret;
    const data = buildPaymentExportData([legacy], groups, paymentMethods, settings, "2026-09-09T15:00:00.000Z", categories);
    expect(data.payments[0].isSecret).toBe(false);
    expect(serializePaymentExportCsv(data)).toContain('"legacy-export"');
  });

  it("normalizes old local records without categoryId to uncategorized in the snapshot", () => {
    const legacy = payment("pre-category-export");
    delete (legacy as Partial<Payment>).categoryId;
    const data = buildPaymentExportData([legacy], groups, paymentMethods, settings, "2026-09-09T15:00:00.000Z", categories);
    expect(data.payments[0]).toMatchObject({ categoryId: null, categoryName: null });
    expect(data.categories).toEqual(categories);
  });

  it("escapes formula-like category names and preserves archived category names in CSV", () => {
    const dangerousCategory = { ...categories[0], name: "=WEBSERVICE()" };
    const csv = serializePaymentExportCsv(buildPaymentExportData([payment("danger")], groups, paymentMethods, settings, "2026-09-09T15:00:00.000Z", [dangerousCategory]));
    expect(csv).toContain('"\'=WEBSERVICE()"');
  });

  it("exports recurring rules and deleted occurrence tombstones in JSON, never deleted rows in CSV", () => {
    const recorded = payment("recurring:recurring-rent:2026-01-31", {
      recurringPaymentId: recurringPayments[0].id,
      recurringOccurrenceDate: "2026-01-31",
      deletedAt: "2026-02-01T00:00:00.000Z",
    });
    const ordinaryDeleted = payment("ordinary-deleted", { deletedAt: "2026-02-01T00:00:00.000Z" });
    const data = buildPaymentExportData([recorded, ordinaryDeleted], groups, paymentMethods, settings, "2026-09-09T15:00:00.000Z", categories, recurringPayments);

    expect(data.schemaVersion).toBe(6);
    expect(data.recurringPayments).toEqual(recurringPayments.map((rule) => ({ ...rule, presetId: null })));
    expect(recurringPayments[0]).not.toHaveProperty("presetId");
    expect(data.payments).toEqual([expect.objectContaining({
      id: recorded.id,
      recurringPaymentId: recorded.recurringPaymentId,
      recurringOccurrenceDate: recorded.recurringOccurrenceDate,
      deletedAt: recorded.deletedAt,
    })]);
    expect(serializePaymentExportCsv(data)).not.toContain(recorded.id);
    expect(serializePaymentExportJson(data)).toContain('"recurringPaymentId": "recurring-rent"');
  });
});
