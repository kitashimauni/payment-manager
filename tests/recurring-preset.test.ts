import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePresetItems } from "../src/lib/payment-preset";
import { recurringOccurrenceSkipId } from "../src/lib/recurring";
import type { PaymentPreset, RecurringPayment } from "../src/lib/types";

const at = "2026-12-24T12:00:00.000Z";
const day = "2026-12-24";
const ruleId = "recurring-preset-rule";

describe("scheduled preset occurrence", () => {
  let db: typeof import("../src/lib/db");
  beforeEach(async () => {
    const windowMock = new EventTarget();
    Object.defineProperty(windowMock, "indexedDB", { value: new IDBFactory() });
    vi.stubGlobal("window", windowMock);
    vi.resetModules();
    db = await import("../src/lib/db");
    await db.seedDefaultData();
  });
  afterEach(() => vi.unstubAllGlobals());

  async function setup() {
    const preset: PaymentPreset = {
      id: "commute", name: "出勤", isActive: true, deletedAt: null,
      createdAt: at, updatedAt: at, statusUpdatedAt: at,
      items: ["train-out", "bus-out", "train-back", "bus-back"].map((id, index) => ({
        id, title: id, amount: 100 + index,
        paymentMethodId: "default-method-0", categoryId: null, groupId: null, isSecret: false,
      })),
    };
    const rule: RecurringPayment = {
      id: ruleId, name: "木曜出勤", amount: null, amountType: "variable",
      recordingMode: "confirm", presetId: preset.id,
      paymentMethodId: "default-method-0", groupId: null, categoryId: null,
      frequency: "weekly", schedule: { interval: 1, weekdays: [4] },
      startDate: day, endDate: null, isActive: true,
      createdAt: at, updatedAt: at, deletedAt: null,
    };
    await db.savePaymentPreset(preset);
    await db.saveRecurringPayment(rule);
    // savePaymentPreset gives the stored definition a newer timestamp.
    return { rule, preset: (await db.getPaymentPreset(preset.id))! };
  }

  it("records an included subset as one atomic scheduled occurrence, never again", async () => {
    const { rule, preset } = await setup();
    const items = resolvePresetItems(preset, {
      paymentMethods: await db.listPaymentMethods(), groups: [], categories: [],
    });
    items[1].included = false;
    items[2].amount = 777;
    const recorded = await db.executeRecurringPresetOccurrence({
      rule, preset, items, occurrenceDate: day, paidAt: at, timestamp: at,
    });
    expect(recorded.map((payment) => payment.title)).toEqual(["train-out", "train-back", "bus-back"]);
    expect(recorded.map((payment) => payment.presetItemOrder)).toEqual([0, 2, 3]);
    expect(recorded[1].amount).toBe(777);
    expect(recorded.every((payment) => payment.recurringPaymentId === ruleId && payment.recurringOccurrenceDate === day)).toBe(true);
    const marker = await db.getRecurringOccurrenceSkip(recurringOccurrenceSkipId(ruleId, day));
    expect(marker).toMatchObject({
      isSkipped: true, recordedPaymentIds: recorded.map((payment) => payment.id),
    });
    const outbox = await db.listOutbox();
    expect(outbox.filter((entry) => entry.type === "RECURRING_SKIP_UPSERT")).toHaveLength(1);
    expect(outbox.filter((entry) => entry.type === "PAYMENT_UPSERT")).toHaveLength(3);
    await expect(db.executeRecurringPresetOccurrence({
      rule, preset, items, occurrenceDate: day, paidAt: at, timestamp: at,
    })).rejects.toThrow("記録済み");
    await expect(db.setRecurringOccurrenceSkipped(ruleId, day, false)).rejects.toThrow("記録済み");
    expect(await db.listPayments()).toHaveLength(3);
    // Editing a recorded line must not clear the marker; otherwise the
    // occurrence would become pending again or break the server constraint.
    await db.savePayment({ ...recorded[0], amount: 900, updatedAt: "2026-12-25T12:00:00.000Z" });
    expect(await db.getRecurringOccurrenceSkip(recurringOccurrenceSkipId(ruleId, day))).toMatchObject({
      isSkipped: true, recordedPaymentIds: recorded.map((payment) => payment.id),
    });
    expect((await db.listPayments()).find((payment) => payment.id === recorded[0].id)?.amount).toBe(900);
  });

  it("replaces an overlapping losing run even when both recording timestamps coincide", async () => {
    const { rule, preset } = await setup();
    const items = resolvePresetItems(preset, {
      paymentMethods: await db.listPaymentMethods(), groups: [], categories: [],
    });
    items[1].included = false;
    const provisional = await db.executeRecurringPresetOccurrence({
      rule, preset, items, occurrenceDate: day, paidAt: at, timestamp: at,
    });
    const marker = (await db.getRecurringOccurrenceSkip(recurringOccurrenceSkipId(ruleId, day)))!;
    await db.savePayment({ ...provisional[0], amount: 999, updatedAt: "2026-12-25T12:00:00.000Z" });
    const winner = [
      { ...provisional[0], amount: 123 },
      { ...provisional[0], id: `preset:scheduled-${ruleId}-${day}:bus-out`, title: "bus-out", amount: 456, presetItemOrder: 1 },
    ];
    const acceptedIds = new Set((await db.listOutbox()).map((entry) => entry.id));
    await db.applyRemoteChanges([
      { type: "RECURRING_SKIP_UPSERT", entityId: marker.id,
        payload: { ...marker, recordedPaymentIds: winner.map((payment) => payment.id) } },
      ...winner.map((payment) => ({ type: "PAYMENT_UPSERT" as const, entityId: payment.id, payload: payment })),
    ], "winner-cursor", await db.getSyncState(), {
      acceptedIds, rejectedPaymentIds: new Set(provisional.slice(1).map((payment) => payment.id)),
    });
    expect((await db.listPayments(true)).map((payment) => [payment.id, payment.amount]).sort())
      .toEqual(winner.map((payment) => [payment.id, payment.amount]).sort());
    expect(await db.getRecurringOccurrenceSkip(marker.id)).toMatchObject({ recordedPaymentIds: winner.map((payment) => payment.id) });
    expect(await db.listOutbox()).toEqual([]);
  });

  it("rejects changed same-version content and incomplete confirmation", async () => {
    const { rule, preset } = await setup();
    const references = { paymentMethods: await db.listPaymentMethods(), groups: [], categories: [] };
    const items = resolvePresetItems(preset, references);
    const changed: PaymentPreset = {
      ...preset,
      items: [...preset.items.map((item, index) => index === 0 ? { ...item, amount: 999 } : item),
        { ...preset.items[0], id: "extra", title: "追加明細" }],
    };
    await db.applyRemoteChanges([{ type: "PRESET_UPSERT", entityId: preset.id, payload: changed }],
      "changed", await db.getSyncState(), {
        acceptedIds: new Set((await db.listOutbox()).map((entry) => entry.id)),
        rejectedPaymentIds: new Set(),
      });
    expect(await db.getPaymentPreset(preset.id)).toEqual(changed);
    await expect(db.executeRecurringPresetOccurrence({
      rule, preset, items, occurrenceDate: day, paidAt: at, timestamp: at,
    })).rejects.toThrow("プリセットが変更");
    const freshItems = resolvePresetItems(changed, references);
    await expect(db.executeRecurringPresetOccurrence({
      rule, preset: changed, items: freshItems.slice(0, -1), occurrenceDate: day, paidAt: at, timestamp: at,
    })).rejects.toThrow("全明細");
    expect(await db.listPayments(true)).toEqual([]);
    expect(await db.getRecurringOccurrenceSkip(recurringOccurrenceSkipId(ruleId, day))).toBeUndefined();
    expect(await db.listOutbox()).toEqual([]);
    const saved = await db.executeRecurringPresetOccurrence({
      rule, preset: changed, items: freshItems, occurrenceDate: day, paidAt: at, timestamp: at,
    });
    expect(saved).toHaveLength(5);
    expect(saved[0].amount).toBe(999);
  });

  it("does not record a skipped occurrence or partially persist an invalid preset run", async () => {
    const { rule, preset } = await setup();
    const items = resolvePresetItems(preset, {
      paymentMethods: await db.listPaymentMethods(), groups: [], categories: [],
    });
    await db.setRecurringOccurrenceSkipped(ruleId, day, true);
    await expect(db.executeRecurringPresetOccurrence({
      rule, preset, items, occurrenceDate: day, paidAt: at, timestamp: at,
    })).rejects.toThrow("スキップ済み");
    expect(await db.listPayments()).toHaveLength(0);
    await db.setRecurringOccurrenceSkipped(ruleId, day, false);
    items[0].amount = -5;
    await expect(db.executeRecurringPresetOccurrence({
      rule, preset, items, occurrenceDate: day, paidAt: at, timestamp: at,
    })).rejects.toThrow();
    expect(await db.listPayments()).toHaveLength(0);
    expect((await db.getRecurringOccurrenceSkip(recurringOccurrenceSkipId(ruleId, day)))?.recordedPaymentIds).toBeUndefined();
  });
});
