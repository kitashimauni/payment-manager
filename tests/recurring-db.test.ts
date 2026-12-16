import "fake-indexeddb/auto";
import { afterAll, describe, expect, it } from "vitest";

const windowMock = new EventTarget();
Object.defineProperty(windowMock, "indexedDB", { value: globalThis.indexedDB });
Object.defineProperty(globalThis, "window", { value: windowMock, configurable: true });

import {
  applyRemoteChanges, getPayment, getRecurringOccurrenceSkip, getRecurringPayment, getSyncState,
  listOutbox, listPayments, listRecurringOccurrenceSkips, listRecurringPayments, removeGroup, removePayment,
  removeRecurringPayment, saveGroup, savePayment, saveRecurringPayment, setRecurringOccurrenceSkipped,
} from "../src/lib/db";
import { createPayment } from "../src/lib/payment";
import { recurringPaymentId } from "../src/lib/recurring";
import type { RecurringPayment } from "../src/lib/types";

const timestamp = "2026-11-29T00:00:00.000Z";
const rule: RecurringPayment = {
  id: "recurring-local-test", name: "定期家賃", amount: 90000, amountType: "fixed", recordingMode: "automatic",
  paymentMethodId: "default-method-0", groupId: null, categoryId: "fixed-category",
  startDate: "2026-01-31", endDate: null, frequency: "monthly", isActive: true,
  createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
};

describe("recurring IndexedDB / outbox / server pull", () => {
  afterAll(async () => {
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase("payment-manager-local");
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  });

  it("stores rules atomically with outbox and keeps archived/deleted rules", async () => {
    await saveRecurringPayment(rule);
    expect(await listRecurringPayments()).toContainEqual(rule);
    expect((await listOutbox()).some((entry) => entry.type === "RECURRING_UPSERT" && entry.entityId === rule.id)).toBe(true);

    await saveRecurringPayment({ ...rule, isActive: false, updatedAt: "2026-11-29T00:00:01.000Z" });
    expect(await listRecurringPayments()).toEqual([]);
    expect(await listRecurringPayments(true)).toHaveLength(1);

    await removeRecurringPayment(rule.id);
    expect(await getRecurringPayment(rule.id)).toMatchObject({ isActive: false, deletedAt: expect.any(String) });
    expect((await listOutbox()).some((entry) => entry.type === "RECURRING_DELETE" && entry.entityId === rule.id)).toBe(true);
  });

  it("keeps every processed occurrence tombstone to avoid replay after deletion", async () => {
    const id = recurringPaymentId(rule.id, "2026-01-31");
    const original = createPayment({
      id, amount: 90000, paymentMethodId: rule.paymentMethodId, currentGroupId: null,
      categoryId: rule.categoryId, recurringPaymentId: rule.id, recurringOccurrenceDate: "2026-01-31",
      title: rule.name, timestamp,
    });
    await savePayment(original);
    await removePayment(id);
    expect(await listPayments()).toHaveLength(0);
    expect(await listPayments(true)).toContainEqual(expect.objectContaining({ id, deletedAt: expect.any(String) }));
    await expect(savePayment({ ...original, updatedAt: "2026-11-30T00:00:00.000Z" })).rejects.toThrow("すでに記録済み");
    expect(await getPayment(id)).toMatchObject({ deletedAt: expect.any(String) });
  });

  it("unlinks group deletion from future rules while keeping historical Payments", async () => {
    const group = { id: "recurring-group", name: "旅行", status: "active" as const, statusUpdatedAt: timestamp, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
    await saveGroup(group);
    const future = { ...rule, id: "future-rule", groupId: group.id, updatedAt: "2026-11-30T00:00:00.000Z" };
    await saveRecurringPayment(future);
    await removeGroup(group.id);
    expect(await getRecurringPayment(future.id)).toMatchObject({ groupId: null });
    expect((await listOutbox()).some((entry) => entry.type === "RECURRING_UPSERT" && entry.entityId === future.id && (entry.payload as RecurringPayment).groupId === null)).toBe(true);
  });

  it("applies authoritative server-generated payments and updated recurring rules from Pull", async () => {
    const payment = createPayment({
      id: recurringPaymentId(rule.id, "2026-02-28"), amount: 90000, paymentMethodId: rule.paymentMethodId,
      currentGroupId: null, categoryId: rule.categoryId, recurringPaymentId: rule.id, recurringOccurrenceDate: "2026-02-28",
      title: rule.name, timestamp: "2026-02-28T00:00:00.000Z",
    });
    await applyRemoteChanges([
      { type: "RECURRING_UPSERT", entityId: "pulled-rule", payload: { ...rule, id: "pulled-rule" } },
      { type: "PAYMENT_UPSERT", entityId: payment.id, payload: payment },
    ], "opaque-cursor", await getSyncState());
    expect(await getRecurringPayment("pulled-rule")).toMatchObject({ name: rule.name });
    expect(await getPayment(payment.id)).toMatchObject({ recurringPaymentId: rule.id, recurringOccurrenceDate: "2026-02-28" });
    expect((await listOutbox()).some((entry) => entry.entityId === payment.id)).toBe(false);
  });

  it("preserves explicit intervals on older same-frequency edits and accepts an explicit reset", async () => {
    const id = "pulled-interval";
    const schedule = { interval: 2, monthDay: "last" as const };
    const pull = async (payload: RecurringPayment) => applyRemoteChanges([
      { type: "RECURRING_UPSERT", entityId: id, payload },
    ], "opaque-cursor", await getSyncState());
    await pull({ ...rule, id, schedule });
    await pull({ ...rule, id, name: "改名", updatedAt: "2026-12-01T00:00:00.000Z" });
    expect(await getRecurringPayment(id)).toMatchObject({ name: "改名", schedule });
    await pull({ ...rule, id, schedule: { interval: 1 }, updatedAt: "2026-12-02T00:00:00.000Z" });
    expect((await getRecurringPayment(id))?.schedule).toEqual({ interval: 1 });
    await expect(saveRecurringPayment({ ...rule, id, schedule: { interval: 0 } })).rejects.toThrow("繰り返し");
    expect((await listOutbox()).some((entry) => entry.entityId === id)).toBe(false);
  });

  it("rejects a stale recurring-rule save from another tab", async () => {
    const base = { ...rule, id: "stale-recurring-rule", name: "初期", updatedAt: "2026-12-01T00:00:00.000Z" };
    await saveRecurringPayment(base);
    const newer = { ...base, name: "別タブ", recordingMode: "confirm" as const, updatedAt: "2026-12-01T00:01:00.000Z" };
    await saveRecurringPayment(newer, base.updatedAt);
    await expect(saveRecurringPayment({
      ...base, name: "古い編集", updatedAt: "2026-12-01T00:02:00.000Z",
    }, base.updatedAt)).rejects.toThrow("別のタブ");
    expect(await getRecurringPayment(base.id)).toMatchObject({ name: "別タブ", recordingMode: "confirm" });
  });

  it("normalizes legacy or invalid variable rules to confirmation mode", async () => {
    await saveRecurringPayment({
      ...rule, id: "variable-normalize", amountType: "variable", amount: null, recordingMode: "automatic",
    });
    expect(await getRecurringPayment("variable-normalize")).toMatchObject({ amountType: "variable", recordingMode: "confirm" });
  });

  it("persists skip and unskip state with deterministic IDs and outbox entries", async () => {
    const id = "recurring-skip:recurring-local-test:2026-04-30";
    const skipped = await setRecurringOccurrenceSkipped(rule.id, "2026-04-30", true);
    expect(skipped).toMatchObject({ id, isSkipped: true });
    expect(await getRecurringOccurrenceSkip(id)).toMatchObject({ isSkipped: true });
    expect(await listRecurringOccurrenceSkips()).toContainEqual(expect.objectContaining({ id, isSkipped: true }));
    expect((await listOutbox()).some((entry) => entry.type === "RECURRING_SKIP_UPSERT" && entry.entityId === id)).toBe(true);

    const unskipped = await setRecurringOccurrenceSkipped(rule.id, "2026-04-30", false);
    expect(unskipped).toMatchObject({ id, isSkipped: false });
    expect(await listRecurringOccurrenceSkips()).not.toContainEqual(expect.objectContaining({ id }));
    expect(await listRecurringOccurrenceSkips(true)).toContainEqual(expect.objectContaining({ id, isSkipped: false }));

    await setRecurringOccurrenceSkipped(rule.id, "2026-04-30", true);
    const occurrencePayment = createPayment({
      id: recurringPaymentId(rule.id, "2026-04-30"), amount: 90000, paymentMethodId: rule.paymentMethodId,
      currentGroupId: null, categoryId: rule.categoryId, recurringPaymentId: rule.id, recurringOccurrenceDate: "2026-04-30",
      title: rule.name, timestamp: "2026-04-30T00:00:00.000Z",
    });
    await savePayment(occurrencePayment);
    expect(await getRecurringOccurrenceSkip(id)).toMatchObject({ isSkipped: false });
    expect((await listOutbox()).some((entry) => entry.type === "RECURRING_SKIP_UPSERT" && entry.entityId === id)).toBe(true);
    expect(await setRecurringOccurrenceSkipped(rule.id, "2026-04-30", true)).toBeUndefined();
    expect(await getRecurringOccurrenceSkip(id)).toMatchObject({ isSkipped: false });
  });

  it("never revives a recurring tombstone and accepts authoritative deletions despite newer offline edits", async () => {
    const id = recurringPaymentId(rule.id, "2026-03-31");
    const payment = createPayment({
      id, amount: 90000, paymentMethodId: rule.paymentMethodId, currentGroupId: null,
      categoryId: rule.categoryId, recurringPaymentId: rule.id, recurringOccurrenceDate: "2026-03-31",
      title: rule.name, timestamp,
    });
    await savePayment(payment);
    await applyRemoteChanges([{
      type: "PAYMENT_DELETE", entityId: id,
      payload: { ...payment, deletedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    }], "server-delete", await getSyncState());
    expect(await getPayment(id)).toMatchObject({ deletedAt: expect.any(String) });
    await applyRemoteChanges([{
      type: "PAYMENT_UPSERT", entityId: id,
      payload: { ...payment, updatedAt: "2026-12-31T00:00:00.000Z" },
    }], "old-replay", await getSyncState());
    expect(await getPayment(id)).toMatchObject({ deletedAt: expect.any(String) });
  });
});
