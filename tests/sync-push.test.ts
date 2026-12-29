import { describe, expect, it } from "vitest";
import { parsePushRequest, PushValidationError } from "../src/server/sync/push";

const timestamp = "2026-09-05T00:00:00.000Z";

function operation(overrides: Record<string, unknown> = {}) {
  return {
    id: "operation-1",
    type: "PAYMENT_UPSERT",
    entityId: "payment-1",
    createdAt: timestamp,
    payload: {
      id: "payment-1",
      amount: 1200,
      paymentMethodId: "method-1",
      title: "昼食",
      groupId: null,
      paidAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
      deletedAt: null,
      userId: "attacker-controlled-user-id",
    },
    ...overrides,
  };
}

describe("authenticated push payload validation", () => {
  it("parses supported operations without accepting a client user ID", () => {
    const result = parsePushRequest({ operations: [operation()] });

    expect(result.operations[0]).toMatchObject({
      id: "operation-1",
      type: "PAYMENT_UPSERT",
      entityId: "payment-1",
      payload: { id: "payment-1", amount: 1200 },
    });
    expect(result.operations[0].payload).not.toHaveProperty("userId");
  });

  it("accepts logical deletes and settings payloads", () => {
    const result = parsePushRequest({
      operations: [
        operation({
          id: "operation-delete",
          type: "PAYMENT_DELETE",
          payload: {
            ...operation().payload,
            deletedAt: timestamp,
          },
        }),
        {
          id: "operation-settings",
          type: "SETTINGS_UPSERT",
          entityId: "local",
          createdAt: timestamp,
          payload: {
            id: "local",
            currentGroupId: null,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        },
      ],
    });

    expect(result.operations).toHaveLength(2);
    const [deletedOperation, settingsOperation] = result.operations;
    if (deletedOperation.type !== "PAYMENT_DELETE") throw new Error("expected a payment delete");
    expect(deletedOperation.payload.deletedAt).toBe(timestamp);
    expect(settingsOperation.type).toBe("SETTINGS_UPSERT");
    if (settingsOperation.type !== "SETTINGS_UPSERT") throw new Error("expected a settings upsert");
    expect(settingsOperation.payload).toMatchObject({ id: "local", currentGroupId: null });
  });

  it("accepts zero payment values and rejects invalid amounts", () => {
    const upsert = (amount: unknown) =>
      parsePushRequest({ operations: [operation({ payload: { ...operation().payload, amount } })] });
    expect(upsert(0).operations[0]).toMatchObject({ payload: { amount: 0 } });
    expect(upsert(Number.MAX_SAFE_INTEGER).operations[0])
      .toMatchObject({ payload: { amount: Number.MAX_SAFE_INTEGER } });
    for (const amount of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "", "0", null, undefined]) {
      expect(() => upsert(amount)).toThrow("payload.amount");
    }
  });

  it("preserves whether a secret flag was explicitly supplied by a client", () => {
    const legacy = parsePushRequest({ operations: [operation()] }).operations[0];
    if (legacy.type !== "PAYMENT_UPSERT") throw new Error("expected payment");
    expect(legacy.payload.isSecret).toBeUndefined();

    const secret = parsePushRequest({ operations: [
      operation({ payload: { ...(operation().payload as object), isSecret: true } }),
    ] }).operations[0];
    if (secret.type !== "PAYMENT_UPSERT") throw new Error("expected payment");
    expect(secret.payload.isSecret).toBe(true);

    expect(() => parsePushRequest({ operations: [
      operation({ payload: { ...(operation().payload as object), isSecret: "true" } }),
    ] })).toThrow("payload.isSecret must be a boolean");
  });

  it("validates category writes and preserves legacy payment category omission", () => {
    const category = {
      id: "category-1", name: "交通費", isActive: true,
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    };
    const result = parsePushRequest({ operations: [
      operation({ id: "category-operation", type: "CATEGORY_UPSERT", entityId: "category-1", payload: category }),
      operation({ id: "categorized-payment", payload: { ...operation().payload, categoryId: "category-1" } }),
    ] });
    expect(result.operations[0]).toMatchObject({ type: "CATEGORY_UPSERT", payload: category });
    expect(result.operations[1]).toMatchObject({ type: "PAYMENT_UPSERT", payload: { categoryId: "category-1" } });

    const legacy = parsePushRequest({ operations: [operation()] }).operations[0];
    if (legacy.type !== "PAYMENT_UPSERT") throw new Error("expected payment");
    expect(legacy.payload.categoryId).toBeUndefined();
    const unclassified = parsePushRequest({ operations: [operation({ payload: { ...operation().payload, categoryId: null } })] }).operations[0];
    if (unclassified.type !== "PAYMENT_UPSERT") throw new Error("expected payment");
    expect(unclassified.payload.categoryId).toBeNull();

    expect(() => parsePushRequest({ operations: [operation({ payload: { ...operation().payload, categoryId: 123 } })] })).toThrow("payload.categoryId");
    expect(() => parsePushRequest({ operations: [operation({ id: "bad-category", type: "CATEGORY_UPSERT", entityId: "category-1", payload: { ...category, name: "  " } })] })).toThrow("payload.name must not be blank");
    expect(() => parsePushRequest({ operations: [operation({ id: "bad-category-active", type: "CATEGORY_DELETE", entityId: "category-1", payload: { ...category, isActive: "true" } })] })).toThrow("payload.isActive must be a boolean");
  });

  it("validates the optional group status version", () => {
    const group = {
      id: "group-1", name: "旅行", status: "active",
      createdAt: timestamp, updatedAt: timestamp, statusUpdatedAt: timestamp, deletedAt: null,
    };
    const parsed = parsePushRequest({ operations: [
      operation({ id: "group-operation", type: "GROUP_UPSERT", entityId: "group-1", payload: group }),
    ] }).operations[0];
    expect(parsed).toMatchObject({ type: "GROUP_UPSERT", payload: { statusUpdatedAt: timestamp } });

    const { statusUpdatedAt: _statusUpdatedAt, ...legacyGroup } = group;
    const legacy = parsePushRequest({ operations: [
      operation({ id: "legacy-group-operation", type: "GROUP_UPSERT", entityId: "group-1", payload: legacyGroup }),
    ] }).operations[0];
    if (legacy.type !== "GROUP_UPSERT") throw new Error("expected a group upsert");
    expect(legacy.payload.statusUpdatedAt).toBeUndefined();

    expect(() => parsePushRequest({ operations: [
      operation({
        id: "bad-group-operation", type: "GROUP_UPSERT", entityId: "group-1",
        payload: { ...group, statusUpdatedAt: "not-a-date" },
      }),
    ] })).toThrow("payload.statusUpdatedAt");
  });

  it("validates recurring occurrence skip identities", () => {
    const skip = {
      id: "recurring-skip:rule-1:2024-01-31",
      recurringPaymentId: "rule-1",
      occurrenceDate: "2024-01-31",
      isSkipped: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      deletedAt: null,
    };
    const parsed = parsePushRequest({ operations: [
      operation({ id: "skip-operation", type: "RECURRING_SKIP_UPSERT", entityId: skip.id, payload: skip }),
    ] }).operations[0];
    expect(parsed).toMatchObject({ type: "RECURRING_SKIP_UPSERT", payload: { isSkipped: true } });

    expect(() => parsePushRequest({ operations: [
      operation({ id: "bad-skip-id", type: "RECURRING_SKIP_UPSERT", entityId: "wrong", payload: { ...skip, id: "wrong" } }),
    ] })).toThrow("skip identity");
    expect(() => parsePushRequest({ operations: [
      operation({ id: "bad-skip-date", type: "RECURRING_SKIP_UPSERT", entityId: skip.id, payload: { ...skip, occurrenceDate: "2024-02-30" } }),
    ] })).toThrow("occurrenceDate");
    expect(() => parsePushRequest({ operations: [
      operation({ id: "bad-skip-flag", type: "RECURRING_SKIP_UPSERT", entityId: skip.id, payload: { ...skip, isSkipped: "true" } }),
    ] })).toThrow("isSkipped");
  });

  it("validates payment presets and their ordered items", () => {
    const preset = {
      id: "preset-1", name: "通勤", isActive: true,
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
      items: [
        { id: "out", title: "行き", amount: 210, paymentMethodId: "method-1", categoryId: null, groupId: null, isSecret: false },
        { id: "back", title: "帰り", amount: 250, paymentMethodId: "method-1", categoryId: null, groupId: null, isSecret: true },
      ],
    };
    const parsed = parsePushRequest({ operations: [
      operation({ id: "preset-operation", type: "PRESET_UPSERT", entityId: "preset-1", payload: preset }),
    ] }).operations[0];
    expect(parsed).toMatchObject({ type: "PRESET_UPSERT", payload: { name: "通勤", items: preset.items } });

    expect(() => parsePushRequest({ operations: [
      operation({ id: "bad-preset", type: "PRESET_UPSERT", entityId: "preset-1", payload: { ...preset, items: [] } }),
    ] })).toThrow("payload.items");
    expect(() => parsePushRequest({ operations: [
      operation({ id: "bad-preset", type: "PRESET_UPSERT", entityId: "preset-1", payload: { ...preset, items: [preset.items[0], preset.items[0]] } }),
    ] })).toThrow("duplicate IDs");
    const upsertAmount = (amount: unknown) => parsePushRequest({ operations: [
      operation({ id: "preset-amount", type: "PRESET_UPSERT", entityId: "preset-1", payload: { ...preset, items: [{ ...preset.items[0], amount }] } }),
    ] }).operations[0];
    expect(upsertAmount(0)).toMatchObject({ payload: { items: [{ amount: 0 }] } });
    expect(upsertAmount(Number.MAX_SAFE_INTEGER)).toMatchObject({ payload: { items: [{ amount: Number.MAX_SAFE_INTEGER }] } });
    for (const amount of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "", "0", null, undefined]) {
      expect(() => upsertAmount(amount)).toThrow("payload.items[0].amount");
    }
  });

  it("validates recurring rules, calendar dates, and the linked occurrence pair", () => {
    const rule = {
      id: "rule-1", name: "毎月の会費", amount: 1200, amountType: "fixed",
      paymentMethodId: "method-1", groupId: null, categoryId: null,
      startDate: "2024-01-31", endDate: null, frequency: "monthly", isActive: true,
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    };
    const upsert = (payload: Record<string, unknown>) => operation({
      type: "RECURRING_UPSERT", entityId: "rule-1", payload,
    });
    const parsed = parsePushRequest({ operations: [upsert(rule)] }).operations[0];
    expect(parsed).toMatchObject({ type: "RECURRING_UPSERT", payload: rule });

    const legacy = parsePushRequest({ operations: [operation()] }).operations[0];
    if (legacy.type !== "PAYMENT_UPSERT") throw new Error("expected payment");
    expect(legacy.payload.recurringPaymentId).toBeUndefined();
    expect(legacy.payload.recurringOccurrenceDate).toBeUndefined();
    const linked = parsePushRequest({ operations: [operation({
      payload: {
        ...operation().payload, recurringPaymentId: "rule-1", recurringOccurrenceDate: "2024-02-29",
      },
    })] }).operations[0];
    expect(linked).toMatchObject({ payload: { recurringPaymentId: "rule-1", recurringOccurrenceDate: "2024-02-29" } });

    expect(() => parsePushRequest({ operations: [upsert({ ...rule, amount: null })] })).toThrow("payload.amount");
    expect(parsePushRequest({ operations: [upsert({ ...rule, amount: 0 })] }).operations[0])
      .toMatchObject({ payload: { amountType: "fixed", amount: 0 } });
    expect(parsePushRequest({ operations: [upsert({ ...rule, amount: Number.MAX_SAFE_INTEGER })] }).operations[0])
      .toMatchObject({ payload: { amountType: "fixed", amount: Number.MAX_SAFE_INTEGER } });
    expect(parsePushRequest({ operations: [upsert({ ...rule, amountType: "variable", amount: 0 })] }).operations[0])
      .toMatchObject({ payload: { amountType: "variable", amount: 0 } });
    for (const amount of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "", "0", undefined]) {
      expect(() => parsePushRequest({ operations: [upsert({ ...rule, amount })] })).toThrow("payload.amount");
    }
    for (const startDate of ["2025-02-29", "1969-12-31"]) {
      expect(() => parsePushRequest({ operations: [upsert({ ...rule, startDate })] })).toThrow("payload.startDate");
    }
    expect(() => parsePushRequest({ operations: [upsert({ ...rule, endDate: "2023-12-31" })] })).toThrow("payload.endDate");
    expect(() => parsePushRequest({ operations: [upsert({ ...rule, frequency: "hourly" })] })).toThrow("payload.frequency");
    const parseSchedule = (frequency: string, schedule: unknown) =>
      parsePushRequest({ operations: [upsert({ ...rule, frequency, schedule })] }).operations[0];
    for (const [frequency, schedule] of [
      ["daily", { interval: 3 }],
      ["weekly", { interval: 2, weekdays: [1, 4] }],
      ["monthly", { interval: 2, monthDay: "last" }],
      ["yearly", { interval: 4 }],
    ] as const) {
      expect(parseSchedule(frequency, schedule)).toMatchObject({ payload: { frequency, schedule } });
    }
    for (const schedule of [null, {}, { interval: 0 }, { interval: 1.5 }, { interval: 10000 },
      { interval: 1, weekdays: [] }, { interval: 1, weekdays: [4, 4] }, { interval: 1, weekdays: [7] }, { interval: 1, monthDay: 1 }]) {
      expect(() => parseSchedule("weekly", schedule)).toThrow("payload.schedule");
    }
    expect(() => parseSchedule("monthly", { interval: 1, monthDay: 32 })).toThrow("payload.schedule");
    expect(() => parsePushRequest({ operations: [operation({ payload: { ...operation().payload, recurringPaymentId: "rule-1" } })] })).toThrow("recurrence fields");
    expect(() => parsePushRequest({ operations: [operation({ payload: { ...operation().payload, recurringPaymentId: "rule-1", recurringOccurrenceDate: "2024-02-30" } })] })).toThrow("payload.recurringOccurrenceDate");
    expect(parsePushRequest({ operations: [upsert({ ...rule, amountType: "variable", amount: null })] }).operations[0])
      .toMatchObject({ payload: { amountType: "variable", amount: null } });
  });

  it("rejects malformed operations before opening a database transaction", () => {
    expect(() =>
      parsePushRequest({
        operations: [operation({ entityId: "another-payment" })],
      }),
    ).toThrow(PushValidationError);

    expect(() =>
      parsePushRequest({
        operations: [operation({ type: "UNSUPPORTED" })],
      }),
    ).toThrow("operation.type is not supported");
  });

  it("rejects duplicate operation IDs", () => {
    expect(() => parsePushRequest({ operations: [operation(), operation()] })).toThrow(
      "request.operations must not contain duplicate IDs",
    );
  });
});
