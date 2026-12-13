import "fake-indexeddb/auto";
import { afterAll, describe, expect, it, vi } from "vitest";

const windowMock = new EventTarget();
Object.defineProperty(windowMock, "indexedDB", { value: globalThis.indexedDB });
Object.defineProperty(globalThis, "window", { value: windowMock, configurable: true });
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });

import {
  getCategory,
  getGroup,
  getPayment,
  getPaymentPreset,
  getSettings,
  getSyncState,
  listGroups,
  listAllGroups,
  setGroupStatus,
  listCategories,
  listPaymentMethods,
  listOutbox,
  listPayments,
  removeGroup,
  removeCategory,
  removePayment,
  saveGroup,
  savePaymentPreset,
  executePaymentPreset,
  setPaymentPresetActive,
  saveCategory,
  savePayment,
  savePaymentMethod,
  addPaymentMethod,
  commitPaymentMethodChanges,
  renamePaymentMethod,
  movePaymentMethod,
  setPaymentMethodActive,
  saveSettings,
  applyRemoteChanges,
  confirmSyncMigration,
  subscribeToOutboxChanges,
  subscribeToLocalDataChanges,
  trySync,
} from "../src/lib/db";
import { paymentMethodDraftChangeCount, paymentMethodDrafts } from "../src/lib/payment-method-draft";
import type { Category, Payment, PaymentMethod, PaymentPreset } from "../src/lib/types";
import { createPayment } from "../src/lib/payment";
import type { ResolvedPresetItem } from "../src/lib/payment-preset";

const databaseName = "payment-manager-local";

function payment(id: string): Payment {
  const timestamp = new Date().toISOString();
  return {
    id,
    amount: 1200,
    paymentMethodId: "default-method-0",
    title: "テスト",
    groupId: null,
    categoryId: null,
    paidAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    deletedAt: null,
    isSecret: false,
  };
}

function group(id: string) {
  const timestamp = new Date().toISOString();
  return {
    id,
    name: "テストグループ",
    status: "active" as const,
    statusUpdatedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    deletedAt: null,
  };
}

function category(id: string): Category {
  const timestamp = "2026-01-01T00:00:00.000Z";
  return { id, name: "交通費", isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
}

async function deleteStoredPaymentMethod(id: string) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction("paymentMethods", "readwrite");
    transaction.objectStore("paymentMethods").delete(id);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  db.close();
}

describe("IndexedDB entity/outbox atomicity", () => {
  afterAll(async () => {
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(databaseName);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  });

  it("upgrades an existing v1 database without deleting payments, defaulting categories to null", async () => {
    const legacy = { ...payment("v1-before-categories") } as Partial<Payment>;
    delete legacy.categoryId;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => {
        const oldStores = ["payments", "groups", "paymentMethods", "settings", "outbox", "syncState"];
        oldStores.forEach((name) => request.result.createObjectStore(name, { keyPath: "id" }));
        request.transaction?.objectStore("payments").put(legacy);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();

    expect(await getPayment(legacy.id!)).toMatchObject({ id: legacy.id, categoryId: null });
    expect(await listCategories()).toEqual([]);
    expect((await listPayments()).find((item) => item.id === legacy.id)?.categoryId).toBeNull();
  });

  it("commits the payment and its outbox operation together", async () => {
    const saved = payment("atomic-success");

    await savePayment(saved);

    expect(await getPayment(saved.id)).toEqual(saved);
    expect((await listOutbox()).some((entry) => entry.entityId === saved.id && entry.type === "PAYMENT_UPSERT")).toBe(true);
  });

  it("records preset lines atomically and deduplicates the same execution token", async () => {
    const timestamp = "2026-09-09T12:00:00.000Z";
    const preset: PaymentPreset = {
      id: "atomic-preset",
      name: "通勤",
      items: [
        { id: "out", title: "行き", amount: 210, paymentMethodId: "preset-method", groupId: null, categoryId: null, isSecret: false },
        { id: "back", title: "帰り", amount: 250, paymentMethodId: "preset-method", groupId: null, categoryId: null, isSecret: false },
      ],
      isActive: true,
      statusUpdatedAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
      deletedAt: null,
    };
    const items: ResolvedPresetItem[] = preset.items.map((item) => ({
      itemId: item.id,
      title: item.title,
      amount: item.amount,
      paymentMethodId: item.paymentMethodId,
      groupId: item.groupId,
      categoryId: item.categoryId,
      isSecret: item.isSecret,
      included: true,
      warnings: [],
      error: null,
    }));
    await savePaymentPreset(preset);
    await savePaymentMethod({
      id: "preset-method", name: "現金", sortOrder: 0, isActive: true,
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    });

    const first = await executePaymentPreset({
      preset,
      items,
      executionId: "execution-1",
      paidAt: "2026-09-09T15:00:00.000Z",
      timestamp,
    });
    expect(first.map((payment) => payment.id)).toEqual([
      "preset:execution-1:out",
      "preset:execution-1:back",
    ]);
    expect(await listPayments()).toEqual(expect.arrayContaining(first));
    const outboxAfterFirst = (await listOutbox()).filter((entry) => first.some((payment) => payment.id === entry.entityId));
    expect(outboxAfterFirst).toHaveLength(2);
    expect(outboxAfterFirst.every((entry) => entry.type === "PAYMENT_UPSERT")).toBe(true);

    const retried = await executePaymentPreset({
      preset,
      items,
      executionId: "execution-1",
      paidAt: "2026-09-10T15:00:00.000Z",
      timestamp,
    });
    expect(retried).toEqual(first);
    expect((await listOutbox()).filter((entry) => first.some((payment) => payment.id === entry.entityId))).toHaveLength(2);

    const intentionalRerun = await executePaymentPreset({
      preset,
      items,
      executionId: "execution-2",
      paidAt: "2026-09-09T15:00:00.000Z",
      timestamp,
    });
    expect(intentionalRerun).toHaveLength(2);
    expect((await listPayments()).filter((payment) => payment.id.startsWith("preset:"))).toHaveLength(4);
    await deleteStoredPaymentMethod("preset-method");
  });

  it("rolls back every preset line when an outbox write fails", async () => {
    const timestamp = "2026-09-09T12:00:00.000Z";
    const preset: PaymentPreset = {
      id: "rollback-preset", name: "失敗", isActive: true, statusUpdatedAt: timestamp,
      items: [{ id: "line", title: "明細", amount: 500, paymentMethodId: "preset-method", groupId: null, categoryId: null, isSecret: false }],
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    };
    const items: ResolvedPresetItem[] = [{
      itemId: "line", title: "明細", amount: 500, paymentMethodId: "preset-method",
      groupId: null, categoryId: null, isSecret: false, included: true, warnings: [], error: null,
    }];
    await savePaymentPreset(preset);
    await savePaymentMethod({
      id: "preset-method", name: "現金", sortOrder: 0, isActive: true,
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    });
    const add = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, value) {
      if (value.type === "PAYMENT_UPSERT") throw new Error("simulated preset outbox failure");
      return IDBObjectStore.prototype.put.call(this, value);
    });
    try {
      await expect(executePaymentPreset({
        preset, items, executionId: "rollback-run", paidAt: timestamp, timestamp,
      })).rejects.toThrow("simulated preset outbox failure");
    } finally {
      add.mockRestore();
    }
    expect(await getPayment("preset:rollback-run:line")).toBeUndefined();
    expect((await listOutbox()).some((entry) => entry.entityId === "preset:rollback-run:line")).toBe(false);
    await deleteStoredPaymentMethod("preset-method");
  });

  it("keeps a concurrent tab's archive when saving stale preset content", async () => {
    const timestamp = "2026-09-09T12:00:00.000Z";
    const preset: PaymentPreset = {
      id: "stale-preset", name: "初期", isActive: true, statusUpdatedAt: timestamp,
      items: [{ id: "line", title: "明細", amount: 100, paymentMethodId: "preset-method", groupId: null, categoryId: null, isSecret: false }],
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    };
    await savePaymentPreset(preset);
    await setPaymentPresetActive(preset.id, false);
    const archived = await getPaymentPreset(preset.id);
    if (!archived) throw new Error("archived preset was not stored");

    await savePaymentPreset({
      ...preset,
      name: "別タブの名前",
      updatedAt: "2026-09-09T13:00:00.000Z",
    });
    expect(await getPaymentPreset(preset.id)).toMatchObject({
      name: "別タブの名前",
      isActive: false,
      statusUpdatedAt: archived.statusUpdatedAt,
      deletedAt: null,
    });
  });

  it("defaults an old IndexedDB payment without a secret flag to false", async () => {
    // Simulate a record created before the isSecret field existed.
    await savePayment(payment("legacy-secret-default"));
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const legacy = { ...payment("legacy-secret-default") } as Partial<Payment>;
    delete legacy.isSecret;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("payments", "readwrite");
      tx.objectStore("payments").put(legacy);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();

    expect(await getPayment("legacy-secret-default")).toMatchObject({ isSecret: false });
    expect((await listPayments()).find((entry) => entry.id === "legacy-secret-default")?.isSecret).toBe(false);
  });

  it("stores a secret flag in both local records and the sync outbox", async () => {
    const saved = { ...payment("secret-sync-outbox"), isSecret: true };
    await savePayment(saved);
    expect(await getPayment(saved.id)).toMatchObject({ isSecret: true });
    expect((await listOutbox()).some((entry) => entry.entityId === saved.id && (entry.payload as Payment)?.isSecret === true)).toBe(true);
  });

  it("supports payment registration, editing, logical deletion, and undo", async () => {
    const saved = { ...payment("payment-flow"), title: null };
    await savePayment(saved);

    expect(await listPayments()).toContainEqual(saved);

    const edited = { ...saved, amount: 2400, title: "昼食", updatedAt: new Date().toISOString() };
    await savePayment(edited);

    expect(await getPayment(edited.id)).toEqual(edited);

    await removePayment(edited.id);

    expect(await getPayment(edited.id)).toMatchObject({ id: edited.id, deletedAt: expect.any(String) });
    expect((await listPayments()).some((item) => item.id === edited.id)).toBe(false);
    expect((await listOutbox()).some((entry) => entry.entityId === edited.id && entry.type === "PAYMENT_DELETE")).toBe(true);
  });

  it("automatically assigns the current group when creating a payment", async () => {
    const currentGroup = group("current-group-flow");
    const settings = {
      id: "local" as const,
      currentGroupId: currentGroup.id,
      createdAt: currentGroup.createdAt,
      updatedAt: currentGroup.updatedAt,
    };

    await saveGroup(currentGroup);
    await saveSettings(settings);
    const saved = createPayment({
      id: "current-group-payment",
      amount: 1800,
      paymentMethodId: "default-method-0",
      title: "",
      currentGroupId: (await getSettings())?.currentGroupId,
      timestamp: new Date().toISOString(),
    });
    await savePayment(saved);

    expect(saved.groupId).toBe(currentGroup.id);
    expect((await getPayment(saved.id))?.groupId).toBe(currentGroup.id);
  });

  it("rolls back the payment when the outbox write fails", async () => {
    const failed = payment("atomic-failure");
    const add = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore) {
      if (this.name === "outbox") throw new Error("simulated outbox failure");
      throw new Error("unexpected object store");
    });

    await expect(savePayment(failed)).rejects.toThrow("simulated outbox failure");
    add.mockRestore();

    expect(await getPayment(failed.id)).toBeUndefined();
    expect((await listOutbox()).some((entry) => entry.entityId === failed.id)).toBe(false);
    expect((await listPayments()).some((item) => item.id === failed.id)).toBe(false);
  });

  it("rolls back every group-delete change when an outbox write fails", async () => {
    const timestamp = new Date().toISOString();
    const group = {
      id: "atomic-group-failure",
      name: "テストグループ",
      status: "active" as const,
      statusUpdatedAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
      deletedAt: null,
    };
    const groupedPayment = { ...payment("atomic-group-payment"), groupId: group.id };
    const settings = { id: "local" as const, currentGroupId: group.id, createdAt: timestamp, updatedAt: timestamp };

    await saveGroup(group);
    await savePayment(groupedPayment);
    await saveSettings(settings);
    const beforeOutbox = (await listOutbox()).map((entry) => entry.id).sort();

    const add = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore) {
      if (this.name === "outbox") throw new Error("simulated outbox failure");
      throw new Error("unexpected object store");
    });

    await expect(removeGroup(group.id)).rejects.toThrow("simulated outbox failure");
    add.mockRestore();

    expect(await getGroup(group.id)).toEqual(group);
    expect(await getPayment(groupedPayment.id)).toEqual(groupedPayment);
    expect(await getSettings()).toEqual(settings);
    expect((await listOutbox()).map((entry) => entry.id).sort()).toEqual(beforeOutbox);
  });

  it("archives the current group atomically and never restores its selection", async () => {
    const trip = group("archive-trip");
    const expense = { ...payment("archive-payment"), groupId: trip.id };
    await saveGroup(trip);
    await savePayment(expense);
    const selection = { id: "local" as const, currentGroupId: trip.id, createdAt: trip.createdAt, updatedAt: trip.updatedAt };
    await saveSettings(selection);
    const before = new Set((await listOutbox()).map((entry) => entry.id));
    const original = IDBObjectStore.prototype.add;
    const add = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, value) {
      if (value.type === "SETTINGS_UPSERT") throw new Error("settings outbox failed");
      return original.call(this, value);
    });
    try {
      await expect(setGroupStatus(trip.id, "archived")).rejects.toThrow("settings outbox failed");
    } finally {
      add.mockRestore();
    }
    expect(await getGroup(trip.id)).toEqual(trip);
    expect(await getSettings()).toEqual(selection);
    expect(await listOutbox()).toHaveLength(before.size);

    await setGroupStatus(trip.id, "archived");
    expect(await listGroups()).not.toContainEqual(expect.objectContaining({ id: trip.id }));
    expect(await listAllGroups()).toContainEqual(expect.objectContaining({ id: trip.id, status: "archived" }));
    expect(await getPayment(expense.id)).toEqual(expense);
    expect((await getSettings())?.currentGroupId).toBeNull();
    const added = (await listOutbox()).filter((entry) => !before.has(entry.id));
    expect(added.map((entry) => entry.type).sort()).toEqual(["GROUP_UPSERT", "SETTINGS_UPSERT"]);
    await saveSettings(selection);
    await setGroupStatus(trip.id, "active");
    expect((await getSettings())?.currentGroupId).toBeNull();
    expect(await listGroups()).toContainEqual(expect.objectContaining({ id: trip.id }));
  });

  it("keeps a rename from changing the archived status version", async () => {
    const trip = group("status-version-rename");
    await saveGroup(trip);
    await setGroupStatus(trip.id, "archived");
    const archived = await getGroup(trip.id);
    if (!archived) throw new Error("archived group was not stored");

    await saveGroup({
      ...archived,
      name: "名前だけ変更",
      updatedAt: new Date(Date.parse(archived.updatedAt) + 1000).toISOString(),
    });
    const renamed = await getGroup(trip.id);
    expect(renamed).toMatchObject({
      name: "名前だけ変更",
      status: "archived",
      statusUpdatedAt: archived.statusUpdatedAt,
    });
    expect(renamed!.updatedAt > archived.updatedAt).toBe(true);
  });

  it("clears a selection when archive and stale settings arrive in separate pulls", async () => {
    const trip = group("remote-archive-trip");
    const settings = { id: "local" as const, currentGroupId: trip.id, createdAt: trip.createdAt, updatedAt: trip.updatedAt };
    await saveGroup(trip);
    await saveSettings(settings);
    const updatedAt = new Date(Date.parse(trip.updatedAt) + 1000).toISOString();
    const before = await listOutbox();
    await applyRemoteChanges([{ type: "GROUP_UPSERT", entityId: trip.id, payload: { ...trip, status: "archived", updatedAt, statusUpdatedAt: updatedAt } }], "a", await getSyncState());
    expect((await getSettings())?.currentGroupId).toBeNull();
    await applyRemoteChanges([{ type: "SETTINGS_UPSERT", entityId: "local", payload: { ...settings, updatedAt } }], "b", await getSyncState());
    expect((await getSettings())?.currentGroupId).toBeNull();
    expect(await listOutbox()).toEqual(before);
  });

  it("creates groups, toggles the current group, and unlinks payments on deletion", async () => {
    const createdGroup = group("group-flow");
    const groupedPayment = { ...payment("group-flow-payment"), groupId: createdGroup.id };
    const preset: PaymentPreset = {
      id: "group-flow-preset", name: "旅行セット", isActive: true, statusUpdatedAt: createdGroup.updatedAt,
      items: [{ id: "line", title: "入場料", amount: 800, paymentMethodId: "default-method-0", groupId: createdGroup.id, categoryId: null, isSecret: false }],
      createdAt: createdGroup.createdAt, updatedAt: createdGroup.updatedAt, deletedAt: null,
    };
    const initialSettings = { id: "local" as const, currentGroupId: null, createdAt: createdGroup.createdAt, updatedAt: createdGroup.updatedAt };

    await saveGroup(createdGroup);
    await savePayment(groupedPayment);
    await savePaymentPreset(preset);
    await saveSettings(initialSettings);

    expect(await listGroups()).toContainEqual(createdGroup);
    await saveSettings({ ...initialSettings, currentGroupId: createdGroup.id, updatedAt: new Date().toISOString() });
    expect((await getSettings())?.currentGroupId).toBe(createdGroup.id);
    await saveSettings({ ...initialSettings, currentGroupId: null, updatedAt: new Date().toISOString() });
    expect((await getSettings())?.currentGroupId).toBeNull();

    await saveSettings({ ...initialSettings, currentGroupId: createdGroup.id, updatedAt: new Date().toISOString() });
    await removeGroup(createdGroup.id);

    expect(await getGroup(createdGroup.id)).toMatchObject({ id: createdGroup.id, status: "archived", deletedAt: expect.any(String) });
    expect((await getPayment(groupedPayment.id))?.groupId).toBeNull();
    expect((await getPaymentPreset(preset.id))?.items[0].groupId).toBeNull();
    expect((await getSettings())?.currentGroupId).toBeNull();
    expect((await listGroups()).some((item) => item.id === createdGroup.id)).toBe(false);
    expect((await listOutbox()).some((entry) => entry.entityId === createdGroup.id && entry.type === "GROUP_DELETE")).toBe(true);
    expect((await listOutbox()).some((entry) => entry.entityId === preset.id && entry.type === "PRESET_UPSERT")).toBe(true);
  });

  it("maintains independent category and group associations across archive and logical category delete", async () => {
    const createdGroup = group("independent-group");
    const createdCategory = category("independent-category");
    const saved = { ...payment("category-group-payment"), groupId: createdGroup.id, categoryId: createdCategory.id };
    await saveGroup(createdGroup);
    await saveCategory(createdCategory);
    await savePayment(saved);

    expect(await getCategory(createdCategory.id)).toEqual(createdCategory);
    expect(await listCategories()).toContainEqual(createdCategory);
    expect(await getPayment(saved.id)).toEqual(saved);
    expect((await listOutbox()).some((entry) => entry.entityId === createdCategory.id && entry.type === "CATEGORY_UPSERT")).toBe(true);

    const archived = { ...createdCategory, isActive: false, updatedAt: "2026-02-01T00:00:00.000Z" };
    await saveCategory(archived);
    expect(await listCategories()).not.toContainEqual(archived);
    expect(await listCategories(true)).toContainEqual(archived);
    expect(await getPayment(saved.id)).toMatchObject({ groupId: createdGroup.id, categoryId: createdCategory.id });

    const restored = { ...archived, isActive: true, updatedAt: "2026-03-01T00:00:00.000Z" };
    await saveCategory(restored);
    expect(await listCategories()).toContainEqual(restored);

    await removeCategory(createdCategory.id);
    expect(await getCategory(createdCategory.id)).toMatchObject({ isActive: false, deletedAt: expect.any(String) });
    expect((await listCategories(true)).some((entry) => entry.id === createdCategory.id)).toBe(true);
    expect(await getPayment(saved.id)).toMatchObject({ groupId: createdGroup.id, categoryId: createdCategory.id });
    expect((await listOutbox()).some((entry) => entry.entityId === createdCategory.id && entry.type === "CATEGORY_DELETE")).toBe(true);
  });

  it("rolls back a category write if its outbox operation fails", async () => {
    const saved = category("category-atomic-rollback");
    const add = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore) {
      if (this.name === "outbox") throw new Error("simulated outbox failure");
      throw new Error("unexpected object store");
    });
    await expect(saveCategory(saved)).rejects.toThrow("simulated outbox failure");
    add.mockRestore();
    expect(await getCategory(saved.id)).toBeUndefined();
    expect((await listOutbox()).some((entry) => entry.entityId === saved.id)).toBe(false);
  });

  it("notifies subscribers after an outbox-backed write commits", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToOutboxChanges(listener);

    await savePayment(payment("outbox-change"));

    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("supports payment method creation, sorting, archiving, and historical references", async () => {
    const timestamp = new Date().toISOString();
    const first: PaymentMethod = {
      id: "method-first",
      name: "先に表示",
      sortOrder: 0,
      isActive: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      deletedAt: null,
    };
    const active: PaymentMethod = {
      id: "method-active",
      name: "利用中",
      sortOrder: 1,
      isActive: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      deletedAt: null,
    };
    const archived: PaymentMethod = {
      id: "method-archived",
      name: "アーカイブ済み",
      sortOrder: 2,
      isActive: false,
      createdAt: timestamp,
      updatedAt: timestamp,
      deletedAt: null,
    };

    await savePaymentMethod(first);
    await savePaymentMethod(active);
    await savePaymentMethod(archived);

    expect(await listPaymentMethods()).toEqual([first, active]);

    const reorderedFirst = { ...first, sortOrder: 3, updatedAt: new Date().toISOString() };
    await savePaymentMethod(reorderedFirst);

    expect(await listPaymentMethods()).toEqual([active, reorderedFirst]);
    expect(await listPaymentMethods(true)).toEqual([active, archived, reorderedFirst]);

    const historicalPayment = { ...payment("archived-method-payment"), paymentMethodId: archived.id };
    await savePayment(historicalPayment);
    expect((await listPaymentMethods(true)).find((method) => method.id === historicalPayment.paymentMethodId)?.name).toBe(archived.name);
  });

  it("serializes renames and moves against the latest method without losing edits", async () => {
    const first = await addPaymentMethod("移動テストA");
    const second = await addPaymentMethod("移動テストB");
    const third = await addPaymentMethod("移動テストC");

    await Promise.all([
      renamePaymentMethod(second.id, "移動テストB変更後"),
      movePaymentMethod(second.id, -1),
    ]);

    let ordered = (await listPaymentMethods()).filter((method) => [first.id, second.id, third.id].includes(method.id));
    expect(ordered.map((method) => method.name)).toEqual(["移動テストB変更後", "移動テストA", "移動テストC"]);
    expect(new Set((await listPaymentMethods(true)).map((method) => method.sortOrder)).size).toBe((await listPaymentMethods(true)).length);

    await movePaymentMethod(second.id, 1);
    await movePaymentMethod(second.id, -1);
    await setPaymentMethodActive(second.id, false);
    await setPaymentMethodActive(second.id, true);
    ordered = (await listPaymentMethods()).filter((method) => [first.id, second.id, third.id].includes(method.id));
    expect(ordered.find((method) => method.id === second.id)?.name).toBe("移動テストB変更後");
    expect(ordered.at(-1)?.id).toBe(second.id);
    expect((await listOutbox()).some((entry) => entry.entityId === second.id && (entry.payload as PaymentMethod).name === "移動テストB変更後")).toBe(true);
  });

  it("uses a deterministic order for legacy methods with the same sortOrder", async () => {
    const timestamp = new Date().toISOString();
    const common = { sortOrder: 50000, isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
    const first = { ...common, id: "tie-method-a", name: "同順A" };
    const second = { ...common, id: "tie-method-b", name: "同順B" };
    await savePaymentMethod(second);
    await savePaymentMethod(first);

    const listed = await listPaymentMethods();
    expect(listed.indexOf(listed.find((method) => method.id === first.id)!)).toBeLessThan(listed.indexOf(listed.find((method) => method.id === second.id)!));
    await movePaymentMethod(second.id, -1);
    const reordered = await listPaymentMethods();
    expect(reordered.indexOf(reordered.find((method) => method.id === second.id)!)).toBeLessThan(reordered.indexOf(reordered.find((method) => method.id === first.id)!));
    expect(new Set(reordered.map((method) => method.sortOrder)).size).toBe(reordered.length);
  });

  it("rolls back every reordered method and outbox entry if the second outbox write fails", async () => {
    const first = await addPaymentMethod("ロールバックA");
    const second = await addPaymentMethod("ロールバックB");
    const before = await listPaymentMethods(true);
    const beforeOutbox = (await listOutbox()).map((entry) => entry.id).sort();
    const originalAdd = IDBObjectStore.prototype.add;
    let writes = 0;
    const add = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (this.name === "outbox" && ++writes === 2) throw new Error("second outbox write failed");
      return originalAdd.call(this, value, key);
    });

    try {
      await expect(movePaymentMethod(second.id, -1)).rejects.toThrow("second outbox write failed");
    } finally {
      add.mockRestore();
    }

    expect(await listPaymentMethods(true)).toEqual(before);
    expect((await listOutbox()).map((entry) => entry.id).sort()).toEqual(beforeOutbox);
    expect((await listPaymentMethods()).find((method) => method.id === first.id)).toBeDefined();
  });

  it("increments timestamps across rapid edits and keeps the most recent name", async () => {
    const created = await addPaymentMethod("連続編集A");
    const renamed = await renamePaymentMethod(created.id, "連続編集B");
    const renamedAgain = await renamePaymentMethod(created.id, "連続編集C");
    expect(Date.parse(renamed.updatedAt)).toBeGreaterThan(Date.parse(created.updatedAt));
    expect(Date.parse(renamedAgain.updatedAt)).toBeGreaterThan(Date.parse(renamed.updatedAt));
    expect((await listPaymentMethods()).find((method) => method.id === created.id)?.name).toBe("連続編集C");
  });

  it("does not restore tombstoned payment methods as if they were ordinary archives", async () => {
    const timestamp = new Date().toISOString();
    const tombstoned: PaymentMethod = {
      id: "tombstoned-payment-method", name: "削除済みの方法", sortOrder: 99999,
      isActive: false, createdAt: timestamp, updatedAt: timestamp, deletedAt: timestamp,
    };
    await savePaymentMethod(tombstoned);

    await expect(setPaymentMethodActive(tombstoned.id, true)).rejects.toThrow("支払い方法が見つかりません");
    expect((await listPaymentMethods(true)).find((method) => method.id === tombstoned.id)).toEqual(tombstoned);
    expect((await listPaymentMethods()).find((method) => method.id === tombstoned.id)).toBeUndefined();
  });

  it("stages mixed payment method edits without any writes, then commits them together", async () => {
    const first = await addPaymentMethod("一括変更A");
    const second = await addPaymentMethod("一括変更B");
    const snapshot = await listPaymentMethods(true);
    const originalOutbox = await listOutbox();
    const draft = paymentMethodDrafts(snapshot);
    const firstIndex = draft.findIndex((method) => method.id === first.id);
    const secondIndex = draft.findIndex((method) => method.id === second.id);
    draft[firstIndex] = { ...draft[firstIndex], name: "一括変更A後" };
    draft[secondIndex] = { ...draft[secondIndex], isActive: false };
    const moved = draft.splice(firstIndex, 1)[0];
    draft.unshift(moved);
    draft.splice(draft.findIndex((method) => method.id === second.id), 1);
    draft.push({ id: second.id, name: "一括変更B後", isActive: false });
    draft.splice(1, 0, { id: "draft:new-method", name: "一括追加", isActive: true });

    expect(paymentMethodDraftChangeCount(snapshot, draft)).toBeGreaterThan(0);
    expect(await listPaymentMethods(true)).toEqual(snapshot);
    expect(await listOutbox()).toEqual(originalOutbox);

    const all = await commitPaymentMethodChanges(snapshot, draft);
    const updatedFirst = all.find((method) => method.id === first.id)!;
    const updatedSecond = all.find((method) => method.id === second.id)!;
    const created = all.find((method) => method.name === "一括追加")!;
    expect(updatedFirst.name).toBe("一括変更A後");
    expect(updatedSecond.name).toBe("一括変更B後");
    expect(updatedSecond.isActive).toBe(false);
    expect(created.id).not.toBe("draft:new-method");
    expect(created.id).toBeTruthy();
    expect(all.filter((method) => method.isActive && !method.deletedAt).map((method) => method.id).slice(0, 2)).toEqual([first.id, created.id]);
    expect(new Set(all.map((method) => method.sortOrder)).size).toBe(all.length);
    const addedOutbox = (await listOutbox()).filter((entry) => !originalOutbox.some((original) => original.id === entry.id));
    expect(addedOutbox.filter((entry) => entry.entityId === first.id)).toHaveLength(1);
    expect(addedOutbox.filter((entry) => entry.entityId === second.id)).toHaveLength(1);
    expect(addedOutbox.filter((entry) => entry.entityId === created.id)).toHaveLength(1);
    expect((await listPaymentMethods(true)).find((method) => method.id === created.id)).toEqual(created);
  });

  it("rolls back every batched method and outbox operation when the second outbox write fails", async () => {
    const first = await addPaymentMethod("一括失敗A");
    const second = await addPaymentMethod("一括失敗B");
    const snapshot = await listPaymentMethods(true);
    const beforeOutbox = await listOutbox();
    const draft = paymentMethodDrafts(snapshot).map((method) => method.id === first.id
      ? { ...method, name: "保存されないA" }
      : method.id === second.id ? { ...method, name: "保存されないB" } : method);
    const originalAdd = IDBObjectStore.prototype.add;
    let writes = 0;
    const spy = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (this.name === "outbox" && ++writes === 2) throw new Error("batch outbox write failed");
      return originalAdd.call(this, value, key);
    });
    try {
      await expect(commitPaymentMethodChanges(snapshot, draft)).rejects.toThrow("batch outbox write failed");
    } finally {
      spy.mockRestore();
    }
    expect(await listPaymentMethods(true)).toEqual(snapshot);
    expect(await listOutbox()).toEqual(beforeOutbox);
  });

  it("rejects a conflicting stale draft but preserves unrelated remote changes", async () => {
    const first = await addPaymentMethod("競合対象A");
    const second = await addPaymentMethod("競合対象B");
    const snapshot = await listPaymentMethods(true);
    const draft = paymentMethodDrafts(snapshot).map((method) => method.id === first.id ? { ...method, name: "下書きA" } : method);
    const changed = await renamePaymentMethod(first.id, "同期後A");
    const beforeOutbox = await listOutbox();
    await expect(commitPaymentMethodChanges(snapshot, draft)).rejects.toThrow("別の変更");
    expect((await listPaymentMethods(true)).find((method) => method.id === first.id)?.name).toBe(changed.name);
    expect(await listOutbox()).toEqual(beforeOutbox);

    const fresh = await listPaymentMethods(true);
    const nonConflicting = paymentMethodDrafts(fresh).map((method) => method.id === first.id ? { ...method, name: "保存できるA" } : method);
    await renamePaymentMethod(second.id, "別端末B");
    const saved = await commitPaymentMethodChanges(fresh, nonConflicting);
    expect(saved.find((method) => method.id === first.id)?.name).toBe("保存できるA");
    expect(saved.find((method) => method.id === second.id)?.name).toBe("別端末B");
  });

  it("does not reorder a new remote method using an outdated draft", async () => {
    const snapshot = await listPaymentMethods(true);
    const draft = paymentMethodDrafts(snapshot);
    const lastActive = [...draft].reverse().find((method) => method.isActive)!;
    draft.splice(draft.findIndex((method) => method.id === lastActive.id), 1);
    draft.unshift(lastActive);
    const remoteAdded = await addPaymentMethod("他端末の新規追加");
    const current = await listPaymentMethods(true);
    const beforeOutbox = await listOutbox();

    await expect(commitPaymentMethodChanges(snapshot, draft)).rejects.toThrow("別の支払い方法が追加");
    expect(await listPaymentMethods(true)).toEqual(current);
    expect((await listPaymentMethods(true)).find((method) => method.id === remoteAdded.id)?.sortOrder).toBe(remoteAdded.sortOrder);
    expect(await listOutbox()).toEqual(beforeOutbox);
  });

  it("avoids redundant writes and advances timestamps across rapid batch commits", async () => {
    const created = await addPaymentMethod("一括連続A");
    const baseline = await listPaymentMethods(true);
    const beforeOutbox = (await listOutbox()).length;
    await commitPaymentMethodChanges(baseline, paymentMethodDrafts(baseline));
    expect((await listOutbox()).length).toBe(beforeOutbox);
    const renamed = await commitPaymentMethodChanges(baseline, paymentMethodDrafts(baseline).map((method) => method.id === created.id ? { ...method, name: "一括連続B" } : method));
    const renamedMethod = renamed.find((method) => method.id === created.id)!;
    const updated = await commitPaymentMethodChanges(renamed, paymentMethodDrafts(renamed).map((method) => method.id === created.id ? { ...method, name: "一括連続C" } : method));
    expect(Date.parse(renamedMethod.updatedAt)).toBeGreaterThan(Date.parse(created.updatedAt));
    expect(Date.parse(updated.find((method) => method.id === created.id)!.updatedAt)).toBeGreaterThan(Date.parse(renamedMethod.updatedAt));
  });

  it("refuses to restore tombstoned records through a batch draft", async () => {
    const snapshot = await listPaymentMethods(true);
    const tombstone = snapshot.find((method) => method.id === "tombstoned-payment-method")!;
    expect(tombstone.deletedAt).not.toBeNull();
    const draft = paymentMethodDrafts(snapshot).map((method) => method.id === tombstone.id ? { ...method, isActive: true } : method);
    await expect(commitPaymentMethodChanges(snapshot, draft)).rejects.toThrow("再表示できません");
    expect((await listPaymentMethods(true)).find((method) => method.id === tombstone.id)).toEqual(tombstone);
  });

  it("does not push local data before migration confirmation", async () => {
    await savePayment(payment("sync-confirmation-gate"));
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await expect(trySync("unconfirmed-user")).resolves.toBe("pending");

    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockRestore();
  });

  it("keeps the outbox when sync fails", async () => {
    const pendingPayment = payment("sync-failure");
    await savePayment(pendingPayment);
    await confirmSyncMigration("test-user");
    const before = await listOutbox();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));

    await expect(trySync("test-user")).resolves.toBe("pending");

    expect(await listOutbox()).toEqual(before);
    fetchMock.mockRestore();
  });

  it("notifies subscribers after sync removes accepted outbox entries", async () => {
    const outbox = await listOutbox();
    await confirmSyncMigration("test-user");
    const listener = vi.fn();
    const unsubscribe = subscribeToOutboxChanges(listener);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ accepted: outbox.map((entry) => entry.id), changes: [] }), {
        headers: { "Content-Type": "application/json" },
      }))
      .mockResolvedValue(new Response(JSON.stringify({ changes: [], nextCursor: null, hasMore: false }), {
        headers: { "Content-Type": "application/json" },
      }));

    await expect(trySync("test-user")).resolves.toBe("synced");

    expect(listener).toHaveBeenCalledTimes(1);
    expect(await listOutbox()).toEqual([]);
    fetchMock.mockRestore();
    unsubscribe();
  });

  it("coalesces an outbox-triggered sync while the current sync is in flight", async () => {
    await savePayment(payment("sync-single-flight"));
    await confirmSyncMigration("test-user");
    const outbox = await listOutbox();
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ accepted: outbox.map((entry) => entry.id), changes: [] }), {
        headers: { "Content-Type": "application/json" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ changes: [], nextCursor: null, hasMore: false }), {
        headers: { "Content-Type": "application/json" },
      }));
    const trigger = vi.fn(() => void trySync("test-user"));
    const unsubscribe = subscribeToOutboxChanges(trigger);

    await expect(trySync("test-user")).resolves.toBe("synced");

    expect(trigger).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockRestore();
    unsubscribe();
  });

  it("reruns sync when a local change is created during an in-flight sync", async () => {
    await confirmSyncMigration("test-user");
    let releaseFirstPush!: (response: Response) => void;
    let resolveFirstPushStarted!: () => void;
    const firstPush = new Promise<Response>((resolve) => { releaseFirstPush = resolve; });
    const firstPushStarted = new Promise<void>((resolve) => { resolveFirstPushStarted = resolve; });
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => {
        resolveFirstPushStarted();
        return firstPush;
      })
      .mockResolvedValueOnce(new Response(JSON.stringify({ changes: [], nextCursor: null, hasMore: false }), {
        headers: { "Content-Type": "application/json" },
      }))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ accepted: (await listOutbox()).map((entry) => entry.id), changes: [] }), {
        headers: { "Content-Type": "application/json" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ changes: [], nextCursor: null, hasMore: false }), {
        headers: { "Content-Type": "application/json" },
      }));

    const sync = trySync("test-user");
    await firstPushStarted;
    await savePayment(payment("sync-during-flight"));
    releaseFirstPush(new Response(JSON.stringify({ accepted: [], changes: [] }), {
      headers: { "Content-Type": "application/json" },
    }));

    await expect(sync).resolves.toBe("synced");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(await listOutbox()).toEqual([]);
    fetchMock.mockRestore();
  });

  it("applies remote changes without creating outbox entries", async () => {
    const timestamp = "2026-09-07T00:00:00.000Z";
    const remote = payment("remote-apply");
    const remoteChange = {
      type: "PAYMENT_UPSERT" as const,
      entityId: remote.id,
      payload: { ...remote, createdAt: timestamp, updatedAt: timestamp, paidAt: timestamp },
    };
    const listener = vi.fn();
    const unsubscribe = subscribeToLocalDataChanges(listener);

    await applyRemoteChanges([remoteChange], "remote-cursor", await getSyncState());

    expect(await getPayment(remote.id)).toEqual(remoteChange.payload);
    expect((await listOutbox()).some((entry) => entry.entityId === remote.id)).toBe(false);
    expect(await getSyncState()).toMatchObject({ cursor: "remote-cursor", lastSyncedAt: expect.any(String) });
    expect(listener).toHaveBeenCalledWith({ kind: "payments", entityId: remote.id, source: "remote" });
    unsubscribe();
  });

  it("applies remote category changes without creating local outbox operations", async () => {
    const remote = category("remote-category-sync");
    const listener = vi.fn();
    const unsubscribe = subscribeToLocalDataChanges(listener);
    const before = (await listOutbox()).filter((entry) => entry.entityId === remote.id);
    await applyRemoteChanges([
      { type: "CATEGORY_UPSERT", entityId: remote.id, payload: remote },
    ], "remote-category-cursor", await getSyncState());

    expect(await getCategory(remote.id)).toEqual(remote);
    expect((await listOutbox()).filter((entry) => entry.entityId === remote.id)).toEqual(before);
    expect(listener).toHaveBeenCalledWith({ kind: "categories", entityId: remote.id, source: "remote" });
    unsubscribe();
  });

  it("keeps an existing category when a newer legacy remote payment omits categoryId", async () => {
    const createdCategory = category("category-legacy-pull");
    const local = { ...payment("category-legacy-payment"), categoryId: createdCategory.id, updatedAt: "2026-09-07T00:01:00.000Z" };
    await saveCategory(createdCategory);
    await savePayment(local);
    const { categoryId: _omitted, ...legacyPayload } = { ...local, amount: 2000, updatedAt: "2026-09-07T00:02:00.000Z" };
    await applyRemoteChanges([
      { type: "PAYMENT_UPSERT", entityId: local.id, payload: legacyPayload },
    ], "legacy-category-cursor", await getSyncState());
    expect(await getPayment(local.id)).toMatchObject({ amount: 2000, categoryId: createdCategory.id });

    await applyRemoteChanges([
      { type: "PAYMENT_UPSERT", entityId: local.id, payload: { ...legacyPayload, categoryId: null, updatedAt: "2026-09-07T00:03:00.000Z" } },
    ], "clear-category-cursor", await getSyncState());
    expect(await getPayment(local.id)).toMatchObject({ amount: 2000, categoryId: null });
  });

  it("keeps a local secret flag when a newer legacy remote update omits the field", async () => {
    const local = { ...payment("secret-legacy-pull"), isSecret: true, updatedAt: "2026-09-07T00:01:00.000Z" };
    await savePayment(local);
    const { isSecret: _omitted, ...legacyPayload } = { ...local, amount: 999, updatedAt: "2026-09-07T00:02:00.000Z" };
    await applyRemoteChanges([
      { type: "PAYMENT_UPSERT", entityId: local.id, payload: legacyPayload },
    ], "secret-legacy-pull-cursor", await getSyncState());
    expect(await getPayment(local.id)).toMatchObject({ isSecret: true, amount: 999 });

    await applyRemoteChanges([
      { type: "PAYMENT_UPSERT", entityId: local.id, payload: { ...legacyPayload, isSecret: false, updatedAt: "2026-09-07T00:03:00.000Z" } },
    ], "secret-explicit-off-cursor", await getSyncState());
    expect(await getPayment(local.id)).toMatchObject({ isSecret: false, amount: 999 });
  });

  it("keeps a pending local change when the remote version is older", async () => {
    const local = { ...payment("remote-lww"), updatedAt: "2026-09-07T00:02:00.000Z" };
    const olderRemote = {
      ...local,
      amount: 1,
      updatedAt: "2026-09-07T00:01:00.000Z",
    };
    await savePayment(local);

    await applyRemoteChanges([
      { type: "PAYMENT_UPSERT", entityId: local.id, payload: olderRemote },
    ], "remote-lww-cursor", await getSyncState());

    expect(await getPayment(local.id)).toEqual(local);
    expect((await listOutbox()).some((entry) => entry.entityId === local.id)).toBe(true);
  });

  it("resolves delete/update conflicts by updatedAt without adding remote outbox entries", async () => {
    const localUpdate = {
      ...payment("delete-update-remote-delete"),
      updatedAt: "2026-09-08T00:01:00.000Z",
    };
    const remoteDelete = {
      ...localUpdate,
      updatedAt: "2026-09-08T00:02:00.000Z",
      deletedAt: "2026-09-08T00:02:00.000Z",
    };
    await savePayment(localUpdate);
    const outboxBeforeRemoteDelete = (await listOutbox()).filter((entry) => entry.entityId === localUpdate.id);

    await applyRemoteChanges([
      { type: "PAYMENT_DELETE", entityId: localUpdate.id, payload: remoteDelete },
    ], "delete-wins-cursor", await getSyncState());

    expect(await getPayment(localUpdate.id)).toEqual(remoteDelete);
    expect((await listOutbox()).filter((entry) => entry.entityId === localUpdate.id)).toEqual(outboxBeforeRemoteDelete);

    const localDelete = {
      ...payment("delete-update-local-delete"),
    };
    await savePayment(localDelete);
    await removePayment(localDelete.id);
    const storedLocalDelete = await getPayment(localDelete.id);
    if (!storedLocalDelete) throw new Error("local delete was not stored");
    const outboxBeforeRemoteUpdate = (await listOutbox()).filter((entry) => entry.entityId === localDelete.id);
    expect(outboxBeforeRemoteUpdate.filter((entry) => entry.type === "PAYMENT_DELETE")).toEqual([
      expect.objectContaining({ type: "PAYMENT_DELETE", entityId: localDelete.id }),
    ]);
    const olderRemoteUpdate = {
      ...storedLocalDelete,
      amount: 1,
      updatedAt: new Date(Date.parse(storedLocalDelete.updatedAt) - 1000).toISOString(),
      deletedAt: null,
    };

    await applyRemoteChanges([
      { type: "PAYMENT_UPSERT", entityId: localDelete.id, payload: olderRemoteUpdate },
    ], "update-loses-cursor", await getSyncState());

    expect(await getPayment(localDelete.id)).toEqual(storedLocalDelete);
    expect((await listOutbox()).filter((entry) => entry.entityId === localDelete.id)).toEqual(outboxBeforeRemoteUpdate);
  });

  it("converges to the server state returned for a stale push", async () => {
    const local = { ...payment("stale-push"), amount: 1200, updatedAt: "2026-09-07T00:01:00.000Z" };
    const server = { ...local, amount: 2400, updatedAt: "2026-09-07T00:02:00.000Z" };
    await savePayment(local);
    await confirmSyncMigration("test-user");
    const outbox = await listOutbox();
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        accepted: outbox.map((entry) => entry.id),
        changes: [{ type: "PAYMENT_UPSERT", entityId: server.id, payload: server }],
      }), { headers: { "Content-Type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ changes: [], nextCursor: null, hasMore: false }), {
        headers: { "Content-Type": "application/json" },
      }));

    await expect(trySync("test-user")).resolves.toBe("synced");

    expect(await getPayment(server.id)).toEqual(server);
    expect(await listOutbox()).toEqual([]);
    fetchMock.mockRestore();
  });

  it("stops pushing when the authenticated account differs from the sync owner", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await expect(trySync("different-user")).resolves.toBe("pending");

    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockRestore();
  });
});
