import { describe, expect, it } from "vitest";
import {
  compareSyncPositions,
  decodeCursor,
  encodeCursor,
  isAfterCursor,
  type SyncPosition,
} from "@/server/sync/pull";
import { parseSyncPullResponse, parseSyncPushResponse } from "@/lib/sync";

const timestamp = "2026-09-07T00:00:00.000Z";

const position = (kind: SyncPosition["kind"], id: string, syncVersion = BigInt(1)): SyncPosition => ({
  kind,
  id,
  syncVersion,
});

describe("sync pull cursor", () => {
  it("round-trips a canonical cursor and only returns later positions", () => {
    const current = position("groups", "group-1");
    const encoded = encodeCursor(current);
    const cursor = decodeCursor(encoded);

    expect(cursor).toEqual({
      version: 2,
      syncVersion: "1",
    });
    expect(isAfterCursor(current, cursor)).toBe(false);
    expect(isAfterCursor(position("groups", "group-2", BigInt(2)), cursor)).toBe(true);
    expect(isAfterCursor(position("paymentMethods", "method-1", BigInt(2)), cursor)).toBe(true);
  });

  it("orders positions by the server sequence", () => {
    const groupsPosition = position("groups", "same-id", BigInt(1));
    const methodsPosition = position("paymentMethods", "same-id", BigInt(2));

    expect(compareSyncPositions(groupsPosition, methodsPosition)).toBeLessThan(0);
    expect(isAfterCursor(methodsPosition, decodeCursor(encodeCursor(groupsPosition)))).toBe(true);
    expect(compareSyncPositions(position("groups", "tie", BigInt(1)), position("categories", "tie", BigInt(1)))).toBeLessThan(0);
    expect(compareSyncPositions(position("categories", "tie", BigInt(1)), position("payments", "tie", BigInt(1)))).toBeLessThan(0);
  });

  it("rejects malformed or non-canonical cursors", () => {
    expect(() => decodeCursor("not-a-cursor")).toThrow("valid opaque cursor");
    const invalidVersion = Buffer.from(JSON.stringify({ version: 1, syncVersion: "1" }), "utf8").toString("base64url");
    expect(() => decodeCursor(invalidVersion)).toThrow("valid opaque cursor");
    const invalidSyncVersion = Buffer.from(JSON.stringify({ version: 2, syncVersion: "0" }), "utf8").toString("base64url");
    expect(() => decodeCursor(invalidSyncVersion)).toThrow("valid sync version");
  });

  it("validates pull changes before they reach IndexedDB", () => {
    const response = parseSyncPullResponse({
      changes: [{
        type: "PAYMENT_DELETE",
        entityId: "payment-1",
        payload: {
          id: "payment-1",
          amount: 100,
          paymentMethodId: "method-1",
          title: null,
          groupId: null,
          paidAt: "2026-09-07T00:00:00.000Z",
          createdAt: "2026-09-07T00:00:00.000Z",
          updatedAt: "2026-09-07T00:01:00.000Z",
          deletedAt: "2026-09-07T00:01:00.000Z",
        },
      }],
      nextCursor: "opaque-cursor",
      hasMore: false,
    });

    expect(response.changes[0].type).toBe("PAYMENT_DELETE");
    if (response.changes[0].type !== "PAYMENT_DELETE") throw new Error("expected payment delete");
    expect(response.changes[0].payload).not.toHaveProperty("isSecret");
    expect(response.changes[0].payload).not.toHaveProperty("categoryId");
    const explicit = parseSyncPullResponse({
      changes: [{ ...response.changes[0], payload: { ...response.changes[0].payload, isSecret: true, categoryId: "food" } }],
      nextCursor: null,
      hasMore: false,
    });
    if (explicit.changes[0].type !== "PAYMENT_DELETE") throw new Error("expected payment delete");
    expect(explicit.changes[0].payload.isSecret).toBe(true);
    expect(explicit.changes[0].payload.categoryId).toBe("food");
    expect(() => parseSyncPullResponse({
      changes: [{ ...response.changes[0], payload: { ...response.changes[0].payload, isSecret: "true" } }],
      nextCursor: null,
      hasMore: false,
    })).toThrow("change.payload.isSecret must be a boolean");
    expect(() => parseSyncPullResponse({
      changes: [{ ...response.changes[0], payload: { ...response.changes[0].payload, categoryId: false } }],
      nextCursor: null,
      hasMore: false,
    })).toThrow("change.payload.categoryId");
    expect(() => parseSyncPullResponse({ changes: [], nextCursor: null, hasMore: "false" })).toThrow("hasMore");
  });

  it("accepts category archive and delete changes with validated ownership-neutral payloads", () => {
    const timestamp = "2026-09-07T00:00:00.000Z";
    const payload = { id: "food", name: "食費", isActive: false, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
    const result = parseSyncPullResponse({ changes: [{ type: "CATEGORY_UPSERT", entityId: "food", payload }], nextCursor: null, hasMore: false });
    expect(result.changes).toEqual([{ type: "CATEGORY_UPSERT", entityId: "food", payload }]);
    const deleted = parseSyncPushResponse({ accepted: [], changes: [{ type: "CATEGORY_DELETE", entityId: "food", payload: { ...payload, deletedAt: timestamp } }] });
    expect(deleted.changes[0].type).toBe("CATEGORY_DELETE");
    expect(() => parseSyncPullResponse({ changes: [{ type: "CATEGORY_UPSERT", entityId: "food", payload: { ...payload, isActive: "false" } }], nextCursor: null, hasMore: false })).toThrow("change.payload.isActive must be a boolean");
  });

  it("validates recurring rules and occurrence linkage before applying server changes", () => {
    const timestamp = "2026-09-07T00:00:00.000Z";
    const rule = {
      id: "monthly-rent", name: "家賃", amount: 80000, amountType: "fixed", recordingMode: "automatic",
      paymentMethodId: "cash", groupId: null, categoryId: null,
      frequency: "monthly", startDate: "2026-01-31", endDate: null, isActive: true,
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    };
    const changes = [{ type: "RECURRING_UPSERT", entityId: rule.id, payload: rule }];
    expect(parseSyncPullResponse({ changes, nextCursor: null, hasMore: false }).changes).toEqual(changes);
    expect(() => parseSyncPullResponse({ changes: [{ ...changes[0], payload: { ...rule, startDate: "2026-02-30" } }], nextCursor: null, hasMore: false })).toThrow("startDate");
    expect(() => parseSyncPullResponse({ changes: [{ ...changes[0], payload: { ...rule, amount: null } }], nextCursor: null, hasMore: false })).toThrow("fixed recurring amount");

    const pullSchedule = (schedule: unknown) => parseSyncPullResponse({
      changes: [{ ...changes[0], payload: { ...rule, schedule } }], nextCursor: null, hasMore: false,
    });
    const schedule = { interval: 2, monthDay: "last" };
    expect(pullSchedule(schedule).changes[0]).toMatchObject({ payload: { schedule } });
    expect(() => pullSchedule({ interval: 1, weekdays: [4] })).toThrow("schedule");
    expect(() => pullSchedule({ interval: 0 })).toThrow("schedule");

    const payment = {
      id: "recurring:monthly-rent:2026-01-31", amount: 80000, title: "家賃",
      paymentMethodId: "cash", groupId: null, categoryId: null, isSecret: false,
      recurringPaymentId: "monthly-rent", recurringOccurrenceDate: "2026-01-31",
      paidAt: timestamp, createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    };
    expect(parseSyncPullResponse({ changes: [{ type: "PAYMENT_UPSERT", entityId: payment.id, payload: payment }], nextCursor: null, hasMore: false }).changes[0]).toMatchObject({ payload: { recurringPaymentId: "monthly-rent", recurringOccurrenceDate: "2026-01-31" } });
    expect(() => parseSyncPullResponse({ changes: [{ type: "PAYMENT_UPSERT", entityId: payment.id, payload: { ...payment, recurringOccurrenceDate: null } }], nextCursor: null, hasMore: false })).toThrow("recurring identity");
  });

  it("validates preset pull payloads and legacy status versions", () => {
    const preset = {
      id: "preset-1", name: "通勤", isActive: true,
      statusUpdatedAt: timestamp, createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
      items: [{ id: "line", title: "行き", amount: 210, paymentMethodId: "cash", categoryId: null, groupId: null, isSecret: false }],
    };
    const parsed = parseSyncPullResponse({
      changes: [{ type: "PRESET_UPSERT", entityId: preset.id, payload: preset }],
      nextCursor: null,
      hasMore: false,
    }).changes[0];
    expect(parsed).toMatchObject({ payload: { items: preset.items, statusUpdatedAt: timestamp } });

    const { statusUpdatedAt: _statusUpdatedAt, ...legacy } = preset;
    expect(parseSyncPullResponse({
      changes: [{ type: "PRESET_UPSERT", entityId: preset.id, payload: legacy }],
      nextCursor: null,
      hasMore: false,
    }).changes[0]).toMatchObject({ payload: { statusUpdatedAt: timestamp } });
    expect(() => parseSyncPullResponse({
      changes: [{ type: "PRESET_UPSERT", entityId: preset.id, payload: { ...preset, items: [] } }],
      nextCursor: null,
      hasMore: false,
    })).toThrow("items");
  });

  it("preserves zero and safe integers in payment, recurring and preset pull/push responses", () => {
    const common = { createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
    const payment = { ...common, id: "zero", title: null, paymentMethodId: "cash", groupId: null, categoryId: null,
      isSecret: false, paidAt: timestamp };
    const recurring = { ...common, id: "zero-rule", name: "無料", amountType: "fixed", recordingMode: "automatic",
      paymentMethodId: "cash", groupId: null, categoryId: null, startDate: "2026-09-07", endDate: null,
      frequency: "daily", isActive: true };
    const preset = { ...common, id: "zero-preset", name: "無料", statusUpdatedAt: timestamp, isActive: true };
    function changes(amount: unknown) {
      return [
        { type: "PAYMENT_UPSERT", entityId: payment.id, payload: { ...payment, amount } },
        { type: "RECURRING_UPSERT", entityId: recurring.id, payload: { ...recurring, amount } },
        { type: "PRESET_UPSERT", entityId: preset.id, payload: { ...preset,
          items: [{ id: "free-line", title: "無料", paymentMethodId: "cash", groupId: null, categoryId: null, isSecret: false, amount }] },
        },
      ];
    }
    for (const amount of [0, Number.MAX_SAFE_INTEGER]) {
      const batch = changes(amount);
      expect(parseSyncPullResponse({ changes: batch, nextCursor: null, hasMore: false }).changes).toMatchObject(batch);
      expect(parseSyncPushResponse({ accepted: [], changes: batch }).changes).toMatchObject(batch);
    }
    for (const amount of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "", "0"]) {
      for (const change of changes(amount)) {
        expect(() => parseSyncPullResponse({ changes: [change], nextCursor: null, hasMore: false })).toThrow("amount");
        expect(() => parseSyncPushResponse({ accepted: [], changes: [change] })).toThrow("amount");
      }
    }
  });

  it("validates recurring occurrence skip pull payloads", () => {
    const skip = {
      id: "recurring-skip:rule-1:2026-01-31",
      recurringPaymentId: "rule-1",
      occurrenceDate: "2026-01-31",
      isSkipped: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      deletedAt: null,
    };
    expect(parseSyncPullResponse({
      changes: [{ type: "RECURRING_SKIP_UPSERT", entityId: skip.id, payload: skip }],
      nextCursor: null,
      hasMore: false,
    }).changes[0]).toMatchObject({ payload: { isSkipped: true } });
    expect(() => parseSyncPullResponse({
      changes: [{ type: "RECURRING_SKIP_UPSERT", entityId: "wrong", payload: { ...skip, id: "wrong" } }],
      nextCursor: null,
      hasMore: false,
    })).toThrow("skip identity");
  });

  it("validates authoritative changes in a push response", () => {
    const response = parseSyncPushResponse({
      accepted: ["operation-1"],
      changes: [{
        type: "GROUP_UPSERT",
        entityId: "group-1",
        payload: {
          id: "group-1",
          name: "仕事",
          status: "active",
          createdAt: "2026-09-07T00:00:00.000Z",
          updatedAt: "2026-09-07T00:01:00.000Z",
          deletedAt: null,
        },
      }],
    });

    expect(response.accepted).toEqual(["operation-1"]);
    expect(response.changes[0].entityId).toBe("group-1");
    expect(() => parseSyncPushResponse({ accepted: ["operation-1"], changes: [] })).not.toThrow();
  });
});
