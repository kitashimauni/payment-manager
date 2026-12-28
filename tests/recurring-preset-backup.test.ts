import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePaymentBackup } from "../src/lib/payment-import";
import { buildPaymentExportData, serializePaymentExportJson } from "../src/lib/payment-export";
import { recurringOccurrenceSkipId } from "../src/lib/recurring";
import type { OutboxEntry, Payment, PaymentMethod, PaymentPreset, RecurringOccurrenceSkip, RecurringPayment } from "../src/lib/types";

const at = "2026-12-24T12:00:00.000Z";
const later = "2026-12-25T12:00:00.000Z";
const latest = "2026-12-26T12:00:00.000Z";
const day = "2026-12-24";
const method: PaymentMethod = {
  id: "backup-method", name: "交通系IC", sortOrder: 0, isActive: true,
  createdAt: at, updatedAt: at, deletedAt: null,
};
const preset: PaymentPreset = {
  id: "backup-preset", name: "通勤", isActive: true, statusUpdatedAt: at,
  createdAt: at, updatedAt: at, deletedAt: null,
  items: ["a", "b", "c"].map((id) => ({
    id, title: id, amount: 100, paymentMethodId: method.id, groupId: null, categoryId: null, isSecret: false,
  })),
};
const rule: RecurringPayment = {
  id: "backup-rule", name: "通勤", amount: null, amountType: "variable", recordingMode: "confirm", presetId: preset.id,
  paymentMethodId: method.id, groupId: null, categoryId: null, startDate: day, endDate: null,
  frequency: "daily", isActive: true, createdAt: at, updatedAt: at, deletedAt: null,
};
const markerId = recurringOccurrenceSkipId(rule.id, day);

function line(item: string, createdAt = at, amount = 100): Payment {
  return {
    id: `preset:scheduled-${rule.id}-${day}:${item}`, amount, paymentMethodId: method.id,
    title: item, groupId: null, categoryId: null, recurringPaymentId: rule.id,
    recurringOccurrenceDate: day, presetItemOrder: ["a", "b", "c"].indexOf(item),
    paidAt: createdAt, createdAt, updatedAt: createdAt, deletedAt: null, isSecret: false,
  };
}

function marker(payments: Payment[], timestamp = at): RecurringOccurrenceSkip {
  return {
    id: markerId, recurringPaymentId: rule.id, occurrenceDate: day, isSkipped: true,
    recordedPaymentIds: payments.map((payment) => payment.id),
    createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
  };
}

function backup(payments: Payment[], markers: RecurringOccurrenceSkip[], rules = [rule], presets = [preset]) {
  return buildPaymentExportData(payments, [], [method], null, latest, [], rules, presets, markers);
}

describe("scheduled preset backup occurrence merge", () => {
  let db: typeof import("../src/lib/db");
  beforeEach(async () => {
    const windowMock = new EventTarget();
    Object.defineProperty(windowMock, "indexedDB", { value: new IDBFactory() });
    vi.stubGlobal("window", windowMock);
    vi.stubGlobal("navigator", { onLine: true });
    vi.resetModules();
    db = await import("../src/lib/db");
    await db.seedDefaultData();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([["current v6", 6], ["prerelease v5", 5]])("round-trips a one-line scheduled preset backup (%s)", (_label, schemaVersion) => {
    const chosen = line("b");
    const snapshot = backup([chosen], [marker([chosen])]);
    expect(snapshot.schemaVersion).toBe(6);
    const oldOrCurrent = { ...JSON.parse(serializePaymentExportJson(snapshot)), schemaVersion };
    expect(parsePaymentBackup(oldOrCurrent)).toEqual({ ok: true, data: snapshot });
    expect(parsePaymentBackup({ ...oldOrCurrent, recurringOccurrenceSkips: [] }).ok).toBe(false);
  });

  it.each([false, true])("retains a complete first execution instead of mixing a competing backup (sync: %s)", async (sync) => {
    const firstLines = [line("a"), line("b")];
    const competingLines = [line("b", later, 800), line("c", later, 900)];
    const initial = backup(firstLines, [marker(firstLines)]);
    const competitor = backup(competingLines, [marker(competingLines, later)]);
    expect(parsePaymentBackup(initial).ok).toBe(true);
    expect(parsePaymentBackup(competitor).ok).toBe(true);
    await db.importPaymentBackup(initial);
    const firstEntries = await db.listOutbox();

    const uploaded: OutboxEntry[] = [];
    if (sync) {
      await db.confirmSyncMigration("backup-test-user");
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (String(input).includes("/push")) {
          const { operations } = JSON.parse(String(init?.body)) as { operations: OutboxEntry[] };
          uploaded.push(...operations);
          return new Response(JSON.stringify({ accepted: operations.map((entry) => entry.id), changes: [] }));
        }
        return new Response(JSON.stringify({ changes: [], nextCursor: null, hasMore: false }));
      });
      expect(await db.trySync("backup-test-user")).toBe("synced");
    }

    const result = await db.importPaymentBackup(competitor);
    expect(result.applied).toBe(0);
    expect(await db.getRecurringOccurrenceSkip(markerId)).toMatchObject(marker(firstLines));
    expect((await db.listPayments(true)).map((payment) => [payment.id, payment.amount]).sort()).toEqual(
      firstLines.map((payment) => [payment.id, payment.amount]).sort(),
    );
    expect(await db.getPayment(competingLines[1].id)).toBeUndefined();
    expect(await db.listOutbox()).toEqual(sync ? [] : firstEntries);
    if (sync) {
      expect(await db.trySync("backup-test-user")).toBe("synced");
      expect(uploaded.filter((entry) => entry.type === "PAYMENT_UPSERT").map((entry) => entry.entityId).sort()).toEqual(
        firstLines.map((payment) => payment.id).sort(),
      );
      expect(uploaded.filter((entry) => entry.type === "RECURRING_SKIP_UPSERT")).toHaveLength(1);
    }
  });

  it("accepts edits of the same execution, never reviving a genuinely deleted line", async () => {
    const original = [line("a"), line("b")];
    const claim = marker(original);
    await db.importPaymentBackup(backup(original, [claim]));
    await db.importPaymentBackup(backup([
      { ...original[0], amount: 450, updatedAt: later },
      { ...original[1], updatedAt: later, deletedAt: later },
    ], [claim]));
    expect(await db.getPayment(original[0].id)).toMatchObject({ amount: 450 });
    expect(await db.getPayment(original[1].id)).toMatchObject({ deletedAt: later });
    await db.importPaymentBackup(backup([original[0], { ...original[1], updatedAt: latest }], [claim]));
    expect(await db.getPayment(original[1].id)).toMatchObject({ deletedAt: later });
    expect(await db.getRecurringOccurrenceSkip(markerId)).toMatchObject(claim);
  });

  it("preserves a preceding skip, then accepts a complete claim after unskip", async () => {
    const { recordedPaymentIds: _ids, ...ordinarySkip } = marker([line("a")]);
    await db.importPaymentBackup(backup([], [ordinarySkip]));
    const lines = [line("b", later)];
    await db.importPaymentBackup(backup(lines, [marker(lines, later)]));
    expect(await db.listPayments(true)).toEqual([]);
    expect(await db.getRecurringOccurrenceSkip(markerId)).toMatchObject(ordinarySkip);
    await db.setRecurringOccurrenceSkipped(rule.id, day, false);
    await db.importPaymentBackup(backup(lines, [marker(lines, later)]));
    expect(await db.getRecurringOccurrenceSkip(markerId)).toMatchObject({ isSkipped: true, recordedPaymentIds: [lines[0].id] });
    expect(await db.getPayment(lines[0].id)).toMatchObject({ amount: lines[0].amount });
  });

  it("ignores unclaimed old rejection tombstones without clearing a recorded marker", async () => {
    const chosen = line("a");
    const oldRejected = {
      ...line("b"), deletedAt: later, updatedAt: later,
    };
    const oldSingle = {
      ...line("c"), id: `recurring:${rule.id}:${day}`, presetItemOrder: null,
      deletedAt: later, updatedAt: later,
    };
    const claim = marker([chosen]);
    const data = backup([chosen, oldRejected, oldSingle], [claim]);
    const parsed = parsePaymentBackup(data);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    await db.importPaymentBackup(parsed.data);
    expect(await db.getRecurringOccurrenceSkip(markerId)).toMatchObject(claim);
    expect((await db.listPayments(true)).map((payment) => payment.id)).toEqual([chosen.id]);
    expect((await db.listOutbox()).filter((entry) => entry.type === "PAYMENT_DELETE")).toHaveLength(0);
  });

  it("rejects a missing or mismatched claim before touching the ledger or Outbox", async () => {
    const lines = [line("a"), line("b")];
    const claim = marker(lines);
    const incomplete = backup([lines[0]], [claim]);
    const wrongOccurrence = backup([lines[0], { ...lines[1], recurringOccurrenceDate: "2026-12-25" }], [claim]);
    const wrongOrder = backup(lines, [marker([...lines].reverse())]);
    const noMarker = backup(lines, []);
    const differentExecution = backup([lines[0], { ...lines[1], createdAt: later }], [claim]);
    const invalidRef = backup(lines, [claim], [rule], []);
    const automatic = backup(lines, [claim], [{ ...rule, amountType: "fixed", amount: 100, recordingMode: "automatic" }]);
    for (const invalid of [incomplete, wrongOccurrence, wrongOrder, noMarker, differentExecution, invalidRef, automatic]) {
      expect(parsePaymentBackup(invalid).ok).toBe(false);
      await expect(db.importPaymentBackup(invalid)).rejects.toThrow();
    }
    expect(await db.listPayments(true)).toEqual([]);
    expect(await db.listOutbox()).toEqual([]);
    expect(await db.getRecurringOccurrenceSkip(markerId)).toBeUndefined();
  });
});
