import "fake-indexeddb/auto";
import { afterAll, describe, expect, it, vi } from "vitest";

const windowMock = new EventTarget();
Object.defineProperty(windowMock, "indexedDB", { value: globalThis.indexedDB });
Object.defineProperty(globalThis, "window", { value: windowMock, configurable: true });
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });

import { getCategory, getGroup, getPayment, getPaymentPreset, getRecurringOccurrenceSkip, getRecurringPayment, getSettings, importPaymentBackup, listCategories, listGroups, listOutbox, listPaymentMethods, listPayments, savePayment, subscribeToLocalDataChanges } from "../src/lib/db";
import { buildPaymentExportData, serializePaymentExportJson, type PaymentExportData } from "../src/lib/payment-export";
import { parsePaymentBackup } from "../src/lib/payment-import";
import type { Category, Group, Payment, PaymentMethod, PaymentPreset, RecurringOccurrenceSkip, RecurringPayment, UserSettings } from "../src/lib/types";

const databaseName = "payment-manager-local";
const timestamp = "2026-09-09T12:00:00.000Z";

const group: Group = {
  id: "import-group",
  name: "取込グループ",
  status: "active",
  statusUpdatedAt: timestamp,
  createdAt: timestamp,
  updatedAt: timestamp,
  deletedAt: null,
};

const paymentMethod: PaymentMethod = {
  id: "import-method",
  name: "取込カード",
  sortOrder: 3,
  isActive: false,
  createdAt: timestamp,
  updatedAt: timestamp,
  deletedAt: null,
};

const category: Category = {
  id: "import-category",
  name: "交通費",
  isActive: false,
  createdAt: timestamp,
  updatedAt: timestamp,
  deletedAt: null,
};

const settings: UserSettings = {
  id: "local",
  currentGroupId: group.id,
  createdAt: timestamp,
  updatedAt: timestamp,
};

const recurring: RecurringPayment = {
  id: "import-recurring-rent", name: "家賃", amount: 50000, amountType: "fixed", recordingMode: "automatic",
  paymentMethodId: paymentMethod.id, groupId: group.id, categoryId: category.id,
  startDate: "2026-01-31", endDate: null, frequency: "monthly", isActive: false,
  createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
};

const recurringSkip: RecurringOccurrenceSkip = {
  id: "recurring-skip:import-recurring-rent:2026-01-31",
  recurringPaymentId: recurring.id,
  occurrenceDate: "2026-01-31",
  isSkipped: true,
  createdAt: timestamp,
  updatedAt: timestamp,
  deletedAt: null,
};

const paymentPreset: PaymentPreset = {
  id: "import-preset",
  name: "通勤",
  items: [
    { id: "commute-out", title: "行き・電車", amount: 210, paymentMethodId: paymentMethod.id, categoryId: category.id, groupId: group.id, isSecret: false },
    { id: "commute-back", title: "帰り・バス", amount: 250, paymentMethodId: paymentMethod.id, categoryId: null, groupId: null, isSecret: true },
  ],
  isActive: true,
  statusUpdatedAt: timestamp,
  createdAt: timestamp,
  updatedAt: timestamp,
  deletedAt: null,
};

function payment(id: string, overrides: Partial<Payment> = {}): Payment {
  return {
    id,
    amount: 1280,
    paymentMethodId: paymentMethod.id,
    title: "取込テスト",
    groupId: group.id,
    categoryId: category.id,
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

function backup(overrides: Partial<PaymentExportData> = {}): PaymentExportData {
  return {
    schemaVersion: 6,
    exportedAt: "2026-09-09T15:00:00.000Z",
    payments: [{ ...payment("import-payment"), groupName: group.name, paymentMethodName: paymentMethod.name, categoryName: category.name }],
    groups: [group],
    categories: [category],
    recurringPayments: [],
    recurringOccurrenceSkips: [],
    paymentPresets: [],
    paymentMethods: [paymentMethod],
    settings,
    ...overrides,
  };
}

function legacyBackup(overrides: Partial<PaymentExportData["payments"][number]> = {}) {
  const legacyPayment = { ...payment("legacy-payment"), groupName: group.name, paymentMethodName: paymentMethod.name, ...overrides };
  delete (legacyPayment as Partial<Payment>).categoryId;
  return {
    schemaVersion: 1,
    exportedAt: "2026-09-09T15:00:00.000Z",
    payments: [legacyPayment],
  };
}

describe("payment backup import", () => {
  afterAll(async () => {
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(databaseName);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  });

  it("validates schema, entity fields, IDs, timestamps, and references", () => {
    const parsed = parsePaymentBackup(backup());
    expect(parsed).toEqual({ ok: true, data: backup() });

    const legacyGroups = backup().groups.map(({ statusUpdatedAt: _statusUpdatedAt, ...legacyGroup }) => legacyGroup);
    const legacyGroupsParsed = parsePaymentBackup({ ...backup(), groups: legacyGroups });
    expect(legacyGroupsParsed.ok && legacyGroupsParsed.data.groups[0].statusUpdatedAt).toBe(group.updatedAt);

    expect(parsePaymentBackup({ ...backup(), schemaVersion: 7 }).ok).toBe(false);
    expect(parsePaymentBackup({ ...backup(), payments: [{ ...backup().payments[0], amount: 1e3 }] }).ok).toBe(true);
    expect(parsePaymentBackup({ ...backup(), payments: [{ ...backup().payments[0], amount: "1280" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...backup(), payments: [{ ...backup().payments[0], groupId: "missing-group" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...backup(), payments: [{ ...backup().payments[0], paymentMethodId: "missing-method" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...backup(), payments: [{ ...backup().payments[0], categoryId: "missing-category" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...backup(), categories: [] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...backup(), categories: [category, category] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...backup(), categories: [{ ...category, isActive: "false" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...backup(), groups: [group, group] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...backup(), payments: [{ ...backup().payments[0], isSecret: "true" }] }).ok).toBe(false);
  });

  it("round-trips zero amounts and still rejects invalid amounts in every entity", () => {
    const data = buildPaymentExportData(
      [payment("zero-import", { amount: 0 })], [group], [paymentMethod], settings, timestamp, [category],
      [{ ...recurring, amount: 0 }], [{ ...paymentPreset, items: [{ ...paymentPreset.items[0], amount: 0 }] }],
    );
    const restored = parsePaymentBackup(JSON.parse(serializePaymentExportJson(data)));
    expect(restored.ok).toBe(true);
    if (!restored.ok) throw new Error(restored.error);
    expect(restored.data.payments[0].amount).toBe(0);
    expect(restored.data.recurringPayments[0].amount).toBe(0);
    expect(restored.data.paymentPresets[0].items[0].amount).toBe(0);
    expect(parsePaymentBackup(legacyBackup({ amount: 0 })).ok).toBe(true);
    for (const amount of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "", "0"]) {
      expect(parsePaymentBackup({ ...data, payments: [{ ...data.payments[0], amount }] }).ok).toBe(false);
      expect(parsePaymentBackup({ ...data, recurringPayments: [{ ...data.recurringPayments[0], amount }] }).ok).toBe(false);
      expect(parsePaymentBackup({ ...data, paymentPresets: [{ ...data.paymentPresets[0],
        items: [{ ...data.paymentPresets[0].items[0], amount }] }] }).ok).toBe(false);
    }
  });

  it("migrates a complete schemaVersion 1 backup without categories to uncategorized schemaVersion 6", () => {
    const old = backup();
    const { categories: _oldCategories, ...withoutCategories } = old;
    const { categoryId: _categoryId, categoryName: _categoryName, ...oldPayment } = old.payments[0];
    const parsed = parsePaymentBackup({ ...withoutCategories, schemaVersion: 1, payments: [oldPayment] });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data).toMatchObject({ schemaVersion: 6, categories: [], recurringPayments: [], payments: [{ categoryId: null, categoryName: null, recurringPaymentId: null, recurringOccurrenceDate: null }] });
  });

  it("keeps an archived category in a schemaVersion 2 snapshot and rejects malformed category fields", () => {
    const parsed = parsePaymentBackup(backup());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data.categories).toContainEqual(expect.objectContaining({ id: category.id, name: "交通費", isActive: false }));
    expect(parsed.data.payments[0]).toMatchObject({ categoryId: category.id, categoryName: "交通費", groupId: group.id });
    expect(parsePaymentBackup({ ...backup(), categories: [{ ...category, deletedAt: "invalid-date" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...backup(), categories: undefined }).ok).toBe(false);
  });

  it("upgrades schemaVersion 2 backups without recurring fields to empty rules", () => {
    const { recurringPayments: _rules, ...previous } = backup();
    const { recurringPaymentId: _ruleId, recurringOccurrenceDate: _occurrenceDate, ...oldPayment } = previous.payments[0];
    const parsed = parsePaymentBackup({ ...previous, schemaVersion: 2, payments: [oldPayment] });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data).toMatchObject({
      schemaVersion: 6,
      recurringPayments: [],
      payments: [{ recurringPaymentId: null, recurringOccurrenceDate: null }],
    });
  });

  it("upgrades schemaVersion 3 backups without presets to empty payment presets", () => {
    const { paymentPresets: _presets, ...previous } = backup();
    const parsed = parsePaymentBackup({ ...previous, schemaVersion: 3 });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data).toMatchObject({ schemaVersion: 6, paymentPresets: [] });
  });

  it("round-trips schedules and skips without changing legacy anchors", () => {
    const rules: RecurringPayment[] = [
      { ...recurring, schedule: { interval: 2, monthDay: "last" } },
      { ...recurring, id: "week", frequency: "weekly", schedule: { interval: 2, weekdays: [1, 4] } },
      { ...recurring, id: "day", frequency: "daily", schedule: { interval: 3 } },
    ];
    const snapshot = buildPaymentExportData([], [group], [paymentMethod], null, timestamp, [category], rules, [], [recurringSkip]);
    const json = JSON.parse(serializePaymentExportJson(snapshot));
    expect(parsePaymentBackup(json)).toEqual({ ok: true, data: snapshot });
    const { recurringOccurrenceSkips: _skips, ...missingSkips } = json;
    expect(parsePaymentBackup(missingSkips).ok).toBe(false);
    expect(parsePaymentBackup({ ...missingSkips, schemaVersion: 5 }).ok).toBe(false);
    const old = { ...snapshot, schemaVersion: 4, recurringPayments: [recurring] };
    expect(parsePaymentBackup(old)).toEqual({ ok: true, data: { ...old, schemaVersion: 6 } });
    expect(parsePaymentBackup({ ...old, schemaVersion: 5 })).toEqual({ ok: true, data: { ...old, schemaVersion: 6 } });
    const explicitUnlink = parsePaymentBackup({ ...snapshot, recurringPayments: [{ ...recurring, presetId: null }] });
    expect(explicitUnlink).toMatchObject({ ok: true, data: { recurringPayments: [{ presetId: null }] } });
  });

  it("validates recurring rules, references and unique occurrence identities", () => {
    const scheduled = { ...payment("import-recurring-payment"), recurringPaymentId: recurring.id, recurringOccurrenceDate: "2026-01-31" };
    const valid = backup({
      recurringPayments: [recurring],
      payments: [{ ...scheduled, groupName: group.name, paymentMethodName: paymentMethod.name, categoryName: category.name }],
    });
    const parsed = parsePaymentBackup(valid);
    expect(parsed).toEqual({ ok: true, data: valid });

    expect(parsePaymentBackup({ ...valid, recurringPayments: undefined }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, recurringPayments: [recurring, recurring] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, recurringPayments: [{ ...recurring, amount: null }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, recurringPayments: [{ ...recurring, amountType: "variable", amount: null, recordingMode: "confirm" }] }).ok).toBe(true);
    expect(parsePaymentBackup({ ...valid, recurringPayments: [{ ...recurring, amountType: "variable", amount: null, recordingMode: "automatic" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, recurringPayments: [{ ...recurring, frequency: "hourly" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, recurringPayments: [{ ...recurring, schedule: { interval: 0 } }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, recurringPayments: [{ ...recurring, schedule: { interval: 1, weekdays: [4] } }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, recurringPayments: [{ ...recurring, paymentMethodId: "unknown-method" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, recurringPayments: [{ ...recurring, groupId: "unknown-group" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, recurringPayments: [{ ...recurring, categoryId: "unknown-category" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, recurringPayments: [{ ...recurring, startDate: "2026-02-30" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, recurringPayments: [{ ...recurring, endDate: "2025-12-31" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, payments: [{ ...valid.payments[0], recurringOccurrenceDate: null }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, payments: [{ ...valid.payments[0], recurringPaymentId: "unknown-rule" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...valid, payments: [valid.payments[0], { ...valid.payments[0], id: "duplicate-occurrence" }] }).ok).toBe(false);
  });

  it("migrates the legacy v1 payment-only snapshot with restorable references", async () => {
    const legacy = legacyBackup({ id: "legacy-payment", groupId: "legacy-group", paymentMethodId: "legacy-method" });
    const parsed = parsePaymentBackup(legacy);

    expect(parsed).toEqual({
      ok: true,
      data: expect.objectContaining({
        schemaVersion: 6,
        categories: [],
        recurringPayments: [],
        payments: [expect.objectContaining({ categoryId: null, categoryName: null, recurringPaymentId: null, recurringOccurrenceDate: null })],
        groups: [expect.objectContaining({ id: "legacy-group", name: group.name, status: "active" })],
        paymentMethods: [expect.objectContaining({ id: "legacy-method", name: paymentMethod.name, isActive: true })],
        settings: null,
      }),
    });
    if (!parsed.ok) throw new Error(parsed.error);

    const result = await importPaymentBackup(parsed.data);

    expect(result).toEqual({ applied: 3, skipped: 0 });
    expect(await getGroup("legacy-group")).toEqual(expect.objectContaining({ id: "legacy-group", name: group.name }));
    expect(await listPaymentMethods(true)).toContainEqual(expect.objectContaining({ id: "legacy-method", name: paymentMethod.name }));
    expect(await getPayment("legacy-payment")).toEqual(expect.objectContaining({ paymentMethodId: "legacy-method", groupId: "legacy-group" }));
  });

  it("rejects a legacy snapshot when a referenced relation name is missing", () => {
    expect(parsePaymentBackup(legacyBackup({ groupName: null }))).toEqual({ ok: false, error: "payments[0].groupNameから参照Entityを復元できません。" });
    expect(parsePaymentBackup(legacyBackup({ paymentMethodName: null, paymentMethodId: "custom-method" }))).toEqual({ ok: false, error: "payments[0].paymentMethodNameから参照Entityを復元できません。" });
  });

  it("imports all entity types in one transaction and creates sync outbox entries", async () => {
    const changes: string[] = [];
    const unsubscribe = subscribeToLocalDataChanges((change) => changes.push(`${change.kind}:${change.entityId}`));

    const result = await importPaymentBackup(backup());

    expect(result).toEqual({ applied: 5, skipped: 0 });
    expect(await listGroups()).toContainEqual(group);
    expect(await listCategories(true)).toContainEqual(category);
    expect(await getCategory(category.id)).toEqual(category);
    expect(await listPaymentMethods(true)).toContainEqual(paymentMethod);
    expect(await listPayments()).toContainEqual(expect.objectContaining({ id: "import-payment", groupId: group.id }));
    expect(await getSettings()).toEqual(settings);
    expect(new Set((await listOutbox()).map((entry) => entry.type))).toEqual(new Set(["GROUP_UPSERT", "CATEGORY_UPSERT", "PAYMENT_METHOD_UPSERT", "PAYMENT_UPSERT", "SETTINGS_UPSERT"]));
    expect(new Set(changes)).toEqual(new Set(["groups:import-group", "categories:import-category", "paymentMethods:import-method", "payments:import-payment", "settings:local"]));

    unsubscribe();
  });

  it("preserves secret status when importing a JSON backup and normalizes older backups to false", async () => {
    const secret = payment("secret-import", { isSecret: true });
    const parsed = parsePaymentBackup(backup({
      payments: [{ ...secret, groupName: group.name, paymentMethodName: paymentMethod.name, categoryName: category.name }],
    }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    await importPaymentBackup(parsed.data);
    expect(await getPayment(secret.id)).toMatchObject({ id: secret.id, isSecret: true });
    expect((await listOutbox()).some((entry) => entry.entityId === secret.id && (entry.payload as Payment).isSecret === true)).toBe(true);

    const previous = legacyBackup({ id: "pre-secret-import" });
    const { isSecret: _isSecret, ...oldPayment } = previous.payments[0];
    const parsedOld = parsePaymentBackup({ ...previous, payments: [oldPayment] });
    expect(parsedOld.ok).toBe(true);
    if (!parsedOld.ok) throw new Error(parsedOld.error);
    expect(parsedOld.data.payments[0].isSecret).toBe(false);
    await importPaymentBackup(parsedOld.data);
    expect(await getPayment("pre-secret-import")).toMatchObject({ isSecret: false });
  });

  it("keeps a newer local entity and applies a newer logical delete", async () => {
    const local = payment("merge-payment", { amount: 900, updatedAt: "2026-09-09T16:00:00.000Z" });
    await savePayment(local);

    const skipped = await importPaymentBackup(backup({
      payments: [{ ...payment("merge-payment"), amount: 100, groupName: group.name, paymentMethodName: paymentMethod.name, categoryName: category.name }],
      groups: [],
      categories: [],
      paymentMethods: [],
      settings: null,
    }));
    expect(skipped).toEqual({ applied: 0, skipped: 1 });
    expect(await getPayment(local.id)).toEqual(local);

    const deleted = payment("merge-payment", { deletedAt: "2026-09-09T17:00:00.000Z", updatedAt: "2026-09-09T17:00:00.000Z" });
    const applied = await importPaymentBackup(backup({ payments: [{ ...deleted, groupName: group.name, paymentMethodName: paymentMethod.name, categoryName: category.name }], groups: [], categories: [], paymentMethods: [], settings: null }));
    expect(applied).toEqual({ applied: 1, skipped: 0 });
    expect(await listPayments()).not.toContainEqual(expect.objectContaining({ id: local.id }));
    expect(await getPayment(local.id)).toMatchObject({ deletedAt: deleted.deletedAt });
    expect((await listOutbox()).some((entry) => entry.entityId === local.id && entry.type === "PAYMENT_DELETE")).toBe(true);
  });

  it("rolls back entity writes when an outbox write fails", async () => {
    const rollbackGroup: Group = { ...group, id: "rollback-group" };
    const imported = payment("rollback-payment", { groupId: rollbackGroup.id });
    const add = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore) {
      if (this.name === "outbox") throw new Error("simulated import outbox failure");
      throw new Error("unexpected object store");
    });

    await expect(importPaymentBackup(backup({ groups: [rollbackGroup], categories: [], paymentMethods: [], settings: null, payments: [{ ...imported, groupName: rollbackGroup.name, categoryName: category.name, paymentMethodName: null }] }))).rejects.toThrow("simulated import outbox failure");
    add.mockRestore();

    expect(await getPayment(imported.id)).toBeUndefined();
    expect(await getGroup(rollbackGroup.id)).toBeUndefined();
    expect((await listOutbox()).some((entry) => entry.entityId === imported.id)).toBe(false);
  });

  it("round-trips archived groups and their references without reselecting them", async () => {
    const archived: Group = { ...group, id: "archived-trip", status: "archived" };
    const expense = payment("archived-expense", { groupId: archived.id });
    const rule = { ...recurring, id: "archived-trip-rule", groupId: archived.id };
    const staleSelection = { ...settings, currentGroupId: archived.id, updatedAt: "2030-01-01T00:00:00.000Z" };
    const exported = buildPaymentExportData([expense], [archived], [paymentMethod], staleSelection, timestamp, [category], [rule]);
    const parsed = parsePaymentBackup(JSON.parse(serializePaymentExportJson(exported)));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data.payments[0].groupName).toBe(archived.name);
    await importPaymentBackup(parsed.data);
    expect(await getGroup(archived.id)).toEqual(archived);
    expect((await getPayment(expense.id))?.groupId).toBe(archived.id);
    expect((await getRecurringPayment(rule.id))?.groupId).toBe(archived.id);
    expect((await getSettings())?.currentGroupId).toBeNull();
    expect(await listOutbox()).toContainEqual(expect.objectContaining({ type: "SETTINGS_UPSERT", payload: await getSettings() }));
  });

  it("merges an imported rename without reverting a locally archived group", async () => {
    const groupId = "merge-archived-group";
    const archivedAt = "2026-09-09T12:10:00.000Z";
    const renamedAt = "2026-09-09T12:20:00.000Z";
    const importGroup = (value: Group) => importPaymentBackup(backup({
      groups: [value], payments: [], categories: [], paymentMethods: [], settings: null,
    }));

    expect(await importGroup({
      ...group, id: groupId, name: "アーカイブ済み", status: "archived",
      updatedAt: archivedAt, statusUpdatedAt: archivedAt,
    })).toEqual({ applied: 1, skipped: 0 });

    // Device B renamed from its old active snapshot. Its name version is
    // newer, but its status version predates the local archive.
    expect(await importGroup({
      ...group, id: groupId, name: "旧端末の名前", status: "active",
      updatedAt: renamedAt, statusUpdatedAt: timestamp,
    })).toEqual({ applied: 1, skipped: 0 });

    expect(await getGroup(groupId)).toMatchObject({
      name: "旧端末の名前", status: "archived",
      updatedAt: renamedAt, statusUpdatedAt: archivedAt, deletedAt: null,
    });
  });

  it("keeps an explicit local restore when an older archived backup is imported", async () => {
    const groupId = "merge-restored-group";
    const restoredAt = "2026-09-09T12:10:00.000Z";
    const importedAt = "2026-09-09T12:20:00.000Z";
    const oldArchiveAt = "2026-09-09T12:00:00.000Z";
    const oldDeletedAt = "2026-09-09T12:05:00.000Z";
    const importGroup = (value: Group) => importPaymentBackup(backup({
      groups: [value], payments: [], categories: [], paymentMethods: [], settings: null,
    }));

    expect(await importGroup({
      ...group, id: groupId, name: "再表示後", status: "active",
      updatedAt: restoredAt, statusUpdatedAt: restoredAt,
    })).toEqual({ applied: 1, skipped: 0 });

    // The imported backup was made before the restore. Its newer name still
    // applies, but the stale archive/deletion must not undo the restore.
    expect(await importGroup({
      ...group, id: groupId, name: "古いアーカイブ", status: "archived",
      updatedAt: importedAt, statusUpdatedAt: oldArchiveAt, deletedAt: oldDeletedAt,
    })).toEqual({ applied: 1, skipped: 0 });

    expect(await getGroup(groupId)).toMatchObject({
      name: "古いアーカイブ", status: "active",
      updatedAt: importedAt, statusUpdatedAt: restoredAt, deletedAt: null,
    });
  });

  it("applies newer imported group transitions and keeps equal versions local", async () => {
    const groupId = "merge-transition-group";
    const baseAt = "2026-09-09T12:00:00.000Z";
    const archiveAt = "2026-09-09T12:10:00.000Z";
    const restoreAt = "2026-09-09T12:20:00.000Z";
    const deleteAt = "2026-09-09T12:30:00.000Z";
    const importGroup = (value: Group) => importPaymentBackup(backup({
      groups: [value], payments: [], categories: [], paymentMethods: [], settings: null,
    }));

    expect(await importGroup({
      ...group, id: groupId, name: "ローカル", status: "active",
      updatedAt: baseAt, statusUpdatedAt: baseAt,
    })).toEqual({ applied: 1, skipped: 0 });

    // Equal versions keep the local Group, matching import's strictly-newer
    // rule for other entities.
    expect(await importGroup({
      ...group, id: groupId, name: "同時刻", status: "archived",
      updatedAt: baseAt, statusUpdatedAt: baseAt,
    })).toEqual({ applied: 0, skipped: 1 });
    expect(await getGroup(groupId)).toMatchObject({ name: "ローカル", status: "active" });

    // A newer status version wins while an equal name version stays local.
    expect(await importGroup({
      ...group, id: groupId, name: "古い名前", status: "archived",
      updatedAt: baseAt, statusUpdatedAt: archiveAt,
    })).toEqual({ applied: 1, skipped: 0 });
    expect(await getGroup(groupId)).toMatchObject({
      name: "ローカル", status: "archived", statusUpdatedAt: archiveAt,
    });
    expect((await listOutbox()).some((entry) => entry.entityId === groupId &&
      entry.type === "GROUP_UPSERT" &&
      (entry.payload as Group).status === "archived" &&
      (entry.payload as Group).statusUpdatedAt === archiveAt)).toBe(true);

    // A newer restore reopens it.
    expect(await importGroup({
      ...group, id: groupId, name: "再表示", status: "active",
      updatedAt: restoreAt, statusUpdatedAt: restoreAt,
    })).toEqual({ applied: 1, skipped: 0 });
    expect(await getGroup(groupId)).toMatchObject({
      name: "再表示", status: "active", deletedAt: null, statusUpdatedAt: restoreAt,
    });

    // A newer deletion wins and is recorded as GROUP_DELETE.
    expect(await importGroup({
      ...group, id: groupId, name: "再表示", status: "archived",
      updatedAt: deleteAt, statusUpdatedAt: deleteAt, deletedAt: deleteAt,
    })).toEqual({ applied: 1, skipped: 0 });
    expect(await getGroup(groupId)).toMatchObject({ deletedAt: deleteAt });
    expect((await listOutbox()).some((entry) => entry.entityId === groupId &&
      entry.type === "GROUP_DELETE" &&
      (entry.payload as Group).deletedAt === deleteAt)).toBe(true);
  });

  it("imports recurring occurrence skips and validates their schedule identity", async () => {
    const data = backup({
      payments: [], groups: [group], categories: [category], paymentMethods: [paymentMethod],
      recurringPayments: [recurring], recurringOccurrenceSkips: [recurringSkip], settings: null,
    });
    const parsed = parsePaymentBackup(data);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data.recurringOccurrenceSkips).toEqual([recurringSkip]);
    await importPaymentBackup(parsed.data);
    expect(await getRecurringOccurrenceSkip(recurringSkip.id)).toEqual(recurringSkip);
    expect(parsePaymentBackup({ ...data, recurringOccurrenceSkips: [{ ...recurringSkip, id: "wrong" }] }).ok).toBe(false);
    expect(parsePaymentBackup({ ...data, recurringOccurrenceSkips: [{ ...recurringSkip, occurrenceDate: "2026-02-01" }] }).ok).toBe(false);
    const { recurringOccurrenceSkips: _skips, ...legacyV4 } = data;
    expect(parsePaymentBackup({ ...legacyV4, schemaVersion: 4 })).toMatchObject({ ok: true, data: { recurringOccurrenceSkips: [] } });

    const recordedPayment = {
      ...payment("recurring:import-recurring-rent:2026-01-31"),
      recurringPaymentId: recurring.id,
      recurringOccurrenceDate: "2026-01-31",
    };
    const withPayment = backup({
      ...data,
      payments: [{ ...recordedPayment, groupName: group.name, paymentMethodName: paymentMethod.name, categoryName: category.name }],
    });
    const recorded = parsePaymentBackup(withPayment);
    expect(recorded.ok).toBe(true);
    if (!recorded.ok) throw new Error(recorded.error);
    expect(recorded.data.recurringOccurrenceSkips[0]).toMatchObject({ isSkipped: false });
  });

  it("imports payment presets and validates their item references", async () => {
    const presetMethod: PaymentMethod = { ...paymentMethod, id: "preset-method" };
    const presetCategory: Category = { ...category, id: "preset-category" };
    const presetGroup: Group = { ...group, id: "preset-group" };
    const preset: PaymentPreset = {
      ...paymentPreset,
      id: "preset-import",
      items: paymentPreset.items.map((item) => ({
        ...item,
        paymentMethodId: presetMethod.id,
        categoryId: presetCategory.id,
        groupId: presetGroup.id,
      })),
    };
    const data = backup({
      payments: [],
      groups: [presetGroup],
      categories: [presetCategory],
      paymentMethods: [presetMethod],
      recurringPayments: [],
      paymentPresets: [preset],
      settings: null,
    });
    const parsed = parsePaymentBackup(JSON.parse(serializePaymentExportJson(data)));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    const result = await importPaymentBackup(parsed.data);
    expect(result).toEqual({ applied: 4, skipped: 0 });
    expect(await getPaymentPreset(preset.id)).toEqual(preset);
    expect((await listOutbox()).some((entry) => entry.type === "PRESET_UPSERT" && entry.entityId === preset.id)).toBe(true);

    const brokenItem = { ...preset, items: [{ ...preset.items[0], paymentMethodId: "missing-preset-method" }] };
    expect(parsePaymentBackup({ ...data, schemaVersion: 6, paymentPresets: [brokenItem] }).ok).toBe(false);
    const duplicateItems = { ...preset, items: [preset.items[0], { ...preset.items[1], id: preset.items[0].id }] };
    expect(parsePaymentBackup({ ...data, schemaVersion: 6, paymentPresets: [duplicateItems] }).ok).toBe(false);
  });

  it("merges imported preset content without reviving an archive", async () => {
    const presetMethod: PaymentMethod = { ...paymentMethod, id: "preset-merge-method" };
    const presetCategory: Category = { ...category, id: "preset-merge-category" };
    const presetGroup: Group = { ...group, id: "preset-merge-group" };
    const base: PaymentPreset = {
      ...paymentPreset,
      id: "preset-merge",
      items: [{ id: "line", title: "明細", amount: 100, paymentMethodId: presetMethod.id, categoryId: presetCategory.id, groupId: presetGroup.id, isSecret: false }],
      statusUpdatedAt: "2026-09-09T12:10:00.000Z",
      updatedAt: "2026-09-09T12:10:00.000Z",
      isActive: false,
    };
    const data = (preset: PaymentPreset) => backup({
      payments: [], groups: [presetGroup], categories: [presetCategory], paymentMethods: [presetMethod],
      recurringPayments: [], paymentPresets: [preset], settings: null,
    });

    await importPaymentBackup(data(base));
    expect(await getPaymentPreset(base.id)).toMatchObject({ isActive: false });

    // Newer content from a device that still saw the preset active.
    await importPaymentBackup(data({
      ...base, name: "旧端末の編集", isActive: true,
      updatedAt: "2026-09-09T12:20:00.000Z", statusUpdatedAt: "2026-09-09T12:00:00.000Z",
    }));
    expect(await getPaymentPreset(base.id)).toMatchObject({
      name: "旧端末の編集", isActive: false, statusUpdatedAt: "2026-09-09T12:10:00.000Z",
    });

    // An explicit restore wins; a stale archived backup cannot undo it.
    await importPaymentBackup(data({
      ...base, name: "再表示", isActive: true,
      updatedAt: "2026-09-09T12:30:00.000Z", statusUpdatedAt: "2026-09-09T12:30:00.000Z",
    }));
    await importPaymentBackup(data({
      ...base, name: "古いアーカイブ", isActive: false,
      updatedAt: "2026-09-09T12:40:00.000Z", statusUpdatedAt: "2026-09-09T12:00:00.000Z",
    }));
    expect(await getPaymentPreset(base.id)).toMatchObject({
      name: "古いアーカイブ", isActive: true, statusUpdatedAt: "2026-09-09T12:30:00.000Z",
    });
  });

  it("keeps the current schedule on a newer legacy rename, including in the outbox", async () => {
    const rule = { ...recurring, id: "import-renamed-rule", schedule: { interval: 3, monthDay: 30 } };
    await importPaymentBackup(backup({ recurringPayments: [rule], payments: [] }));
    const renamed = { ...recurring, id: rule.id, updatedAt: "2028-01-01T00:00:00.000Z", name: "改名" };
    const old = parsePaymentBackup({ ...backup({ recurringPayments: [renamed], payments: [] }), schemaVersion: 4 });
    if (!old.ok) throw new Error(old.error);
    await importPaymentBackup(old.data);
    expect(await getRecurringPayment(rule.id)).toEqual({ ...renamed, schedule: rule.schedule });
    expect(await listOutbox()).toContainEqual(expect.objectContaining({
      entityId: rule.id, type: "RECURRING_UPSERT", payload: { ...renamed, schedule: rule.schedule },
    }));
  });

  it("imports archived rules and deleted recurring-payment tombstones", async () => {
    const isolatedGroup = { ...group, id: "recurring-import-group" };
    const isolatedCategory = { ...category, id: "recurring-import-category" };
    const isolatedMethod = { ...paymentMethod, id: "recurring-import-method" };
    const isolatedRule = { ...recurring, paymentMethodId: isolatedMethod.id, groupId: isolatedGroup.id, categoryId: isolatedCategory.id };
    const tombstone = { ...payment("recurring:import-recurring-rent:2026-01-31"),
      groupId: isolatedGroup.id, categoryId: isolatedCategory.id, paymentMethodId: isolatedMethod.id,
      recurringPaymentId: isolatedRule.id, recurringOccurrenceDate: "2026-01-31",
      deletedAt: "2026-02-01T12:00:00.000Z", updatedAt: "2026-02-01T12:00:00.000Z" };
    const result = await importPaymentBackup(backup({
      groups: [isolatedGroup], categories: [isolatedCategory], paymentMethods: [isolatedMethod], recurringPayments: [isolatedRule],
      payments: [{ ...tombstone, groupName: isolatedGroup.name, categoryName: isolatedCategory.name, paymentMethodName: isolatedMethod.name }],
      settings: null,
    }));
    expect(result.applied).toBeGreaterThanOrEqual(2);
    expect(await getRecurringPayment(isolatedRule.id)).toMatchObject({ amountType: "fixed", isActive: false, frequency: "monthly" });
    expect(await getPayment(tombstone.id)).toMatchObject({
      recurringPaymentId: isolatedRule.id,
      recurringOccurrenceDate: "2026-01-31",
      deletedAt: tombstone.deletedAt,
    });
    expect(await listPayments()).not.toContainEqual(expect.objectContaining({ id: tombstone.id }));
    expect((await listOutbox()).some((entry) => entry.type === "RECURRING_UPSERT" && entry.entityId === isolatedRule.id)).toBe(true);
    expect((await listOutbox()).some((entry) => entry.type === "PAYMENT_DELETE" && entry.entityId === tombstone.id)).toBe(true);
  });
});
