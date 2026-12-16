import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentMethod, SyncChange } from "../src/lib/types";
import { defaultPaymentMethods } from "../src/lib/default-payment-methods";

type Client = typeof import("../src/lib/db");
const earlier = "2026-01-01T00:00:00.000Z";
const later = "2026-01-03T00:00:00.000Z";
const id = "default-method-0";

function remoteMethod(overrides: Partial<PaymentMethod> = {}): PaymentMethod {
  return {
    id, name: "サーバー現金", sortOrder: 4, isActive: false,
    createdAt: earlier, updatedAt: earlier, deletedAt: null, ...overrides,
  };
}

function change(payload: PaymentMethod): SyncChange {
  return { type: "PAYMENT_METHOD_UPSERT", entityId: payload.id, payload };
}

describe("default payment method provenance", () => {
  let client: Client;
  let indexedDB: IDBFactory;
  let windowMock: EventTarget;

  beforeEach(async () => {
    indexedDB = new IDBFactory();
    windowMock = new EventTarget();
    Object.defineProperty(windowMock, "indexedDB", { value: indexedDB });
    vi.stubGlobal("window", windowMock);
    vi.setSystemTime(new Date(later));
    vi.resetModules();
    client = await import("../src/lib/db");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function rawWrite(storeName: "paymentMethods" | "outbox", write: (store: IDBObjectStore) => void) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("payment-manager-local");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
        write(tx.objectStore(storeName));
      });
    } finally {
      db.close();
    }
  }

  async function pull(payloads: PaymentMethod[], cursor = "cursor") {
    return client.applyRemoteChanges(payloads.map(change), cursor, await client.getSyncState());
  }

  it("replaces only still-untouched local seeds, despite their newer timestamps", async () => {
    await client.seedDefaultData();
    const pristine = await client.getPaymentMethod(id);
    expect(pristine?.updatedAt).toBe(later);
    expect(pristine).not.toHaveProperty("localDefaultSeededAt");
    expect(await client.listPaymentMethods(true)).toHaveLength(defaultPaymentMethods.length);
    expect(await client.listOutbox()).toEqual([]);

    const archived = remoteMethod();
    const deleted = remoteMethod({ id: "default-method-1", name: "削除済み", deletedAt: earlier });
    const custom = remoteMethod({ id: "custom", name: "追加カード", isActive: true, sortOrder: 0 });
    await expect(pull([archived, deleted, custom])).resolves.toBe(3);
    expect(await client.getPaymentMethod(id)).toEqual(archived);
    expect(await client.getPaymentMethod(deleted.id)).toEqual(deleted);
    expect(await client.getPaymentMethod(custom.id)).toEqual(custom);
    expect((await client.listPaymentMethods()).map((method) => method.id)).not.toContain(id);
    expect((await client.listPaymentMethods()).map((method) => method.id)).not.toContain(deleted.id);
    expect(await client.getPaymentMethod("default-method-2")).toMatchObject({ name: "PayPay", updatedAt: later });
    expect(await client.listOutbox()).toEqual([]);

    // Once authoritative, ordinary LWW applies even if the row looks like a default.
    const canonical = remoteMethod({ id: "default-method-2", name: "PayPay", sortOrder: 2, isActive: true });
    await pull([canonical], "canonical");
    const stale = { ...canonical, name: "古い値", updatedAt: "2025-12-31T00:00:00.000Z" };
    await expect(pull([stale], "stale")).resolves.toBe(0);
    await client.seedDefaultData();
    expect(await client.getPaymentMethod(canonical.id)).toEqual(canonical);
    expect(await client.getSyncState()).toMatchObject({ cursor: "stale" });
    expect(await client.listOutbox()).toEqual([]);
  });

  it.each([
    ["rename", async (db: Client) => { await db.renamePaymentMethod(id, "端末編集"); }],
    ["archive", async (db: Client) => { await db.setPaymentMethodActive(id, false); }],
    ["reorder", async (db: Client) => { await db.movePaymentMethod(id, 1); }],
    ["batch", async (db: Client) => {
      const methods = await db.listPaymentMethods(true);
      await db.commitPaymentMethodChanges(methods, methods.map(({ id: methodId, name, isActive }) =>
        ({ id: methodId, name: methodId === id ? "一括更新" : name, isActive })));
    }],
    // Even a deliberately saved canonical record with identical timestamps is
    // authoritative, so provenance must be cleared rather than inferred by fields.
    ["explicit save", async (db: Client) => { await db.savePaymentMethod((await db.getPaymentMethod(id))!); }],
    ["import", async (db: Client) => {
      await db.importPaymentBackup({
        schemaVersion: 4, exportedAt: later, payments: [], groups: [], categories: [],
        recurringPayments: [], recurringOccurrenceSkips: [], paymentPresets: [],
        paymentMethods: [remoteMethod({ name: "バックアップから復元", updatedAt: "2026-01-04T00:00:00.000Z" })],
        settings: null,
      });
    }],
  ] as const)("preserves real local %s before and after acknowledgement", async (_name, edit) => {
    await client.seedDefaultData();
    await edit(client);
    const edited = await client.getPaymentMethod(id);
    const pending = await client.listOutbox();
    expect(pending.some((entry) => entry.entityId === id && entry.type === "PAYMENT_METHOD_UPSERT")).toBe(true);
    expect(pending.every((entry) => !Object.hasOwn(entry.payload as object, "localDefaultSeededAt"))).toBe(true);
    await expect(pull([remoteMethod()])).resolves.toBe(0);
    expect(await client.getPaymentMethod(id)).toEqual(edited);
    expect(await client.listOutbox()).toEqual(pending);

    await rawWrite("outbox", (store) => store.clear()); // server already acknowledged
    await expect(pull([remoteMethod()], "after-ack")).resolves.toBe(0);
    expect(await client.getPaymentMethod(id)).toEqual(edited);
  });

  it("does not guess provenance for old unmarked canonical records", async () => {
    await client.seedDefaultData();
    const old = (await client.getPaymentMethod(id))!;
    // A pre-fix client or a backup can store exactly this record without a marker.
    await rawWrite("paymentMethods", (store) => store.put(old));
    await client.seedDefaultData();
    await expect(pull([remoteMethod()])).resolves.toBe(0);
    expect(await client.getPaymentMethod(id)).toEqual(old);
  });

  it("serializes concurrent seeding, local writes, and remote apply without resetting settings or cursor", async () => {
    const initialSyncState = {
      id: "default" as const, cursor: null, lastSyncedAt: null,
      migrationConfirmed: true, syncOwnerUserId: "user",
    };
    const remote = remoteMethod();
    await Promise.all([
      client.seedDefaultData(),
      client.seedDefaultData(),
      client.applyRemoteChanges([change(remote)], "applied", initialSyncState),
      client.seedDefaultData(),
    ]);
    expect(await client.getPaymentMethod(id)).toEqual(remote);
    expect(await client.listPaymentMethods(true)).toHaveLength(defaultPaymentMethods.length);
    expect(await client.getSyncState()).toMatchObject({ cursor: "applied" });
    const settings = (await client.getSettings())!;
    await client.saveSettings({ ...settings, updatedAt: "2026-01-04T00:00:00.000Z" });
    await Promise.all([client.seedDefaultData(), client.seedDefaultData()]);
    expect(await client.getSettings()).toMatchObject({ updatedAt: "2026-01-04T00:00:00.000Z" });
    expect(await client.getSyncState()).toMatchObject({ cursor: "applied" });
  });
});
