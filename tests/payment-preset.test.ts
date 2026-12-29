import { comparePayments } from "../src/lib/payment";
import { buildPaymentExportData } from "../src/lib/payment-export";
import { parsePaymentBackup } from "../src/lib/payment-import";
import { describe, expect, it } from "vitest";
import { buildPresetPayments, presetExecutionError, presetPaymentId, resolvePresetItems } from "../src/lib/payment-preset";
import type { Category, Group, PaymentMethod, PaymentPreset } from "../src/lib/types";

const timestamp = "2026-09-09T12:00:00.000Z";
const methods: PaymentMethod[] = [
  { id: "cash", name: "現金", sortOrder: 0, isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
  { id: "archived-card", name: "旧カード", sortOrder: 1, isActive: false, createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
];
const groups: Group[] = [
  { id: "trip", name: "旅行", status: "active", statusUpdatedAt: timestamp, createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
  { id: "old-trip", name: "旧旅行", status: "archived", statusUpdatedAt: timestamp, createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
];
const categories: Category[] = [
  { id: "food", name: "食費", isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
  { id: "old-food", name: "旧食費", isActive: false, createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
];

function preset(overrides: Partial<PaymentPreset> = {}): PaymentPreset {
  return {
    id: "preset",
    name: "通勤",
    items: [
      { id: "out", title: "行き", amount: 210, paymentMethodId: "cash", groupId: "trip", categoryId: "food", isSecret: false },
      { id: "back", title: "帰り", amount: 250, paymentMethodId: "cash", groupId: null, categoryId: null, isSecret: true },
    ],
    isActive: true,
    statusUpdatedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    deletedAt: null,
    ...overrides,
  };
}

describe("payment preset execution", () => {
  it("creates zero-valued included lines from definitions and overrides but not excluded lines", () => {
    const definition = preset();
    definition.items[0].amount = 0;
    const refs = { paymentMethods: methods, groups, categories };
    const resolved = resolvePresetItems(definition, refs, { back: { amount: 0 } });
    expect(presetExecutionError(resolved)).toBeNull();
    expect(buildPresetPayments({ items: resolved, executionId: "zero", paidAt: timestamp, timestamp })
      .map(({ amount }) => amount)).toEqual([0, 0]);
    const excluded = resolvePresetItems(definition, refs, { back: { included: false, amount: NaN } });
    expect(buildPresetPayments({ items: excluded, executionId: "one-zero", paidAt: timestamp, timestamp })).toHaveLength(1);
    for (const amount of [NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = resolvePresetItems(definition, refs, { out: { amount } });
      expect(presetExecutionError(invalid)).toContain("0円以上");
    }
  });

  it("resolves active references and applies temporary amount overrides", () => {
    const resolved = resolvePresetItems(preset(), { paymentMethods: methods, groups, categories }, {
      out: { amount: 300 },
      back: { included: false },
    });
    expect(resolved[0]).toMatchObject({ title: "行き", amount: 300, groupId: "trip", categoryId: "food", included: true, warnings: [], error: null });
    expect(resolved[1]).toMatchObject({ included: false, error: null });

    const payments = buildPresetPayments({ items: resolved, executionId: "run-1", paidAt: "2026-09-09T15:00:00.000Z", timestamp });
    expect(payments).toEqual([expect.objectContaining({
      id: presetPaymentId("run-1", "out"),
      amount: 300,
      title: "行き",
      groupId: "trip",
      categoryId: "food",
      isSecret: false,
      paidAt: "2026-09-09T15:00:00.000Z",
    })]);
  });

  it("falls back safely for archived optional references and blocks unavailable methods", () => {
    const items = preset().items.map((item) => ({
      ...item,
      groupId: "old-trip",
      categoryId: "old-food",
    }));
    const resolved = resolvePresetItems(preset({ items }), { paymentMethods: methods, groups, categories });
    expect(resolved[0]).toMatchObject({ groupId: null, categoryId: null, error: null });
    expect(resolved[0].warnings).toHaveLength(2);
    expect(presetExecutionError(resolved)).toBeNull();

    const blocked = resolvePresetItems(preset({
      items: [{ ...items[0], paymentMethodId: "archived-card" }],
    }), { paymentMethods: methods, groups, categories });
    expect(blocked[0].error).toContain("アーカイブ済み");
    expect(() => buildPresetPayments({ items: blocked, executionId: "run", paidAt: timestamp, timestamp })).toThrow("アーカイブ済み");

    const excluded = resolvePresetItems(preset({
      items: [{ ...items[0], paymentMethodId: "archived-card" }],
    }), { paymentMethods: methods, groups, categories }, { out: { included: false } });
    expect(presetExecutionError(excluded)).toBe("登録する明細を1件以上選んでください。");
  });
});

it("restores preset order after JSON backup and rejects invalid positions", () => {
  const items = resolvePresetItems(preset(), { paymentMethods: methods, groups, categories });
  const payments = buildPresetPayments({ items, executionId: "run", paidAt: timestamp, timestamp });
  const backup = buildPaymentExportData(payments, groups, methods, null, timestamp, categories);
  const restored = parsePaymentBackup(JSON.parse(JSON.stringify(backup)));
  if (!restored.ok) throw new Error(restored.error);
  expect([...restored.data.payments].reverse().sort(comparePayments).map(item => item.presetItemOrder)).toEqual([0, 1]);
  expect(parsePaymentBackup({ ...backup, payments: [{ ...payments[0], presetItemOrder: 30 }] }).ok).toBe(false);
});
