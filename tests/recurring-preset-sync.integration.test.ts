import { eq } from "drizzle-orm";
import { IDBFactory } from "fake-indexeddb";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPaymentExportData } from "../src/lib/payment-export";
import { parsePaymentBackup } from "../src/lib/payment-import";
import { resolvePresetItems } from "../src/lib/payment-preset";
import { recurringOccurrenceSkipId, recurringPaymentId } from "../src/lib/recurring";
import { parseSyncPullResponse, parseSyncPushResponse } from "../src/lib/sync";
import type { Payment, PaymentPreset, RecurringPayment } from "../src/lib/types";

const testDatabaseUrl = process.env.SYNC_TEST_DATABASE_URL;
const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("@/auth", () => ({ auth: authMock, authEnabled: true }));

const windowMock = new EventTarget();
Object.defineProperty(globalThis, "window", { value: windowMock, configurable: true });
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });

async function loadClient(indexedDB: IDBFactory) {
  Object.defineProperty(windowMock, "indexedDB", { value: indexedDB, configurable: true });
  vi.resetModules();
  return import("../src/lib/db");
}

const integrationDescribe = testDatabaseUrl ? describe : describe.skip;

integrationDescribe("recurring preset replication", () => {
  const userId = "recurring-preset-sync-integration-user";
  const timestamp = "2026-09-06T00:00:00.000Z";
  const occurrenceDate = "2026-09-06";
  let post: typeof import("../app/api/sync/push/route").POST;
  let pull: typeof import("../app/api/sync/pull/route").GET;
  let database: NonNullable<(typeof import("../src/server/db/client"))["db"]>;
  let sqlClient: NonNullable<(typeof import("../src/server/db/client"))["sql"]>;
  let tables: typeof import("../src/server/db/schema");

  const preset: PaymentPreset = {
    id: "replication-preset", name: "通勤",
    items: ["out", "back"].map((id) => ({
      id, title: id, amount: 180, paymentMethodId: "default-method-0",
      categoryId: null, groupId: null, isSecret: false,
    })),
    isActive: true, deletedAt: null, createdAt: timestamp, updatedAt: timestamp, statusUpdatedAt: timestamp,
  };

  const rule: RecurringPayment = {
    id: "replication-rule", name: "通勤", presetId: preset.id,
    amount: 360, amountType: "fixed", recordingMode: "confirm", paymentMethodId: "default-method-0",
    groupId: null, categoryId: null, startDate: occurrenceDate, endDate: null,
    frequency: "weekly", isActive: true, deletedAt: null, createdAt: timestamp, updatedAt: timestamp,
  };

  const request = (operations: unknown[]) => new Request("http://localhost/api/sync/push", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operations }),
  });

  const pullRequest = (cursor: string | null) =>
    new Request(`http://localhost/api/sync/pull${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);

  beforeAll(async () => {
    if (!testDatabaseUrl) throw new Error("SYNC_TEST_DATABASE_URL is required");
    process.env.DATABASE_URL = testDatabaseUrl;
    post = (await import("../app/api/sync/push/route")).POST;
    pull = (await import("../app/api/sync/pull/route")).GET;
    const client = await import("../src/server/db/client");
    database = client.db!;
    sqlClient = client.sql!;
    tables = await import("../src/server/db/schema");
  });

  beforeEach(async () => {
    await database.delete(tables.users).where(eq(tables.users.id, userId));
    await database.insert(tables.users).values({ id: userId, email: `${userId}@example.test` });
    authMock.mockResolvedValue({ user: { id: userId } });
  });

  afterAll(async () => {
    if (!database || !sqlClient || !tables) return;
    await database.delete(tables.users).where(eq(tables.users.id, userId));
    await sqlClient.end({ timeout: 1 });
  });

  function mockSyncTransport(beforePull?: (request: Request) => Promise<Response | undefined>) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof Request ? input.url : input.toString(),
        "http://localhost",
      );
      const req = new Request(url, init);
      if (url.pathname === "/api/sync/push") return post(req);
      if (url.pathname === "/api/sync/pull") return (await beforePull?.(req)) ?? pull(req);
      throw new Error(`unexpected sync URL: ${url.pathname}`);
    });
  }

  async function createDevices() {
    const deviceA = await loadClient(new IDBFactory());
    await deviceA.seedDefaultData();
    await deviceA.confirmSyncMigration(userId);
    await deviceA.savePaymentPreset(preset);
    await deviceA.saveRecurringPayment(rule);
    expect(await deviceA.trySync(userId)).toBe("synced");

    const deviceB = await loadClient(new IDBFactory());
    await deviceB.seedDefaultData();
    await deviceB.confirmSyncMigration(userId);
    expect(await deviceB.trySync(userId)).toBe("synced");
    expect(await deviceB.getRecurringPayment(rule.id)).toMatchObject({
      presetId: preset.id, recordingMode: "confirm",
    });
    return { deviceA, deviceB };
  }

  it("replicates zero and the largest safe integer and preserves zero against stale edits", async () => {
    const fetchMock = mockSyncTransport();
    try {
      const deviceA = await loadClient(new IDBFactory());
      await deviceA.seedDefaultData();
      await deviceA.confirmSyncMigration(userId);
      const payment: Payment = {
        id: "zero-manual-payment", amount: 0, title: "ポイント全額充当",
        paymentMethodId: "default-method-0", groupId: null, categoryId: null, isSecret: false,
        paidAt: timestamp, createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
      };
      const fixedZeroRule: RecurringPayment = {
        ...rule, id: "zero-fixed-rule", presetId: null, amount: 0, frequency: "daily",
      };
      const variableZeroRule: RecurringPayment = {
        ...fixedZeroRule, id: "zero-suggested-rule", amountType: "variable",
      };
      await deviceA.savePayment(payment);
      await deviceA.saveRecurringPayment(fixedZeroRule);
      await deviceA.saveRecurringPayment(variableZeroRule);
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceA.listOutbox()).toEqual([]);

      const deviceB = await loadClient(new IDBFactory());
      await deviceB.seedDefaultData();
      await deviceB.confirmSyncMigration(userId);
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceB.getPayment(payment.id)).toMatchObject({ amount: 0 });
      expect(await deviceB.getRecurringPayment(fixedZeroRule.id)).toMatchObject({ amount: 0, amountType: "fixed" });
      expect(await deviceB.getRecurringPayment(variableZeroRule.id)).toMatchObject({ amount: 0, amountType: "variable" });

      // A zero-valued confirmed occurrence is recorded, not skipped.
      const confirmed: Payment = {
        ...payment, id: recurringPaymentId(fixedZeroRule.id, occurrenceDate),
        recurringPaymentId: fixedZeroRule.id, recurringOccurrenceDate: occurrenceDate,
      };
      await deviceB.savePayment(confirmed);
      await deviceB.setRecurringOccurrenceSkipped(fixedZeroRule.id, "2026-09-07", true);
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceA.getPayment(confirmed.id)).toMatchObject({ amount: 0, recurringOccurrenceDate: occurrenceDate });
      expect(await deviceA.getRecurringOccurrenceSkip(recurringOccurrenceSkipId(fixedZeroRule.id, occurrenceDate))).toBeUndefined();
      expect(await deviceA.getRecurringOccurrenceSkip(recurringOccurrenceSkipId(fixedZeroRule.id, "2026-09-07"))).toMatchObject({ isSkipped: true });
      expect(await deviceA.getPayment(recurringPaymentId(fixedZeroRule.id, "2026-09-07"))).toBeUndefined();

      // Safe integer limits must match across IndexedDB, REST, and PostgreSQL.
      const large = Number.MAX_SAFE_INTEGER;
      const firstEdit = "2026-09-06T00:01:00.000Z";
      await deviceB.savePayment({ ...payment, amount: large, updatedAt: firstEdit });
      await deviceB.saveRecurringPayment({ ...fixedZeroRule, amount: large, updatedAt: firstEdit });
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceA.getPayment(payment.id)).toMatchObject({ amount: large });
      expect(await deviceA.getRecurringPayment(fixedZeroRule.id)).toMatchObject({ amount: large });

      const finalEdit = "2026-09-06T00:03:00.000Z";
      await deviceA.savePayment({ ...payment, amount: 0, updatedAt: finalEdit });
      await deviceA.saveRecurringPayment({ ...fixedZeroRule, amount: 0, updatedAt: finalEdit });
      const staleEdit = "2026-09-06T00:02:00.000Z";
      await deviceB.savePayment({ ...payment, amount: 1200, updatedAt: staleEdit });
      await deviceB.saveRecurringPayment({ ...fixedZeroRule, amount: 1200, updatedAt: staleEdit });
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceB.getPayment(payment.id)).toMatchObject({ amount: 0, updatedAt: finalEdit });
      expect(await deviceB.getRecurringPayment(fixedZeroRule.id)).toMatchObject({ amount: 0, updatedAt: finalEdit });
      expect(await deviceB.listOutbox()).toEqual([]);

      // Direct DB clients also cannot persist negative or unsafe amounts.
      const [row] = await database.select().from(tables.payments)
        .where(eq(tables.payments.userId, userId));
      expect(row.amount).toBe(0);
      for (const invalid of [-1, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(sqlClient`UPDATE payments SET amount = ${invalid}::bigint WHERE user_id = ${userId} AND id = ${payment.id}`)
          .rejects.toMatchObject({ code: "23514" });
        await expect(sqlClient`UPDATE recurring_payments SET amount = ${invalid}::bigint WHERE user_id = ${userId} AND id = ${fixedZeroRule.id}`)
          .rejects.toMatchObject({ code: "23514" });
      }
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("syncs all-zero preset execution and restores its recorded marker from JSON without treating it as a skip", async () => {
    const fetchMock = mockSyncTransport();
    try {
      const { deviceA, deviceB } = await createDevices();
      const zeroPreset = await deviceA.savePaymentPreset({
        ...preset, items: preset.items.map((item, index) => ({ ...item, amount: index === 0 ? 0 : item.amount })),
      });
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceB.trySync(userId)).toBe("synced");
      const syncedPreset = (await deviceB.getPaymentPreset(preset.id))!;
      expect(syncedPreset.items.map((item) => item.amount)).toEqual([0, preset.items[1].amount]);
      expect(syncedPreset.items).toEqual(zeroPreset.items);
      const syncedRule = (await deviceB.getRecurringPayment(rule.id))!;
      const items = resolvePresetItems(syncedPreset, {
        paymentMethods: await deviceB.listPaymentMethods(), groups: [], categories: [],
      }, { [syncedPreset.items[1].id]: { amount: 0 } });
      expect(items.map((item) => [item.amount, item.included, item.error])).toEqual([
        [0, true, null], [0, true, null],
      ]);
      const execution = { rule: syncedRule, preset: syncedPreset, items, occurrenceDate, paidAt: timestamp, timestamp };
      const payments = await deviceB.executeRecurringPresetOccurrence(execution);
      expect(payments.map((payment) => payment.amount)).toEqual([0, 0]);
      const skipDate = "2026-09-13";
      await deviceB.setRecurringOccurrenceSkipped(rule.id, skipDate, true);
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect((await deviceA.listPayments()).map((payment) => payment.amount)).toEqual([0, 0]);
      const recordedId = recurringOccurrenceSkipId(rule.id, occurrenceDate);
      const skippedId = recurringOccurrenceSkipId(rule.id, skipDate);
      expect(await deviceA.getRecurringOccurrenceSkip(recordedId)).toMatchObject({
        recordedPaymentIds: payments.map((payment) => payment.id),
      });
      const skippedMarker = await deviceA.getRecurringOccurrenceSkip(skippedId);
      expect(skippedMarker?.isSkipped).toBe(true);
      expect(skippedMarker?.recordedPaymentIds ?? null).toBeNull();
      expect(await database.select().from(tables.payments).where(eq(tables.payments.userId, userId)))
        .toHaveLength(2);

      const manualZero: Payment = {
        id: "manual-zero-backup", amount: 0, title: "無料取得", paymentMethodId: "default-method-0",
        groupId: null, categoryId: null, isSecret: false,
        paidAt: timestamp, createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
      };
      await deviceA.savePayment(manualZero);
      const backup = buildPaymentExportData(
        await deviceA.listPayments(true), await deviceA.listAllGroups(), await deviceA.listPaymentMethods(true),
        (await deviceA.getSettings()) ?? null, timestamp, await deviceA.listCategories(true),
        await deviceA.listRecurringPayments(true), await deviceA.listPaymentPresets(true),
        await deviceA.listRecurringOccurrenceSkips(true),
      );
      const parsed = parsePaymentBackup(JSON.parse(JSON.stringify(backup)));
      if (!parsed.ok) throw new Error(parsed.error);
      const restored = await loadClient(new IDBFactory());
      await restored.seedDefaultData();
      await restored.importPaymentBackup(parsed.data);
      expect((await restored.listPayments()).map((payment) => payment.amount)).toEqual([0, 0, 0]);
      expect(await restored.getPayment(manualZero.id)).toMatchObject({ amount: 0 });
      expect(await restored.getRecurringOccurrenceSkip(recordedId)).toMatchObject({
        recordedPaymentIds: payments.map((payment) => payment.id),
      });
      expect((await restored.getRecurringOccurrenceSkip(skippedId))?.recordedPaymentIds ?? null).toBeNull();
      const restoredPreset = (await restored.getPaymentPreset(preset.id))!;
      expect(restoredPreset.items.map((item) => item.amount)).toEqual([0, preset.items[1].amount]);
      await expect(restored.executeRecurringPresetOccurrence({
        ...execution, rule: (await restored.getRecurringPayment(rule.id))!, preset: restoredPreset,
      })).rejects.toThrow(/記録済み|スキップ済み/);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("preserves legacy preset omission but replicates explicit unlink and automatic mode on another device", async () => {
    const fetchMock = mockSyncTransport();
    try {
      const { deviceA, deviceB } = await createDevices();

      const initial = (await deviceB.getRecurringPayment(rule.id))!;
      const { presetId: _omitted, ...legacy } = initial;
      const legacyRemote = parseSyncPullResponse({
        changes: [{ type: "RECURRING_UPSERT", entityId: rule.id, payload: {
          ...legacy, recordingMode: "automatic", name: "旧形式の名前変更", updatedAt: "2026-09-06T00:01:00.000Z",
        } }],
        nextCursor: (await deviceB.getSyncState()).cursor, hasMore: false,
      });
      await deviceB.applyRemoteChanges(legacyRemote.changes, legacyRemote.nextCursor, await deviceB.getSyncState());
      expect(await deviceB.getRecurringPayment(rule.id)).toMatchObject({
        name: "旧形式の名前変更", presetId: preset.id, recordingMode: "confirm",
      });

      const unlink = { ...rule, presetId: null, updatedAt: "2026-09-06T00:02:00.000Z" };
      await deviceA.saveRecurringPayment(unlink);
      expect(await deviceA.trySync(userId)).toBe("synced");
      const response = await pull(pullRequest((await deviceB.getSyncState()).cursor));
      expect(response.status).toBe(200);
      expect(parseSyncPullResponse(await response.json()).changes).toContainEqual(expect.objectContaining({
        entityId: rule.id, payload: expect.objectContaining({ presetId: null, recordingMode: "confirm" }),
      }));
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceB.getRecurringPayment(rule.id)).toMatchObject({ presetId: null, recordingMode: "confirm" });

      // A stale Push must serialize the same explicit null instead of omitting the field.
      const staleResponse = await post(request([{
        id: "stale-rule-op", type: "RECURRING_UPSERT", entityId: rule.id, createdAt: timestamp,
        payload: { ...rule, updatedAt: timestamp },
      }]));
      expect(staleResponse.status).toBe(200);
      expect(parseSyncPushResponse(await staleResponse.json()).changes).toContainEqual(expect.objectContaining({
        entityId: rule.id, payload: expect.objectContaining({ presetId: null, recordingMode: "confirm" }),
      }));

      await deviceA.saveRecurringPayment({ ...rule, updatedAt: "2026-09-06T00:03:00.000Z" });
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceB.getRecurringPayment(rule.id)).toMatchObject({ presetId: preset.id, recordingMode: "confirm" });

      await deviceA.saveRecurringPayment({ ...unlink, recordingMode: "automatic", updatedAt: "2026-09-06T00:04:00.000Z" });
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceB.getRecurringPayment(rule.id)).toMatchObject({ presetId: null, recordingMode: "automatic" });
      expect(await deviceB.listOutbox()).toEqual([]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it.each([
    ["stale", "2026-09-06T00:01:00.000Z", "新版の名前"],
    ["newer", "2026-09-06T00:03:00.000Z", "旧版の編集"],
  ])("acknowledges %s automatic legacy Outbox after the other device links a preset", async (_case, legacyUpdatedAt, expectedName) => {
    const fetchMock = mockSyncTransport();
    try {
      const factoryA = new IDBFactory();
      const oldA = await loadClient(factoryA);
      await oldA.seedDefaultData();
      await oldA.confirmSyncMigration(userId);
      const { presetId: _omitted, ...legacyRule } = rule;
      const automatic: RecurringPayment = { ...legacyRule, recordingMode: "automatic" };
      await oldA.saveRecurringPayment(automatic);
      expect(await oldA.trySync(userId)).toBe("synced");

      // Old application writes without the new presetId key, then upgrades
      // with the unsent v5 IndexedDB Outbox still in place.
      await oldA.saveRecurringPayment({ ...automatic, name: "旧版の編集", updatedAt: legacyUpdatedAt });
      await oldA.saveCategory({
        id: "legacy-pending-category", name: "後続の変更", isActive: true,
        createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
      });
      const pending = await oldA.listOutbox();
      const oldEdit = pending.find((entry) => entry.type === "RECURRING_UPSERT")!;
      expect(oldEdit.payload).not.toHaveProperty("presetId");
      expect(oldEdit.payload).toMatchObject({ recordingMode: "automatic" });

      const deviceB = await loadClient(new IDBFactory());
      await deviceB.seedDefaultData();
      await deviceB.confirmSyncMigration(userId);
      expect(await deviceB.trySync(userId)).toBe("synced");
      await deviceB.savePaymentPreset(preset);
      await deviceB.saveRecurringPayment({ ...rule, name: "新版の名前", updatedAt: "2026-09-06T00:02:00.000Z" });
      expect(await deviceB.trySync(userId)).toBe("synced");

      const upgradedA = await loadClient(factoryA);
      expect(await upgradedA.listOutbox()).toEqual(pending);
      expect(await upgradedA.trySync(userId)).toBe("synced");
      expect(await upgradedA.listOutbox()).toEqual([]);
      expect(await upgradedA.getRecurringPayment(rule.id)).toMatchObject({
        name: expectedName, presetId: preset.id, recordingMode: "confirm",
      });
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceB.getRecurringPayment(rule.id)).toMatchObject({
        name: expectedName, presetId: preset.id, recordingMode: "confirm",
      });
      expect(await deviceB.getCategory("legacy-pending-category")).toMatchObject({ name: "後続の変更" });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("merges old v5 JSON on linked and fresh devices without clearing a preset or stalling sync", async () => {
    const fetchMock = mockSyncTransport();
    try {
      const { deviceA, deviceB } = await createDevices();
      const { presetId: _omitted, ...legacyRule } = rule;
      const automatic: RecurringPayment = {
        ...legacyRule, name: "旧JSONの復元", recordingMode: "automatic", updatedAt: "2026-09-06T00:02:00.000Z",
      };
      const snapshot = buildPaymentExportData([], [], await deviceA.listPaymentMethods(true), null, timestamp, []);
      // Construct the actual legacy shape, not the new export's explicit null.
      const oldBackup = { ...snapshot, schemaVersion: 5, recurringPayments: [automatic] };
      const parsed = parsePaymentBackup(JSON.parse(JSON.stringify(oldBackup)));
      if (!parsed.ok) throw new Error(parsed.error);
      expect(parsed.data.recurringPayments[0]).not.toHaveProperty("presetId");

      await deviceA.importPaymentBackup(parsed.data);
      expect(await deviceA.getRecurringPayment(rule.id)).toMatchObject({
        name: automatic.name, presetId: preset.id, recordingMode: "confirm",
      });
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceA.listOutbox()).toEqual([]);
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceB.getRecurringPayment(rule.id)).toMatchObject({
        name: automatic.name, presetId: preset.id, recordingMode: "confirm",
      });

      // On a fresh device only the server knows the newer preset link.
      const fresh = await loadClient(new IDBFactory());
      await fresh.seedDefaultData();
      const newer = parsePaymentBackup({
        ...oldBackup, recurringPayments: [{ ...automatic, name: "新端末の復元", updatedAt: "2026-09-06T00:03:00.000Z" }],
      });
      if (!newer.ok) throw new Error(newer.error);
      await fresh.importPaymentBackup(newer.data);
      expect(await fresh.getRecurringPayment(rule.id)).toMatchObject({ recordingMode: "automatic" });
      await fresh.confirmSyncMigration(userId);
      expect(await fresh.trySync(userId)).toBe("synced");
      expect(await fresh.listOutbox()).toEqual([]);
      expect(await fresh.getRecurringPayment(rule.id)).toMatchObject({
        name: "新端末の復元", presetId: preset.id, recordingMode: "confirm",
      });
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceB.getRecurringPayment(rule.id)).toMatchObject({
        name: "新端末の復元", presetId: preset.id, recordingMode: "confirm",
      });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("does not publish a partial claim, advance the cursor, or acknowledge the Outbox when the next Pull page fails", async () => {
    const fetchMock = mockSyncTransport();
    try {
      const { deviceA, deviceB } = await createDevices();
      const initialSyncState = await deviceB.getSyncState();

      // Place the claim at change 100 and its two payment rows on the next page.
      const fillers = Array.from({ length: 99 }, (_, index) => {
        const id = `page-filler-${index}`;
        return {
          id: `operation-${id}`, type: "GROUP_UPSERT", entityId: id, createdAt: timestamp,
          payload: { id, name: id, status: "active", createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
        };
      });
      expect((await post(request(fillers))).status).toBe(200);
      const payments = await deviceA.executeRecurringPresetOccurrence({
        rule: (await deviceA.getRecurringPayment(rule.id))!,
        preset: (await deviceA.getPaymentPreset(preset.id))!,
        items: resolvePresetItems(preset, { paymentMethods: await deviceA.listPaymentMethods(), groups: [], categories: [] }),
        occurrenceDate, paidAt: timestamp, timestamp,
      });
      expect(payments).toHaveLength(2);
      expect(await deviceA.trySync(userId)).toBe("synced");
      const markerId = recurringOccurrenceSkipId(rule.id, occurrenceDate);
      const firstPageResponse = await pull(pullRequest(initialSyncState.cursor));
      expect(firstPageResponse.status).toBe(200);
      const firstPage = parseSyncPullResponse(await firstPageResponse.json());
      expect(firstPage.hasMore).toBe(true);
      expect(firstPage.changes).toHaveLength(100);
      expect(firstPage.changes.at(-1)).toMatchObject({
        entityId: markerId, payload: { recordedPaymentIds: payments.map((payment) => payment.id) },
      });
      expect(firstPage.changes.some((change) => change.type === "PAYMENT_UPSERT")).toBe(false);
      const secondPage = parseSyncPullResponse(await (await pull(pullRequest(firstPage.nextCursor))).json());
      expect(secondPage.changes.map((change) => change.entityId).sort()).toEqual(payments.map((payment) => payment.id).sort());

      // This operation is accepted by Push but must remain in the Outbox until
      // the corresponding atomic local transaction (with all Pull pages) commits.
      await deviceB.saveCategory({
        id: "pending-category", name: "未同期", isActive: true,
        createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
      });
      const pending = await deviceB.listOutbox();
      const assertNotPublished = async () => {
        expect(await deviceB.getRecurringOccurrenceSkip(markerId)).toBeUndefined();
        expect(await deviceB.listPayments(true)).toEqual([]);
        expect(await deviceB.listOutbox()).toEqual(pending);
        expect(await deviceB.getSyncState()).toEqual(initialSyncState);
        const backup = buildPaymentExportData(
          await deviceB.listPayments(true), await deviceB.listAllGroups(), await deviceB.listPaymentMethods(true),
          (await deviceB.getSettings()) ?? null, timestamp, await deviceB.listCategories(true),
          await deviceB.listRecurringPayments(true), await deviceB.listPaymentPresets(true),
          await deviceB.listRecurringOccurrenceSkips(true),
        );
        expect(backup.payments).toEqual([]);
        expect(backup.recurringOccurrenceSkips).toEqual([]);
      };

      let interrupted = false;
      let fault: "network" | "missing-line" | null = "network";
      fetchMock.mockImplementation(async (input, init) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof Request ? input.url : input.toString(),
          "http://localhost",
        );
        const req = new Request(url, init);
        if (url.pathname === "/api/sync/push") return post(req);
        if (url.pathname === "/api/sync/pull") {
          if (fault && url.searchParams.get("cursor") === firstPage.nextCursor) {
            interrupted = true;
            await assertNotPublished();
            if (fault === "network") return new Response(null, { status: 503 });
            const result = parseSyncPullResponse(await (await pull(req)).json());
            expect(result.hasMore).toBe(false);
            return new Response(JSON.stringify({
              ...result,
              changes: result.changes.filter((change) => change.entityId !== payments[0].id),
            }), { headers: { "Content-Type": "application/json" } });
          }
          return pull(req);
        }
        throw new Error(`unexpected sync URL: ${url.pathname}`);
      });

      expect(await deviceB.trySync(userId)).toBe("pending");
      expect(interrupted).toBe(true);
      await assertNotPublished();

      interrupted = false;
      fault = "missing-line";
      expect(await deviceB.trySync(userId)).toBe("pending");
      expect(interrupted).toBe(true);
      await assertNotPublished();

      fault = null;
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceB.listOutbox()).toEqual([]);
      expect((await deviceB.getSyncState()).cursor).not.toEqual(initialSyncState.cursor);
      expect(await deviceB.getRecurringOccurrenceSkip(markerId)).toMatchObject({
        recordedPaymentIds: payments.map((payment) => payment.id), isSkipped: true,
      });
      expect((await deviceB.listPayments(true)).map((payment) => payment.id).sort()).toEqual(payments.map((payment) => payment.id).sort());
    } finally {
      fetchMock.mockRestore();
    }
  });
});
