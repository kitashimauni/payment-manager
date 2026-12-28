import { and, eq } from "drizzle-orm";
import { IDBFactory } from "fake-indexeddb";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Category, Group, Payment, PaymentMethod, PaymentPreset, RecurringPayment, UserSettings } from "../src/lib/types";
import { resolvePresetItems } from "../src/lib/payment-preset";
import { parseSyncPullResponse } from "../src/lib/sync";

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

integrationDescribe("authenticated sync push", () => {
  const userId = "sync-push-integration-user";
  const foreignUserId = "sync-push-integration-foreign-user";
  const timestamp = "2026-09-06T00:00:00.000Z";
  let post: typeof import("../app/api/sync/push/route").POST;
  let pull: typeof import("../app/api/sync/pull/route").GET;
  let database: NonNullable<(typeof import("../src/server/db/client"))["db"]>;
  let sqlClient: NonNullable<(typeof import("../src/server/db/client"))["sql"]>;
  let tables: typeof import("../src/server/db/schema");

  const request = (operations: unknown[]) =>
    new Request("http://localhost/api/sync/push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operations }),
    });

  const pullRequest = (cursor?: string) =>
    new Request(`http://localhost/api/sync/pull${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);

  const paymentPayload = (id: string, paymentMethodId: string, groupId: string | null = null) => ({
    id,
    amount: 1200,
    paymentMethodId,
    title: "統合テスト",
    groupId,
    paidAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    deletedAt: null,
    userId: "client-must-not-control-owner",
  });

  beforeAll(async () => {
    if (!testDatabaseUrl) throw new Error("SYNC_TEST_DATABASE_URL is required");
    process.env.DATABASE_URL = testDatabaseUrl;
    const route = await import("../app/api/sync/push/route");
    const pullRoute = await import("../app/api/sync/pull/route");
    const client = await import("../src/server/db/client");
    tables = await import("../src/server/db/schema");
    post = route.POST;
    pull = pullRoute.GET;
    database = client.db!;
    sqlClient = client.sql!;
  });

  beforeEach(async () => {
    await database.delete(tables.users).where(eq(tables.users.id, userId));
    await database.delete(tables.users).where(eq(tables.users.id, foreignUserId));
    await database.insert(tables.users).values({ id: userId, email: `${userId}@example.test` });
    authMock.mockResolvedValue({ user: { id: userId } });
  });

  afterAll(async () => {
    if (!database || !tables || !sqlClient) return;

    await database.delete(tables.users).where(eq(tables.users.id, userId));
    await database.delete(tables.users).where(eq(tables.users.id, foreignUserId));
    await sqlClient.end({ timeout: 1 });
  });

  it("records one preset occurrence atomically and rejects a competing offline run", async () => {
    const ruleId = "weekly-commute";
    const occurrenceDate = "2026-09-06";
    const prefix = `preset:scheduled-${ruleId}-${occurrenceDate}:`;
    const firstIds = [`${prefix}out`, `${prefix}back`];
    const markerId = `recurring-skip:${ruleId}:${occurrenceDate}`;
    const makeOp = (type: string, id: string, payload: unknown) => ({
      id: `op-${type}-${id}`, type, entityId: id, createdAt: timestamp, payload,
    });
    const preset: PaymentPreset = {
      id: "commute-preset", name: "出勤", items: ["out", "back"].map((id) => ({
        id, title: id, amount: 180, paymentMethodId: "default-method-0",
        categoryId: null, groupId: null, isSecret: false,
      })),
      isActive: true, statusUpdatedAt: timestamp, createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    };
    const rule: RecurringPayment = {
      id: ruleId, name: "通勤", presetId: preset.id,
      amount: null, amountType: "variable", recordingMode: "confirm", paymentMethodId: "default-method-0",
      groupId: null, categoryId: null, startDate: occurrenceDate, endDate: null,
      frequency: "weekly", isActive: true,
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    };
    const marker = {
      id: markerId, recurringPaymentId: ruleId, occurrenceDate, isSkipped: true,
      recordedPaymentIds: firstIds, createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    };
    const payments = firstIds.map((id, index) => ({
      id, title: preset.items[index].title, amount: preset.items[index].amount,
      paymentMethodId: "default-method-0", isSecret: false, groupId: null, categoryId: null,
      recurringPaymentId: ruleId, recurringOccurrenceDate: occurrenceDate,
      presetItemOrder: index, paidAt: timestamp, createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    }));
    const first = [
      makeOp("PRESET_UPSERT", preset.id, preset),
      makeOp("RECURRING_UPSERT", rule.id, rule),
      makeOp("RECURRING_SKIP_UPSERT", markerId, marker),
      ...payments.map((payment) => makeOp("PAYMENT_UPSERT", payment.id, payment)),
    ];
    // A marker with only one of its two claimed payment rows is not a
    // complete execution and must roll back the entire request.
    expect((await post(request(first.slice(0, -1)))).status).toBe(422);
    expect(await database.select().from(tables.recurringOccurrenceSkips)
      .where(and(eq(tables.recurringOccurrenceSkips.userId, userId), eq(tables.recurringOccurrenceSkips.id, markerId)))).toEqual([]);
    expect(await database.select().from(tables.payments)
      .where(and(eq(tables.payments.userId, userId), eq(tables.payments.recurringPaymentId, ruleId)))).toEqual([]);
    // Even if every ID was present, ordering must agree with the marker.
    const misordered = [...first.slice(0, 3), ...payments.map((payment) =>
      makeOp("PAYMENT_UPSERT", payment.id, { ...payment, presetItemOrder: 0 }))];
    expect((await post(request(misordered))).status).toBe(422);
    expect((await post(request(first))).status).toBe(200);
    const accepted = await database.select().from(tables.payments).where(and(
      eq(tables.payments.userId, userId), eq(tables.payments.recurringPaymentId, ruleId)));
    expect(accepted).toHaveLength(2);
    expect(accepted.map((payment) => payment.presetItemOrder).sort()).toEqual([0, 1]);
    const [claim] = await database.select().from(tables.recurringOccurrenceSkips)
      .where(and(eq(tables.recurringOccurrenceSkips.userId, userId), eq(tables.recurringOccurrenceSkips.id, markerId)));
    expect(claim.recordedPaymentIds).toEqual(firstIds);

    const rivalTime = "2026-09-07T00:00:00.000Z";
    const extraId = `${prefix}extra`;
    const rivalMarker = { ...marker, recordedPaymentIds: [firstIds[0], extraId], updatedAt: rivalTime };
    const rivalLine = {
      ...payments[0], amount: 9999, createdAt: rivalTime, updatedAt: rivalTime,
    };
    const extraLine = {
      ...payments[1], id: extraId, createdAt: rivalTime, updatedAt: rivalTime,
    };
    const competing = [
      makeOp("RECURRING_SKIP_UPSERT", markerId, rivalMarker),
      makeOp("PAYMENT_UPSERT", rivalLine.id, rivalLine),
      makeOp("PAYMENT_UPSERT", extraId, extraLine),
    ];
    const response = await post(request(competing));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.accepted).toHaveLength(3);
    expect(body.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "RECURRING_SKIP_UPSERT", payload: expect.objectContaining({
        recordedPaymentIds: firstIds,
      }) }),
      ...firstIds.map((entityId) => expect.objectContaining({ type: "PAYMENT_UPSERT", entityId })),
    ]));
    expect(body.rejectedPaymentIds).toEqual([extraId]);
    const rows = await database.select().from(tables.payments)
      .where(and(eq(tables.payments.userId, userId), eq(tables.payments.recurringPaymentId, ruleId)));
    expect(rows.filter((row) => !row.deletedAt).map((row) => row.id).sort()).toEqual([...firstIds].sort());
    expect(rows.find((row) => row.id === firstIds[0])?.amount).toBe(180);
    expect(rows.find((row) => row.id === extraId)).toBeUndefined();

    // Two initial confirmations may even share a millisecond. Replaying
    // the same marker and line IDs must not overwrite the winner's amount.
    const sameVersion = { ...payments[0], amount: 4567 };
    expect((await post(request([
      makeOp("RECURRING_SKIP_UPSERT", markerId, marker),
      makeOp("PAYMENT_UPSERT", sameVersion.id, sameVersion),
    ]))).status).toBe(200);
    const [unchanged] = await database.select().from(tables.payments).where(and(
      eq(tables.payments.userId, userId), eq(tables.payments.id, sameVersion.id)));
    expect(unchanged.amount).toBe(payments[0].amount);

    // In contrast to a rejected provisional line, deleting a recorded
    // line leaves a genuine permanent tombstone, without permitting a rerun.
    const deletion = { ...payments[0], updatedAt: rivalTime, deletedAt: rivalTime };
    expect((await post(request([makeOp("PAYMENT_DELETE", deletion.id, deletion)]))).status).toBe(200);
    expect((await post(request(first))).status).toBe(200);
    const [deleted] = await database.select().from(tables.payments).where(and(
      eq(tables.payments.userId, userId), eq(tables.payments.id, deletion.id)));
    expect(deleted.deletedAt?.toISOString()).toBe(rivalTime);
  });

  it("assigns the session user, upserts related entities, and accepts all operations", async () => {
    const operations = [
      {
        id: "operation-group",
        type: "GROUP_UPSERT",
        entityId: "group-1",
        createdAt: timestamp,
        payload: { id: "group-1", name: "仕事", status: "active", createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
      },
      {
        id: "operation-method",
        type: "PAYMENT_METHOD_UPSERT",
        entityId: "method-1",
        createdAt: timestamp,
        payload: { id: "method-1", name: "カード", sortOrder: 0, isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
      },
      {
        id: "operation-payment",
        type: "PAYMENT_UPSERT",
        entityId: "payment-1",
        createdAt: timestamp,
        payload: paymentPayload("payment-1", "method-1", "group-1"),
      },
      {
        id: "operation-settings",
        type: "SETTINGS_UPSERT",
        entityId: "local",
        createdAt: timestamp,
        payload: { id: "local", currentGroupId: "group-1", createdAt: timestamp, updatedAt: timestamp },
      },
    ];

    const response = await post(request(operations));
    const body = (await response.json()) as { accepted: string[]; changes: unknown[] };

    expect(response.status).toBe(200);
    expect(body.accepted).toEqual(operations.map((operation) => operation.id));
    expect(body.changes).toEqual([]);

    const [payment] = await database
      .select()
      .from(tables.payments)
      .where(and(eq(tables.payments.userId, userId), eq(tables.payments.id, "payment-1")));
    const [settings] = await database
      .select()
      .from(tables.userSettings)
      .where(eq(tables.userSettings.userId, userId));

    expect(payment).toMatchObject({ userId, id: "payment-1", paymentMethodId: "method-1", groupId: "group-1", isSecret: false });
    expect(settings).toMatchObject({ userId, currentGroupId: "group-1" });
  });

  it("clears another device's current group on a group-only archive and corrects late selections", async () => {
    const group = {
      id: "create", type: "GROUP_UPSERT", entityId: "trip", createdAt: timestamp,
      payload: { id: "trip", name: "旅行", status: "active", createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
    };
    const select = {
      id: "select", type: "SETTINGS_UPSERT", entityId: "local", createdAt: timestamp,
      payload: { id: "local", currentGroupId: "trip", createdAt: timestamp, updatedAt: timestamp },
    };
    expect((await post(request([group, select]))).status).toBe(200);
    const { nextCursor } = await (await pull(pullRequest())).json();
    const archivedAt = "2026-09-06T00:01:00.000Z";
    const archive = {
      ...group, id: "archive", payload: { ...group.payload, status: "archived", updatedAt: archivedAt },
    };
    expect((await post(request([archive]))).status).toBe(200);
    expect(await (await pull(pullRequest(nextCursor))).json()).toMatchObject({
      changes: [
        { type: "GROUP_UPSERT", payload: { status: "archived", deletedAt: null } },
        { type: "SETTINGS_UPSERT", payload: { currentGroupId: null, updatedAt: archivedAt } },
      ],
    });

    const late = {
      ...select, id: "late", payload: { ...select.payload, updatedAt: "2026-09-06T00:02:00.000Z" },
    };
    expect(await (await post(request([late]))).json()).toMatchObject({
      accepted: ["late"],
      changes: [{ type: "SETTINGS_UPSERT", payload: { currentGroupId: null, updatedAt: late.payload.updatedAt } }],
    });
    const [settings] = await database.select().from(tables.userSettings).where(eq(tables.userSettings.userId, userId));
    expect(settings.currentGroupId).toBeNull();
  });

  it("does not let a stale rename revert an archive and allows an explicit restore", async () => {
    const createdAt = timestamp;
    const archiveAt = "2026-09-06T00:01:00.000Z";
    const renameAt = "2026-09-06T00:02:00.000Z";
    const restoreAt = "2026-09-06T00:03:00.000Z";
    const group: Group = {
      id: "status-version-group", name: "旅行", status: "active",
      createdAt, updatedAt: createdAt, statusUpdatedAt: createdAt, deletedAt: null,
    };
    const push = (id: string, payload: Group) => ({
      id, type: "GROUP_UPSERT", entityId: group.id, createdAt, payload,
    });

    expect((await post(request([push("status-create", group)]))).status).toBe(200);
    expect((await post(request([push("status-archive", {
      ...group, status: "archived", updatedAt: archiveAt, statusUpdatedAt: archiveAt,
    })]))).status).toBe(200);
    const archivePull = await pull(pullRequest());
    const archivePullBody = (await archivePull.json()) as {
      changes: Array<{ entityId: string; payload: { statusUpdatedAt?: string } }>;
    };
    expect(archivePullBody.changes.find((change) => change.entityId === group.id)?.payload.statusUpdatedAt)
      .toBe(archiveAt);

    // Device B renamed while offline using its old active snapshot. Its name
    // version is newer, but its status version predates the archive.
    const renamed = await post(request([push("status-stale-rename", {
      ...group, name: "旅行（旧端末）", status: "active", updatedAt: renameAt, statusUpdatedAt: createdAt,
    })]));
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({
      accepted: ["status-stale-rename"],
      changes: [{
        type: "GROUP_UPSERT", entityId: group.id,
        payload: {
          name: "旅行（旧端末）", status: "archived",
          updatedAt: renameAt, statusUpdatedAt: archiveAt,
        },
      }],
    });
    const [afterRename] = await database.select().from(tables.groups)
      .where(and(eq(tables.groups.userId, userId), eq(tables.groups.id, group.id)));
    expect(afterRename).toMatchObject({
      name: "旅行（旧端末）", status: "archived",
      statusUpdatedAt: new Date(archiveAt), updatedAt: new Date(renameAt),
    });

    // A pre-status-version rename is name-only even though it still carries
    // the stale active status, and the server returns the archived state.
    const legacyRenameAt = "2026-09-06T00:02:30.000Z";
    const { statusUpdatedAt: _statusUpdatedAt, ...legacyGroup } = group;
    const legacyRename = await post(request([{
      id: "status-legacy-rename", type: "GROUP_UPSERT", entityId: group.id, createdAt,
      payload: { ...legacyGroup, name: "旅行（旧端末2）", status: "active", updatedAt: legacyRenameAt },
    }]));
    expect(legacyRename.status).toBe(200);
    expect(await legacyRename.json()).toMatchObject({
      accepted: ["status-legacy-rename"],
      changes: [{
        type: "GROUP_UPSERT", entityId: group.id,
        payload: {
          name: "旅行（旧端末2）", status: "archived",
          updatedAt: legacyRenameAt, statusUpdatedAt: archiveAt,
        },
      }],
    });
    const [afterLegacyRename] = await database.select().from(tables.groups)
      .where(and(eq(tables.groups.userId, userId), eq(tables.groups.id, group.id)));
    expect(afterLegacyRename).toMatchObject({
      name: "旅行（旧端末2）", status: "archived", statusUpdatedAt: new Date(archiveAt),
    });

    // Only a status transition newer than the archive can restore it.
    expect((await post(request([push("status-restore", {
      ...group, name: "旅行（旧端末2）", status: "active", updatedAt: restoreAt, statusUpdatedAt: restoreAt,
    })]))).status).toBe(200);
    const [restored] = await database.select().from(tables.groups)
      .where(and(eq(tables.groups.userId, userId), eq(tables.groups.id, group.id)));
    expect(restored).toMatchObject({ status: "active", statusUpdatedAt: new Date(restoreAt) });
  });

  it("keeps a deleted group deleted when stale and legacy renames arrive", async () => {
    const createdAt = timestamp;
    const deletedAt = "2026-09-06T00:01:00.000Z";
    const renameAt = "2026-09-06T00:02:00.000Z";
    const legacyRenameAt = "2026-09-06T00:03:00.000Z";
    const group: Group = {
      id: "deleted-status-group", name: "旅行", status: "active",
      createdAt, updatedAt: createdAt, statusUpdatedAt: createdAt, deletedAt: null,
    };
    const upsert = (id: string, payload: Record<string, unknown>) => ({
      id, type: "GROUP_UPSERT", entityId: group.id, createdAt, payload,
    });

    expect((await post(request([upsert("deleted-create", group)]))).status).toBe(200);
    expect((await post(request([{
      id: "deleted-delete", type: "GROUP_DELETE", entityId: group.id, createdAt,
      payload: {
        ...group, status: "archived", updatedAt: deletedAt, statusUpdatedAt: deletedAt, deletedAt,
      },
    }]))).status).toBe(200);

    const staleRename = await post(request([upsert("deleted-stale-rename", {
      ...group, name: "旅行（旧端末）", status: "active", updatedAt: renameAt, statusUpdatedAt: createdAt, deletedAt: null,
    })]));
    expect(staleRename.status).toBe(200);
    expect(await staleRename.json()).toMatchObject({
      changes: [{
        type: "GROUP_DELETE", entityId: group.id,
        payload: { name: "旅行（旧端末）", status: "archived", deletedAt },
      }],
    });

    const legacyRename = await post(request([upsert("deleted-legacy-rename", {
      ...group, name: "旅行（旧端末2）", status: "active", updatedAt: legacyRenameAt, deletedAt: null,
    })]));
    expect(legacyRename.status).toBe(200);
    expect(await legacyRename.json()).toMatchObject({
      changes: [{
        type: "GROUP_DELETE", entityId: group.id,
        payload: { name: "旅行（旧端末2）", status: "archived", deletedAt },
      }],
    });

    const [stored] = await database.select().from(tables.groups)
      .where(and(eq(tables.groups.userId, userId), eq(tables.groups.id, group.id)));
    expect(stored).toMatchObject({
      name: "旅行（旧端末2）", status: "archived", statusUpdatedAt: new Date(deletedAt),
    });
    expect(stored.deletedAt?.toISOString()).toBe(deletedAt);
  });

  it("keeps new payments out of archived groups without losing historical links", async () => {
    const methodId = "archived-group-method";
    const groupId = "archived-group-target";
    const activeAt = timestamp;
    const archiveAt = "2026-09-06T00:01:00.000Z";
    const laterAt = "2026-09-06T00:02:00.000Z";
    const push = (id: string, type: string, entityId: string, payload: unknown) => ({
      id, type, entityId, createdAt: timestamp, payload,
    });

    expect((await post(request([
      push("archived-group-method-op", "PAYMENT_METHOD_UPSERT", methodId, {
        id: methodId, name: "カード", sortOrder: 0, isActive: true,
        createdAt: activeAt, updatedAt: activeAt, deletedAt: null,
      }),
      push("archived-group-create-op", "GROUP_UPSERT", groupId, {
        id: groupId, name: "旅行", status: "active",
        createdAt: activeAt, updatedAt: activeAt, statusUpdatedAt: activeAt, deletedAt: null,
      }),
      push("archived-group-history-op", "PAYMENT_UPSERT", "historical-payment",
        paymentPayload("historical-payment", methodId, groupId)),
      push("archived-group-history-rule-op", "RECURRING_UPSERT", "historical-rule", {
        id: "historical-rule", name: "宿泊費", amount: 5000, amountType: "fixed",
        paymentMethodId: methodId, groupId, categoryId: null,
        startDate: "2026-09-01", endDate: null, frequency: "monthly", isActive: true,
        createdAt: activeAt, updatedAt: activeAt, deletedAt: null,
      }),
    ]))).status).toBe(200);

    expect((await post(request([
      push("archived-group-archive-op", "GROUP_UPSERT", groupId, {
        id: groupId, name: "旅行", status: "archived",
        createdAt: activeAt, updatedAt: archiveAt, statusUpdatedAt: archiveAt, deletedAt: null,
      }),
    ]))).status).toBe(200);

    const corrected = await post(request([
      push("archived-group-new-payment-op", "PAYMENT_UPSERT", "stale-new-payment", {
        ...paymentPayload("stale-new-payment", methodId, groupId),
        updatedAt: laterAt,
      }),
    ]));
    expect(corrected.status).toBe(200);
    expect(await corrected.json()).toMatchObject({
      accepted: ["archived-group-new-payment-op"],
      changes: [{
        type: "PAYMENT_UPSERT", entityId: "stale-new-payment",
        payload: { groupId: null },
      }],
    });
    const [newPayment] = await database.select().from(tables.payments)
      .where(and(eq(tables.payments.userId, userId), eq(tables.payments.id, "stale-new-payment")));
    expect(newPayment.groupId).toBeNull();

    // A stale new recurring rule follows the same selectable-group rule.
    const correctedRule = await post(request([
      push("archived-group-new-rule-op", "RECURRING_UPSERT", "stale-new-rule", {
        id: "stale-new-rule", name: "宿泊費", amount: 5000, amountType: "fixed",
        paymentMethodId: methodId, groupId, categoryId: null,
        startDate: "2026-09-01", endDate: null, frequency: "monthly", isActive: true,
        createdAt: activeAt, updatedAt: laterAt, deletedAt: null,
      }),
    ]));
    expect(correctedRule.status).toBe(200);
    expect(await correctedRule.json()).toMatchObject({
      accepted: ["archived-group-new-rule-op"],
      changes: [{
        type: "RECURRING_UPSERT", entityId: "stale-new-rule",
        payload: { groupId: null },
      }],
    });
    const [newRule] = await database.select().from(tables.recurringPayments)
      .where(and(eq(tables.recurringPayments.userId, userId), eq(tables.recurringPayments.id, "stale-new-rule")));
    expect(newRule.groupId).toBeNull();

    // Editing a rule that already belonged to the group keeps its history.
    expect((await post(request([
      push("archived-group-history-rule-update-op", "RECURRING_UPSERT", "historical-rule", {
        id: "historical-rule", name: "宿泊費（変更）", amount: 5000, amountType: "fixed",
        paymentMethodId: methodId, groupId, categoryId: null,
        startDate: "2026-09-01", endDate: null, frequency: "monthly", isActive: true,
        createdAt: activeAt, updatedAt: laterAt, deletedAt: null,
      }),
    ]))).status).toBe(200);
    const [historicalRule] = await database.select().from(tables.recurringPayments)
      .where(and(eq(tables.recurringPayments.userId, userId), eq(tables.recurringPayments.id, "historical-rule")));
    expect(historicalRule).toMatchObject({ groupId, name: "宿泊費（変更）" });

    // Editing a payment that already belonged to the group keeps its history.
    expect((await post(request([
      push("archived-group-history-update-op", "PAYMENT_UPSERT", "historical-payment", {
        ...paymentPayload("historical-payment", methodId, groupId),
        title: "旅行中の支払い", updatedAt: laterAt,
      }),
    ]))).status).toBe(200);
    const [historical] = await database.select().from(tables.payments)
      .where(and(eq(tables.payments.userId, userId), eq(tables.payments.id, "historical-payment")));
    expect(historical).toMatchObject({ groupId, title: "旅行中の支払い" });
  });

  it("persists secret flags, preserves them on legacy pushes, and includes them in pull", async () => {
    const method = {
      id: "secret-method-op", type: "PAYMENT_METHOD_UPSERT", entityId: "secret-method", createdAt: timestamp,
      payload: { id: "secret-method", name: "秘密カード", sortOrder: 0, isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
    };
    const initial = {
      id: "secret-create-op", type: "PAYMENT_UPSERT", entityId: "secret-payment", createdAt: timestamp,
      payload: { ...paymentPayload("secret-payment", "secret-method"), isSecret: true },
    };
    const invalid = { ...initial, payload: { ...initial.payload, isSecret: "true" } };
    expect((await post(request([method, invalid]))).status).toBe(400);
    expect((await post(request([method, initial]))).status).toBe(200);
    const readSaved = async () => {
      const [row] = await database.select().from(tables.payments)
        .where(and(eq(tables.payments.userId, userId), eq(tables.payments.id, "secret-payment")));
      return row;
    };
    expect((await readSaved()).isSecret).toBe(true);

    // A pre-feature client can update another field without accidentally
    // clearing the flag, because it cannot send an isSecret property.
    const legacy = {
      id: "secret-legacy-op", type: "PAYMENT_UPSERT", entityId: "secret-payment", createdAt: timestamp,
      payload: { ...paymentPayload("secret-payment", "secret-method"), amount: 1800, updatedAt: "2026-09-06T00:01:00.000Z" },
    };
    expect((await post(request([legacy]))).status).toBe(200);
    expect(await readSaved()).toMatchObject({ amount: 1800, isSecret: true });

    const pulled = await pull(pullRequest());
    expect(pulled.status).toBe(200);
    const pulledBody = (await pulled.json()) as { changes: Array<{ entityId: string; payload: { isSecret?: boolean } }> };
    expect(pulledBody.changes.find((change) => change.entityId === "secret-payment")?.payload.isSecret).toBe(true);

    const reveal = {
      id: "secret-reveal-op", type: "PAYMENT_UPSERT", entityId: "secret-payment", createdAt: timestamp,
      payload: { ...legacy.payload, isSecret: false, updatedAt: "2026-09-06T00:02:00.000Z" },
    };
    expect((await post(request([reveal]))).status).toBe(200);
    expect((await readSaved()).isSecret).toBe(false);
    const revealedPull = await pull(pullRequest());
    const revealedBody = (await revealedPull.json()) as { changes: Array<{ entityId: string; payload: { isSecret?: boolean } }> };
    expect(revealedBody.changes.find((change) => change.entityId === "secret-payment")?.payload.isSecret).toBe(false);
  });

  it("creates categories before referenced payments, preserves legacy assignments, and retains archived references", async () => {
    const category = { id: "travel-expense", name: "交通費", isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
    const method = { id: "category-method", name: "経費カード", sortOrder: 0, isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
    const initialPayment = { ...paymentPayload("categorized-payment", method.id), categoryId: category.id };

    // The client may emit operations in any order; the server must persist
    // category/method dependencies before inserting a payment with FK checks.
    const operations = [
      { id: "category-payment-op", type: "PAYMENT_UPSERT", entityId: initialPayment.id, createdAt: timestamp, payload: initialPayment },
      { id: "category-category-op", type: "CATEGORY_UPSERT", entityId: category.id, createdAt: timestamp, payload: category },
      { id: "category-method-op", type: "PAYMENT_METHOD_UPSERT", entityId: method.id, createdAt: timestamp, payload: method },
    ];
    const created = await post(request(operations));
    expect(created.status).toBe(200);
    expect((await created.json()).accepted).toEqual(operations.map((entry) => entry.id));

    const readPayment = async () => {
      const [row] = await database.select().from(tables.payments)
        .where(and(eq(tables.payments.userId, userId), eq(tables.payments.id, initialPayment.id)));
      return row;
    };
    const readCategory = async () => {
      const [row] = await database.select().from(tables.categories)
        .where(and(eq(tables.categories.userId, userId), eq(tables.categories.id, category.id)));
      return row;
    };
    expect(await readPayment()).toMatchObject({ categoryId: category.id, groupId: null, isSecret: false });
    expect(await readCategory()).toMatchObject({ name: "交通費", isActive: true });

    const pulled = await pull(pullRequest());
    const pulledBody = (await pulled.json()) as { changes: Array<{ entityId: string; type: string; payload: { categoryId?: string | null } }> };
    expect(pulled.status).toBe(200);
    expect(pulledBody.changes.map((entry) => entry.type)).toEqual([
      "CATEGORY_UPSERT", "PAYMENT_METHOD_UPSERT", "PAYMENT_UPSERT",
    ]);
    expect(pulledBody.changes.find((entry) => entry.entityId === initialPayment.id)?.payload.categoryId).toBe(category.id);

    const legacy = {
      id: "category-legacy-op", type: "PAYMENT_UPSERT", entityId: initialPayment.id, createdAt: timestamp,
      payload: { ...paymentPayload(initialPayment.id, method.id), amount: 1400, updatedAt: "2026-09-06T00:01:00.000Z" },
    };
    expect((await post(request([legacy]))).status).toBe(200);
    expect(await readPayment()).toMatchObject({ amount: 1400, categoryId: category.id });

    const archive = {
      id: "category-archive-op", type: "CATEGORY_UPSERT", entityId: category.id, createdAt: timestamp,
      payload: { ...category, isActive: false, updatedAt: "2026-09-06T00:02:00.000Z" },
    };
    expect((await post(request([archive]))).status).toBe(200);
    expect(await readCategory()).toMatchObject({ isActive: false, deletedAt: null });
    expect((await readPayment()).categoryId).toBe(category.id);

    const softDelete = {
      id: "category-soft-delete-op", type: "CATEGORY_DELETE", entityId: category.id, createdAt: timestamp,
      payload: { ...archive.payload, deletedAt: "2026-09-06T00:02:30.000Z", updatedAt: "2026-09-06T00:02:30.000Z" },
    };
    expect((await post(request([softDelete]))).status).toBe(200);
    expect((await readCategory()).deletedAt?.toISOString()).toBe("2026-09-06T00:02:30.000Z");
    expect((await readPayment()).categoryId).toBe(category.id);
    const deletedPull = await pull(pullRequest());
    const deletedBody = (await deletedPull.json()) as { changes: Array<{ type: string; entityId: string }> };
    expect(deletedBody.changes).toContainEqual(expect.objectContaining({ type: "CATEGORY_DELETE", entityId: category.id }));

    const cleared = {
      id: "category-clear-op", type: "PAYMENT_UPSERT", entityId: initialPayment.id, createdAt: timestamp,
      payload: { ...legacy.payload, categoryId: null, updatedAt: "2026-09-06T00:03:00.000Z" },
    };
    expect((await post(request([cleared]))).status).toBe(200);
    expect((await readPayment()).categoryId).toBeNull();
  });

  it("syncs ordered payment presets with owned references and LWW", async () => {
    const method = { id: "preset-method", name: "通勤カード", sortOrder: 0, isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
    const category = { id: "preset-category", name: "交通費", isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
    const group = { id: "preset-group", name: "出勤", status: "active", statusUpdatedAt: timestamp, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
    const preset = {
      id: "preset-commute", name: "通勤", isActive: true,
      statusUpdatedAt: timestamp,
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
      items: [
        { id: "out", title: "行き・電車", amount: 210, paymentMethodId: method.id, categoryId: category.id, groupId: group.id, isSecret: false },
        { id: "back", title: "帰り・バス", amount: 250, paymentMethodId: method.id, categoryId: null, groupId: null, isSecret: true },
      ],
    };
    const push = (id: string, type: string, entityId: string, payload: unknown) => ({ id, type, entityId, createdAt: timestamp, payload });

    const response = await post(request([
      push("preset-group-op", "GROUP_UPSERT", group.id, group),
      push("preset-category-op", "CATEGORY_UPSERT", category.id, category),
      push("preset-method-op", "PAYMENT_METHOD_UPSERT", method.id, method),
      push("preset-op", "PRESET_UPSERT", preset.id, preset),
    ]));
    expect(response.status).toBe(200);
    const [stored] = await database.select().from(tables.paymentPresets)
      .where(and(eq(tables.paymentPresets.userId, userId), eq(tables.paymentPresets.id, preset.id)));
    expect(stored).toMatchObject({ name: "通勤", isActive: true, items: preset.items });

    const pulled = await pull(pullRequest());
    const pulledBody = (await pulled.json()) as { changes: Array<{ type: string; entityId: string; payload: { items?: unknown[] } }> };
    expect(pulledBody.changes).toContainEqual(expect.objectContaining({
      type: "PRESET_UPSERT", entityId: preset.id,
      payload: expect.objectContaining({ items: preset.items }),
    }));

    const stale = await post(request([
      push("preset-stale-op", "PRESET_UPSERT", preset.id, {
        ...preset, name: "古い通勤", updatedAt: "2026-09-05T00:00:00.000Z",
      }),
    ]));
    expect(stale.status).toBe(200);
    expect(await stale.json()).toMatchObject({
      changes: [{ type: "PRESET_UPSERT", entityId: preset.id, payload: { name: "通勤" } }],
    });
    const [afterStaleWhole] = await database.select().from(tables.paymentPresets)
      .where(and(eq(tables.paymentPresets.userId, userId), eq(tables.paymentPresets.id, preset.id)));
    expect(afterStaleWhole.syncVersion > stored.syncVersion).toBe(true);

    const archiveAt = "2026-09-06T00:01:00.000Z";
    const staleEditAt = "2026-09-06T00:02:00.000Z";
    expect((await post(request([
      push("preset-archive-op", "PRESET_UPSERT", preset.id, {
        ...preset, isActive: false, updatedAt: archiveAt, statusUpdatedAt: archiveAt,
      }),
    ]))).status).toBe(200);

    // Content from a device that still saw the preset as active may win by
    // updatedAt, but the newer archive status remains and is returned.
    const staleEdit = await post(request([
      push("preset-stale-edit-op", "PRESET_UPSERT", preset.id, {
        ...preset, name: "新旧の通勤", isActive: true, updatedAt: staleEditAt, statusUpdatedAt: timestamp,
      }),
    ]));
    expect(staleEdit.status).toBe(200);
    expect(await staleEdit.json()).toMatchObject({
      changes: [{
        type: "PRESET_UPSERT", entityId: preset.id,
        payload: { name: "新旧の通勤", isActive: false, statusUpdatedAt: archiveAt },
      }],
    });
    const [afterStaleEdit] = await database.select().from(tables.paymentPresets)
      .where(and(eq(tables.paymentPresets.userId, userId), eq(tables.paymentPresets.id, preset.id)));
    expect(afterStaleEdit).toMatchObject({ name: "新旧の通勤", isActive: false, statusUpdatedAt: new Date(archiveAt) });

    const restoredAt = "2026-09-06T00:03:00.000Z";
    expect((await post(request([
      push("preset-restore-op", "PRESET_UPSERT", preset.id, {
        ...preset, name: "新旧の通勤", isActive: true, updatedAt: restoredAt, statusUpdatedAt: restoredAt,
      }),
    ]))).status).toBe(200);
    const [restored] = await database.select().from(tables.paymentPresets)
      .where(and(eq(tables.paymentPresets.userId, userId), eq(tables.paymentPresets.id, preset.id)));
    expect(restored).toMatchObject({ isActive: true, statusUpdatedAt: new Date(restoredAt) });
  });

  it("clears deleted group references from synced presets", async () => {
    const method = { id: "preset-delete-method", name: "カード", sortOrder: 0, isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
    const group = { id: "preset-delete-group", name: "削除対象", status: "active", statusUpdatedAt: timestamp, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
    const preset = {
      id: "preset-delete-group-ref", name: "紐付け解除", isActive: true,
      statusUpdatedAt: timestamp, createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
      items: [{ id: "line", title: "明細", amount: 100, paymentMethodId: method.id, categoryId: null, groupId: group.id, isSecret: false }],
    };
    const push = (id: string, type: string, entityId: string, payload: unknown) => ({ id, type, entityId, createdAt: timestamp, payload });
    expect((await post(request([
      push("preset-delete-group-op", "GROUP_UPSERT", group.id, group),
      push("preset-delete-method-op", "PAYMENT_METHOD_UPSERT", method.id, method),
      push("preset-delete-preset-op", "PRESET_UPSERT", preset.id, preset),
    ]))).status).toBe(200);

    const deletedAt = "2026-09-06T00:04:00.000Z";
    const deleted = await post(request([
      push("preset-delete-group-delete", "GROUP_DELETE", group.id, {
        ...group, status: "archived", updatedAt: deletedAt, statusUpdatedAt: deletedAt, deletedAt,
      }),
    ]));
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({
      changes: [{
        type: "PRESET_UPSERT", entityId: preset.id,
        payload: { items: [expect.objectContaining({ groupId: null })] },
      }],
    });
    const [stored] = await database.select().from(tables.paymentPresets)
      .where(and(eq(tables.paymentPresets.userId, userId), eq(tables.paymentPresets.id, preset.id)));
    expect(stored.items[0].groupId).toBeNull();
  });

  it("rejects preset items that reference another user's entities", async () => {
    await database.insert(tables.users).values({ id: foreignUserId, email: `${foreignUserId}@example.test` });
    await database.insert(tables.categories).values({
      id: "foreign-preset-category", userId: foreignUserId, name: "他人のカテゴリ",
      isActive: true, createdAt: new Date(timestamp), updatedAt: new Date(timestamp), deletedAt: null,
    });
    const response = await post(request([{
      id: "foreign-preset-op", type: "PRESET_UPSERT", entityId: "foreign-preset", createdAt: timestamp,
      payload: {
        id: "foreign-preset", name: "不正", isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
        items: [{ id: "line", title: "明細", amount: 100, paymentMethodId: "default-method-0", categoryId: "foreign-preset-category", groupId: null, isSecret: false }],
      },
    }]));
    expect(response.status).toBe(422);
    const rows = await database.select().from(tables.paymentPresets)
      .where(and(eq(tables.paymentPresets.userId, userId), eq(tables.paymentPresets.id, "foreign-preset")));
    expect(rows).toEqual([]);
  });

  it("returns the winning schedule on stale push and keeps it through legacy edits", async () => {
    const method = { id: "card", name: "カード", sortOrder: 0, isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
    const rule = {
      id: "rule", name: "月会費", amount: 500, amountType: "fixed", recordingMode: "confirm",
      paymentMethodId: method.id, groupId: null, categoryId: null,
      startDate: "2026-09-01", endDate: null, frequency: "monthly", isActive: true,
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    };
    const first = { ...rule, schedule: { interval: 1, monthDay: 30 } };
    const schedule = { interval: 2, monthDay: "last" };
    const upsert = (id: string, payload: unknown) => ({ id, type: "RECURRING_UPSERT", entityId: rule.id, createdAt: timestamp, payload });
    expect((await post(request([
      { id: "method", type: "PAYMENT_METHOD_UPSERT", entityId: method.id, createdAt: timestamp, payload: method },
      upsert("create", first),
    ]))).status).toBe(200);
    const { nextCursor } = await (await pull(pullRequest())).json();
    const edit = upsert("edit", { ...rule, schedule, updatedAt: "2026-09-06T00:01:00.000Z" });
    expect((await post(request([edit]))).status).toBe(200);
    const expected = { changes: [{ type: "RECURRING_UPSERT", payload: { schedule } }] };
    expect(await (await pull(pullRequest(nextCursor))).json()).toMatchObject(expected);
    expect(await (await post(request([upsert("offline", first)]))).json()).toMatchObject(expected);
    const rename = upsert("rename", { ...rule, name: "改名", updatedAt: "2026-09-06T00:02:00.000Z" });
    expect(await (await post(request([rename]))).json()).toMatchObject(expected);
    const [stored] = await database.select().from(tables.recurringPayments)
      .where(and(eq(tables.recurringPayments.userId, userId), eq(tables.recurringPayments.id, rule.id)));
    expect(stored).toMatchObject({ name: "改名", schedule });
  });

  it("syncs recurring occurrence skips and lets a recorded Payment win", async () => {
    const method = { id: "skip-method", name: "通勤カード", sortOrder: 0, isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null };
    const rule = {
      id: "skip-rule", name: "通勤", amount: 500, amountType: "fixed", recordingMode: "confirm",
      paymentMethodId: method.id, groupId: null, categoryId: null,
      startDate: "2026-09-01", endDate: null, frequency: "monthly", isActive: true,
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    };
    const occurrenceDate = "2026-09-01";
    const skip = {
      id: `recurring-skip:${rule.id}:${occurrenceDate}`,
      recurringPaymentId: rule.id, occurrenceDate, isSkipped: true,
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    };
    const push = (id: string, type: string, entityId: string, payload: unknown) => ({ id, type, entityId, createdAt: timestamp, payload });
    expect((await post(request([
      push("skip-method-op", "PAYMENT_METHOD_UPSERT", method.id, method),
      push("skip-rule-op", "RECURRING_UPSERT", rule.id, rule),
      push("skip-op", "RECURRING_SKIP_UPSERT", skip.id, skip),
    ]))).status).toBe(200);
    const [storedSkip] = await database.select().from(tables.recurringOccurrenceSkips)
      .where(and(eq(tables.recurringOccurrenceSkips.userId, userId), eq(tables.recurringOccurrenceSkips.id, skip.id)));
    expect(storedSkip.isSkipped).toBe(true);

    // A skip queued before an offline schedule edit must never wedge the
    // outbox. It is accepted even if the new schedule no longer contains it.
    const offSchedule = {
      ...skip, id: `recurring-skip:${rule.id}:2026-09-02`, occurrenceDate: "2026-09-02",
    };
    expect((await post(request([
      push("off-schedule-skip-op", "RECURRING_SKIP_UPSERT", offSchedule.id, offSchedule),
    ]))).status).toBe(200);
    const pulled = await pull(pullRequest());
    const pulledBody = (await pulled.json()) as { changes: Array<{ type: string; entityId: string }> };
    expect(pulledBody.changes).toContainEqual(expect.objectContaining({ type: "RECURRING_SKIP_UPSERT", entityId: skip.id }));

    // Recording an occurrence clears a previously stored skip atomically and
    // returns the corrected skip state to the pushing device.
    const payment = {
      ...paymentPayload(`recurring:${rule.id}:${occurrenceDate}`, method.id),
      recurringPaymentId: rule.id, recurringOccurrenceDate: occurrenceDate,
      updatedAt: "2026-09-06T00:05:00.000Z",
    };
    const recorded = await post(request([
      push("skip-payment-op", "PAYMENT_UPSERT", payment.id, payment),
    ]));
    expect(recorded.status).toBe(200);
    expect(await recorded.json()).toMatchObject({
      changes: [expect.objectContaining({ type: "RECURRING_SKIP_UPSERT", entityId: skip.id, payload: expect.objectContaining({ isSkipped: false }) })],
    });
    const [afterRecord] = await database.select().from(tables.recurringOccurrenceSkips)
      .where(and(eq(tables.recurringOccurrenceSkips.userId, userId), eq(tables.recurringOccurrenceSkips.id, skip.id)));
    expect(afterRecord.isSkipped).toBe(false);

    // A late skip cannot hide an existing recorded Payment.
    const lateSkip = await post(request([
      push("late-skip-op", "RECURRING_SKIP_UPSERT", skip.id, {
        ...skip, updatedAt: "2026-09-06T00:06:00.000Z",
      }),
    ]));
    expect(lateSkip.status).toBe(200);
    expect(await lateSkip.json()).toMatchObject({
      changes: [expect.objectContaining({ type: "RECURRING_SKIP_UPSERT", payload: expect.objectContaining({ isSkipped: false }) })],
    });

    // A pre-feature client omits recordingMode when renaming/resuming; the
    // server must preserve the existing fixed+confirm mode.
    const { recordingMode: _recordingMode, ...legacyRule } = rule;
    expect((await post(request([
      push("legacy-recurring-update", "RECURRING_UPSERT", rule.id, {
        ...legacyRule, name: "通勤（旧端末）", updatedAt: "2026-09-06T00:07:00.000Z",
      }),
    ]))).status).toBe(200);
    const [afterLegacyUpdate] = await database.select().from(tables.recurringPayments)
      .where(and(eq(tables.recurringPayments.userId, userId), eq(tables.recurringPayments.id, rule.id)));
    expect(afterLegacyUpdate).toMatchObject({ name: "通勤（旧端末）", recordingMode: "confirm" });
  });

  function mockSyncTransport() {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof Request ? input.url : input.toString(),
        "http://localhost",
      );
      const request = new Request(url, init);
      if (url.pathname === "/api/sync/push") return post(request);
      if (url.pathname === "/api/sync/pull") return pull(request);
      throw new Error(`unexpected sync URL: ${url.pathname}`);
    });
  }

  it("keeps a winning skip after a competing offline preset and allows recording after unskip", async () => {
    const fetchMock = mockSyncTransport();
    const day = "2026-09-06";
    const ruleId = "skipped-preset-rule";
    const markerId = `recurring-skip:${ruleId}:${day}`;
    try {
      vi.setSystemTime(new Date(timestamp));
      const deviceA = await loadClient(new IDBFactory());
      await deviceA.seedDefaultData();
      await deviceA.confirmSyncMigration(userId);
      const preset = await deviceA.savePaymentPreset({
        id: "skipped-preset", name: "通勤", isActive: true, deletedAt: null,
        createdAt: timestamp, updatedAt: timestamp, statusUpdatedAt: timestamp,
        items: ["out", "back"].map((id) => ({
          id, title: id, amount: 180, paymentMethodId: "default-method-0",
          categoryId: null, groupId: null, isSecret: false,
        })),
      });
      const rule: RecurringPayment = {
        id: ruleId, name: "通勤", presetId: preset.id, amount: null, amountType: "variable",
        recordingMode: "confirm", paymentMethodId: "default-method-0", groupId: null, categoryId: null,
        startDate: day, endDate: null, frequency: "daily", isActive: true,
        createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
      };
      await deviceA.saveRecurringPayment(rule);
      expect(await deviceA.trySync(userId)).toBe("synced");

      const deviceB = await loadClient(new IDBFactory());
      await deviceB.seedDefaultData();
      await deviceB.confirmSyncMigration(userId);
      expect(await deviceB.trySync(userId)).toBe("synced");

      vi.setSystemTime(new Date("2026-09-06T00:01:00.000Z"));
      await deviceA.setRecurringOccurrenceSkipped(ruleId, day, true);
      expect(await deviceA.trySync(userId)).toBe("synced");

      const execute = async (at: string) => {
        const localRule = (await deviceB.getRecurringPayment(ruleId))!;
        const localPreset = (await deviceB.getPaymentPreset(preset.id))!;
        return deviceB.executeRecurringPresetOccurrence({
          rule: localRule, preset: localPreset, occurrenceDate: day, paidAt: at, timestamp: at,
          items: resolvePresetItems(localPreset, {
            paymentMethods: await deviceB.listPaymentMethods(), groups: [], categories: [],
          }),
        });
      };
      vi.setSystemTime(new Date("2026-09-06T00:02:00.000Z"));
      const rejected = await execute("2026-09-06T00:02:00.000Z");
      expect(rejected).toHaveLength(2);
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceA.trySync(userId)).toBe("synced");
      const [winner] = await database.select().from(tables.recurringOccurrenceSkips)
        .where(and(eq(tables.recurringOccurrenceSkips.userId, userId), eq(tables.recurringOccurrenceSkips.id, markerId)));
      expect(winner).toMatchObject({ isSkipped: true, recordedPaymentIds: null });
      expect((await deviceB.getRecurringOccurrenceSkip(markerId))?.isSkipped).toBe(true);
      expect((await deviceB.getRecurringOccurrenceSkip(markerId))?.recordedPaymentIds ?? null).toBeNull();
      expect(await deviceA.listPayments(true)).toEqual([]);
      expect(await deviceB.listPayments(true)).toEqual([]);
      expect(await deviceB.listOutbox()).toEqual([]);
      expect(await database.select().from(tables.payments).where(eq(tables.payments.userId, userId))).toEqual([]);

      // Deliberately leave both marker updates in the same batch; the
      // server orders unskip before record, even with UUID-sorted Outbox.
      vi.setSystemTime(new Date("2026-09-06T00:03:00.000Z"));
      await deviceB.setRecurringOccurrenceSkipped(ruleId, day, false);
      vi.setSystemTime(new Date("2026-09-06T00:04:00.000Z"));
      const recorded = await execute("2026-09-06T00:04:00.000Z");
      expect(recorded.map((payment) => payment.id)).toEqual(rejected.map((payment) => payment.id));
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect((await deviceA.listPayments()).map((payment) => payment.id)).toEqual(recorded.map((payment) => payment.id));
      expect((await deviceB.listPayments()).map((payment) => payment.id)).toEqual(recorded.map((payment) => payment.id));
      expect((await deviceA.getRecurringOccurrenceSkip(markerId))?.recordedPaymentIds).toEqual(recorded.map((payment) => payment.id));
    } finally {
      fetchMock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps the original preset line order through retries, sync, edits and reloads", async () => {
    const fetchMock = mockSyncTransport();
    try {
      const deviceA = await loadClient(new IDBFactory());
      await deviceA.seedDefaultData();
      await deviceA.confirmSyncMigration(userId);
      const preset = await deviceA.savePaymentPreset({
        id: "ordered-run", name: "通勤", isActive: true, deletedAt: null,
        createdAt: timestamp, updatedAt: timestamp, statusUpdatedAt: timestamp,
        // Lexical ID order is deliberately the reverse of the preset order.
        items: ["z", "a"].map((id, index) => ({
          id, title: index === 0 ? "往路" : "復路", amount: 210,
          paymentMethodId: "default-method-0", categoryId: null, groupId: null, isSecret: false,
        })),
      });
      const paidAt = "2026-09-05T03:34:00.000Z";
      const run = {
        preset, executionId: "order-retry", timestamp, paidAt,
        items: resolvePresetItems(preset, {
          paymentMethods: await deviceA.listPaymentMethods(), groups: [], categories: [],
        }),
      };
      const recorded = await deviceA.executePaymentPreset(run);
      const later = "2026-09-07T00:00:00.000Z";
      expect(await deviceA.executePaymentPreset({ ...run, paidAt: later, timestamp: later })).toEqual(recorded);
      expect(recorded).toMatchObject([
        { title: "往路", presetItemOrder: 0, paidAt, createdAt: timestamp },
        { title: "復路", presetItemOrder: 1, paidAt, createdAt: timestamp },
      ]);
      expect(await deviceA.trySync(userId)).toBe("synced");

      const storageB = new IDBFactory();
      const deviceB = await loadClient(storageB);
      await deviceB.seedDefaultData();
      await deviceB.confirmSyncMigration(userId);
      expect(await deviceB.trySync(userId)).toBe("synced");
      const expected = recorded.map(({ id, presetItemOrder }) => ({ id, paidAt, createdAt: timestamp, presetItemOrder }));
      expect(await deviceB.listPayments()).toMatchObject(expected);
      await deviceB.savePaymentPreset({ ...preset, items: [...preset.items].reverse() });
      await deviceB.savePayment({ ...(await deviceB.listPayments())[0], amount: 400, updatedAt: later });
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceA.listPayments()).toMatchObject(expected);
      expect((await deviceA.listPayments())[0].amount).toBe(400);
      const reloaded = await loadClient(storageB);
      expect(await reloaded.listPayments()).toMatchObject(expected);

      // A legacy client may edit the payment without knowing its line order.
      const { presetItemOrder: _order, ...legacy } = recorded[0];
      const updatedAt = "2026-09-08T00:00:00.000Z";
      const response = await post(request([{
        id: "legacy-preset-edit", type: "PAYMENT_UPSERT", entityId: legacy.id, createdAt: updatedAt,
        payload: { ...legacy, amount: 500, updatedAt },
      }]));
      expect(response.status).toBe(200);
      const deviceC = await loadClient(new IDBFactory());
      await deviceC.seedDefaultData();
      await deviceC.confirmSyncMigration(userId);
      expect(await deviceC.trySync(userId)).toBe("synced");
      expect(await deviceC.listPayments()).toMatchObject(expected);
      expect((await deviceC.listPayments())[0].amount).toBe(500);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("adopts the server's edited defaults and custom methods on a later device's first sync", async () => {
    const fetchMock = mockSyncTransport();
    try {
      vi.setSystemTime(new Date("2026-09-08T00:00:00.000Z"));
      const deviceA = await loadClient(new IDBFactory());
      await deviceA.seedDefaultData();
      await deviceA.confirmSyncMigration(userId);
      await deviceA.renamePaymentMethod("default-method-0", "財布");
      await deviceA.movePaymentMethod("default-method-4", -1);
      await deviceA.setPaymentMethodActive("default-method-1", false);
      const deleted = (await deviceA.getPaymentMethod("default-method-5"))!;
      const deletedAt = "2026-09-08T00:01:00.000Z";
      await deviceA.savePaymentMethod({
        ...deleted, isActive: false, updatedAt: deletedAt, deletedAt,
      });
      const added = await deviceA.addPaymentMethod("交通系カード");
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceA.listOutbox()).toEqual([]);

      // Only edited methods have been pushed; the untouched PayPay default
      // remains local and must not disappear from a new device.
      const synchronized = await deviceA.listPaymentMethods(true);
      const stored = await database.select().from(tables.paymentMethods)
        .where(eq(tables.paymentMethods.userId, userId));
      expect(stored.map((row) => row.id).sort()).toEqual([
        "default-method-0", "default-method-1", "default-method-3",
        "default-method-4", "default-method-5", added.id,
      ].sort());

      vi.setSystemTime(new Date("2026-09-09T00:00:00.000Z"));
      const deviceB = await loadClient(new IDBFactory());
      await deviceB.seedDefaultData();
      expect(await deviceB.getPaymentMethod("default-method-0")).toMatchObject({
        name: "現金", sortOrder: 0, isActive: true, deletedAt: null,
      });
      expect(await deviceB.listOutbox()).toEqual([]);
      await deviceB.confirmSyncMigration(userId);
      expect(await deviceB.trySync(userId)).toBe("synced");

      // Use the actual server rows' versions, not simply visible labels.
      for (const row of stored) {
        expect(await deviceB.getPaymentMethod(row.id)).toMatchObject({
          id: row.id, name: row.name, sortOrder: row.sortOrder, isActive: row.isActive,
          createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
          deletedAt: row.deletedAt?.toISOString() ?? null,
        });
      }
      expect(await deviceB.getPaymentMethod("default-method-2")).toMatchObject({
        name: "PayPay", sortOrder: 2, isActive: true, deletedAt: null,
      });
      expect((await deviceB.listPaymentMethods()).map((method) => method.id))
        .toEqual(synchronized.filter((method) => method.isActive && !method.deletedAt).map((method) => method.id));
      expect(await deviceB.listOutbox()).toEqual([]);
      const bSnapshot = await deviceB.listPaymentMethods(true);
      const cursor = (await deviceB.getSyncState()).cursor;
      expect(cursor).not.toBeNull();

      // Re-seeding after a page revisit and repeated bidirectional sync must
      // neither reintroduce the defaults nor create method updates.
      await deviceB.seedDefaultData();
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceB.listPaymentMethods(true)).toEqual(bSnapshot);
      expect((await deviceB.getSyncState()).cursor).toBe(cursor);
      expect(await deviceB.listOutbox()).toEqual([]);
    } finally {
      fetchMock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("preserves a real offline default-method edit made before the first pull and converges after push", async () => {
    const fetchMock = mockSyncTransport();
    try {
      vi.setSystemTime(new Date("2026-09-08T00:00:00.000Z"));
      const deviceA = await loadClient(new IDBFactory());
      await deviceA.seedDefaultData();
      await deviceA.confirmSyncMigration(userId);
      await deviceA.renamePaymentMethod("default-method-0", "端末Aの現金");
      await deviceA.renamePaymentMethod("default-method-3", "端末Aのカード");
      expect(await deviceA.trySync(userId)).toBe("synced");

      vi.setSystemTime(new Date("2026-09-09T00:00:00.000Z"));
      const deviceB = await loadClient(new IDBFactory());
      await deviceB.seedDefaultData();
      const localEdit = await deviceB.renamePaymentMethod("default-method-0", "端末Bで編集");
      const waitingOutbox = await deviceB.listOutbox();
      expect(waitingOutbox).toEqual([expect.objectContaining({
        type: "PAYMENT_METHOD_UPSERT", entityId: localEdit.id,
        payload: expect.objectContaining({ name: localEdit.name, updatedAt: localEdit.updatedAt }),
      })]);

      // Exercise remote apply while an unsent local edit is still in the outbox,
      // using the real initial server response from the other device.
      const state = await deviceB.confirmSyncMigration(userId);
      const response = await pull(pullRequest());
      expect(response.status).toBe(200);
      const firstPull = parseSyncPullResponse(await response.json());
      expect(firstPull.hasMore).toBe(false);
      await deviceB.applyRemoteChanges(firstPull.changes, firstPull.nextCursor, state);

      expect(await deviceB.getPaymentMethod("default-method-0")).toMatchObject({
        name: localEdit.name, updatedAt: localEdit.updatedAt,
      });
      expect(await deviceB.listOutbox()).toEqual(waitingOutbox);
      expect(await deviceB.getPaymentMethod("default-method-3")).toMatchObject({ name: "端末Aのカード" });

      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceB.trySync(userId)).toBe("synced");
      const [serverMethod] = await database.select().from(tables.paymentMethods)
        .where(and(eq(tables.paymentMethods.userId, userId), eq(tables.paymentMethods.id, localEdit.id)));
      expect(serverMethod).toMatchObject({ name: localEdit.name, updatedAt: new Date(localEdit.updatedAt) });
      for (const device of [deviceA, deviceB]) {
        expect(await device.getPaymentMethod(localEdit.id)).toMatchObject({
          name: localEdit.name, updatedAt: localEdit.updatedAt,
        });
        expect(await device.listOutbox()).toEqual([]);
      }
    } finally {
      fetchMock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not let a later server-created default overwrite an earlier real offline method edit", async () => {
    const fetchMock = mockSyncTransport();
    try {
      vi.setSystemTime(new Date("2026-09-08T00:00:00.000Z"));
      const deviceB = await loadClient(new IDBFactory());
      await deviceB.seedDefaultData();
      const offlineEdit = await deviceB.renamePaymentMethod("default-method-0", "先にオフラインで改名");
      expect(await deviceB.listOutbox()).toEqual([expect.objectContaining({
        type: "PAYMENT_METHOD_UPSERT", entityId: offlineEdit.id,
      })]);

      // An unrelated payment on A first causes the server to create the
      // default method on demand, after B's legitimate offline edit.
      vi.setSystemTime(new Date("2026-09-09T00:00:00.000Z"));
      const deviceA = await loadClient(new IDBFactory());
      await deviceA.seedDefaultData();
      await deviceA.confirmSyncMigration(userId);
      const paidAt = new Date().toISOString();
      const payment: Payment = {
        id: "payment-using-default", amount: 1200, title: "先に同期する支払い",
        paymentMethodId: offlineEdit.id, groupId: null, categoryId: null, isSecret: false,
        paidAt, createdAt: paidAt, updatedAt: paidAt, deletedAt: null,
      };
      await deviceA.savePayment(payment);
      expect(await deviceA.trySync(userId)).toBe("synced");
      const [serverDefault] = await database.select().from(tables.paymentMethods)
        .where(and(eq(tables.paymentMethods.userId, userId), eq(tables.paymentMethods.id, offlineEdit.id)));
      expect(serverDefault).toMatchObject({ name: "現金", sortOrder: 0, isActive: true });

      await deviceB.confirmSyncMigration(userId);
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceB.trySync(userId)).toBe("synced");
      const [serverMethod] = await database.select().from(tables.paymentMethods)
        .where(and(eq(tables.paymentMethods.userId, userId), eq(tables.paymentMethods.id, offlineEdit.id)));
      expect(serverMethod).toMatchObject({ name: offlineEdit.name, updatedAt: new Date(offlineEdit.updatedAt) });
      for (const device of [deviceA, deviceB]) {
        expect(await device.getPaymentMethod(offlineEdit.id)).toMatchObject({
          name: offlineEdit.name, updatedAt: offlineEdit.updatedAt,
        });
        expect(await device.getPayment(payment.id)).toMatchObject({ paymentMethodId: offlineEdit.id, amount: 1200 });
        expect(await device.listOutbox()).toEqual([]);
      }
    } finally {
      fetchMock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("converges two independent IndexedDB clients through create, update, and delete conflicts", async () => {
    const deviceA = await loadClient(new IDBFactory());
    await deviceA.seedDefaultData();
    const deviceB = await loadClient(new IDBFactory());
    await deviceB.seedDefaultData();

    const method: PaymentMethod = {
      id: "two-client-method",
      name: "2クライアントカード",
      sortOrder: 0,
      isActive: true,
      createdAt: "2026-09-08T01:00:00.000Z",
      updatedAt: "2026-09-08T01:00:00.000Z",
      deletedAt: null,
    };
    const group: Group = {
      id: "two-client-group",
      name: "2クライアント旅行",
      status: "active",
      statusUpdatedAt: "2026-09-08T01:00:00.000Z",
      createdAt: "2026-09-08T01:00:00.000Z",
      updatedAt: "2026-09-08T01:00:00.000Z",
      deletedAt: null,
    };
    const category: Category = {
      id: "two-client-category",
      name: "交通費",
      isActive: true,
      createdAt: "2026-09-08T01:00:00.000Z",
      updatedAt: "2026-09-08T01:00:00.000Z",
      deletedAt: null,
    };
    const settingsUpdatedAt = new Date(Date.now() + 60_000).toISOString();
    const settings: UserSettings = {
      id: "local",
      currentGroupId: group.id,
      createdAt: "2026-09-08T01:00:00.000Z",
      updatedAt: settingsUpdatedAt,
    };
    const initialPayment: Payment = {
      id: "two-client-payment",
      amount: 1200,
      isSecret: true,
      paymentMethodId: method.id,
      title: "初回登録",
      groupId: group.id,
      categoryId: category.id,
      paidAt: "2026-09-08T01:00:00.000Z",
      createdAt: "2026-09-08T01:00:00.000Z",
      updatedAt: "2026-09-08T01:00:00.000Z",
      deletedAt: null,
    };
    const preset: PaymentPreset = {
      id: "two-client-preset",
      name: "2クライアント通勤",
      items: [{ id: "line", title: "行き", amount: 210, paymentMethodId: method.id, categoryId: category.id, groupId: group.id, isSecret: false }],
      isActive: true,
      statusUpdatedAt: "2026-09-08T01:00:00.000Z",
      createdAt: "2026-09-08T01:00:00.000Z",
      updatedAt: "2026-09-08T01:00:00.000Z",
      deletedAt: null,
    };
    const recurring: RecurringPayment = {
      id: "two-client-recurring",
      name: "2クライアント定期",
      amount: 500,
      amountType: "fixed",
      recordingMode: "confirm",
      paymentMethodId: method.id,
      groupId: null,
      categoryId: null,
      startDate: "2026-09-08",
      endDate: null,
      frequency: "weekly",
      schedule: { interval: 2, weekdays: [2, 4] },
      isActive: true,
      createdAt: "2026-09-08T01:00:00.000Z",
      updatedAt: "2026-09-08T01:00:00.000Z",
      deletedAt: null,
    };
    const recurringSkipId = "recurring-skip:two-client-recurring:2026-09-08";

    await deviceA.confirmSyncMigration(userId);
    await deviceB.confirmSyncMigration(userId);
    await deviceA.savePaymentMethod(method);
    await deviceA.saveGroup(group);
    await deviceA.saveCategory(category);
    await deviceA.saveSettings(settings);
    await deviceA.savePayment(initialPayment);
    await deviceA.savePaymentPreset(preset);
    await deviceA.saveRecurringPayment(recurring);
    await deviceA.setRecurringOccurrenceSkipped(recurring.id, "2026-09-08", true);

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof Request ? input.url : input.toString(),
        "http://localhost",
      );
      const request = new Request(url, init);
      if (url.pathname === "/api/sync/push") return post(request);
      if (url.pathname === "/api/sync/pull") return pull(request);
      throw new Error(`unexpected sync URL: ${url.pathname}`);
    });

    try {
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceB.trySync(userId)).toBe("synced");

      expect(await deviceB.getPayment(initialPayment.id)).toEqual(await deviceA.getPayment(initialPayment.id));
      expect((await deviceB.getPayment(initialPayment.id))?.isSecret).toBe(true);
      expect(await deviceB.getGroup(group.id)).toEqual(await deviceA.getGroup(group.id));
      expect(await deviceB.getPaymentPreset(preset.id)).toEqual(preset);
      expect(await deviceB.getRecurringPayment(recurring.id)).toEqual({ ...recurring, presetId: null });
      expect(await deviceB.getRecurringOccurrenceSkip(recurringSkipId)).toMatchObject({ isSkipped: true });
      expect(await deviceB.getCategory(category.id)).toEqual(category);
      expect(await deviceB.getPaymentMethod(method.id)).toEqual(await deviceA.getPaymentMethod(method.id));
      expect(await deviceB.getSettings()).toEqual(await deviceA.getSettings());
      expect(await deviceA.listOutbox()).toEqual([]);
      expect(await deviceB.listOutbox()).toEqual([]);

      // Archive the category independently from Group or Payment. Historical
      // payments retain their category IDs on both devices.
      const archivedCategory: Category = { ...category, isActive: false, updatedAt: "2026-09-08T01:03:00.000Z" };
      await deviceA.saveCategory(archivedCategory);
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceB.getCategory(category.id)).toEqual(archivedCategory);
      expect((await deviceB.getPayment(initialPayment.id))?.categoryId).toBe(category.id);

      await deviceA.setGroupStatus(group.id, "archived");
      expect(await deviceA.trySync(userId)).toBe("synced");

      // Device B was offline while the group was archived. It records a new
      // payment using its stale active group; the server must correct the
      // link and the push response must converge B without a retry.
      const offlineLinkedPayment: Payment = {
        id: "offline-linked-payment",
        amount: 900,
        isSecret: false,
        paymentMethodId: method.id,
        title: "旧端末の支払い",
        groupId: group.id,
        categoryId: null,
        paidAt: "2026-09-08T01:04:00.000Z",
        createdAt: "2026-09-08T01:04:00.000Z",
        updatedAt: "2026-09-08T01:04:00.000Z",
        deletedAt: null,
      };
      expect((await deviceB.getGroup(group.id))?.status).toBe("active");
      const archivedGroup = await deviceA.getGroup(group.id);
      if (!archivedGroup) throw new Error("device A group was not stored");
      const offlineGroup = await deviceB.getGroup(group.id);
      if (!offlineGroup) throw new Error("device B group was not stored");
      await deviceB.saveGroup({
        ...offlineGroup,
        name: "2クライアント旅行（旧端末）",
        updatedAt: new Date(Date.parse(archivedGroup.updatedAt) + 1000).toISOString(),
      });
      await deviceB.savePayment(offlineLinkedPayment);

      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceB.getGroup(group.id)).toMatchObject({
        name: "2クライアント旅行（旧端末）", status: "archived",
      });
      expect((await deviceB.getSettings())?.currentGroupId).toBeNull();
      expect((await deviceB.getPayment(initialPayment.id))?.groupId).toBe(group.id);
      expect((await deviceB.getPayment(offlineLinkedPayment.id))?.groupId).toBeNull();
      await deviceB.setGroupStatus(group.id, "active");
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceA.getGroup(group.id)).toMatchObject({
        name: "2クライアント旅行（旧端末）", status: "active",
      });
      expect((await deviceA.getSettings())?.currentGroupId).toBeNull();
      expect((await deviceA.getPayment(initialPayment.id))?.groupId).toBe(group.id);
      expect((await deviceA.getPayment(offlineLinkedPayment.id))?.groupId).toBeNull();

      const newerUpdate: Payment = {
        ...initialPayment,
        amount: 2400,
        updatedAt: "2026-09-08T01:02:00.000Z",
      };
      const olderUpdate: Payment = {
        ...initialPayment,
        amount: 1800,
        updatedAt: "2026-09-08T01:01:00.000Z",
      };
      await deviceA.savePayment(newerUpdate);
      await deviceB.savePayment(olderUpdate);
      expect((await deviceB.listOutbox()).find((entry) => entry.entityId === initialPayment.id)?.type).toBe("PAYMENT_UPSERT");

      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceB.trySync(userId)).toBe("synced");
      const synchronizedUpdate: Payment = {
        ...newerUpdate,
        recurringPaymentId: null,
        recurringOccurrenceDate: null,
        presetItemOrder: null,
      };
      expect(await deviceA.getPayment(initialPayment.id)).toEqual(synchronizedUpdate);
      expect(await deviceB.getPayment(initialPayment.id)).toEqual(synchronizedUpdate);
      expect(await deviceB.listOutbox()).toEqual([]);

      await deviceA.removePayment(initialPayment.id);
      const deletedPayment = await deviceA.getPayment(initialPayment.id);
      if (!deletedPayment) throw new Error("device A delete was not stored");
      expect((await deviceA.listOutbox()).find((entry) => entry.entityId === initialPayment.id)?.type).toBe("PAYMENT_DELETE");

      const staleUpdateAfterDelete: Payment = {
        ...newerUpdate,
        amount: 3600,
        updatedAt: new Date(Date.parse(deletedPayment.updatedAt) - 1000).toISOString(),
        deletedAt: null,
      };
      await deviceB.savePayment(staleUpdateAfterDelete);

      expect(await deviceA.trySync(userId)).toBe("synced");
      expect(await deviceB.trySync(userId)).toBe("synced");
      expect(await deviceA.getPayment(initialPayment.id)).toEqual(await deviceB.getPayment(initialPayment.id));
      expect((await deviceB.getPayment(initialPayment.id))?.deletedAt).toBe(deletedPayment.deletedAt);
      expect(await deviceA.listOutbox()).toEqual([]);
      expect(await deviceB.listOutbox()).toEqual([]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("syncs a real payment between trusted-proxy devices and rejects forged requests", async () => {
    const trustedUserId = "8ed64442-9980-43c3-9289-e509032b6d1c";
    const token = Buffer.alloc(48, 42).toString("base64url");
    const origin = "https://payments.example.com";
    const trustedHeaders = {
      "X-Payment-Manager-Proxy-Token": token,
      "X-Payment-Manager-Expected-User": trustedUserId,
      "Sec-Fetch-Site": "same-origin",
    };
    const deviceAPush = (headers: Record<string, string> = {}) => new Request(`${origin}/api/sync/push`, {
      method: "POST",
      headers: { ...trustedHeaders, Origin: origin, "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ operations: [
        {
          id: "trusted-method-operation", type: "PAYMENT_METHOD_UPSERT", entityId: "trusted-method", createdAt: timestamp,
          payload: { id: "trusted-method", name: "Tailnetカード", sortOrder: 0, isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
        },
        {
          id: "trusted-payment-operation", type: "PAYMENT_UPSERT", entityId: "trusted-payment", createdAt: timestamp,
          payload: { ...paymentPayload("trusted-payment", "trusted-method"), amount: 2750, title: "端末Aの支払い" },
        },
      ] }),
    });
    const deviceBPull = (headers: Record<string, string> = {}) => new Request(`${origin}/api/sync/pull`, {
      headers: { ...trustedHeaders, ...headers },
    });

    vi.stubEnv("AUTH_MODE", "trusted-proxy-single-user");
    vi.stubEnv("SINGLE_USER_ID", trustedUserId);
    vi.stubEnv("TRUSTED_PROXY_TOKEN", token);
    vi.stubEnv("TRUSTED_PROXY_ORIGIN", origin);
    try {
      await database.insert(tables.users).values({ id: trustedUserId, name: "Tailnet single user" }).onConflictDoNothing();
      const deviceAResponse = await post(deviceAPush());
      expect(deviceAResponse.status).toBe(200);
      expect((await deviceAResponse.json()).accepted).toEqual(["trusted-method-operation", "trusted-payment-operation"]);

      const deviceBResponse = await pull(deviceBPull());
      expect(deviceBResponse.status).toBe(200);
      const deviceBBody = (await deviceBResponse.json()) as { changes: Array<{ type: string; entityId: string; payload: { amount?: number; title?: string } }> };
      expect(deviceBBody.changes).toEqual([
        expect.objectContaining({ type: "PAYMENT_METHOD_UPSERT", entityId: "trusted-method" }),
        expect.objectContaining({ type: "PAYMENT_UPSERT", entityId: "trusted-payment", payload: expect.objectContaining({ amount: 2750, title: "端末Aの支払い" }) }),
      ]);

      const [persisted] = await database.select().from(tables.payments)
        .where(and(eq(tables.payments.userId, trustedUserId), eq(tables.payments.id, "trusted-payment")));
      expect(persisted).toMatchObject({ userId: trustedUserId, amount: 2750, title: "端末Aの支払い" });
      expect((await post(deviceAPush({ "X-Payment-Manager-Proxy-Token": "" }))).status).toBe(403);
      expect((await post(deviceAPush({ Origin: "https://evil.example" }))).status).toBe(403);
      expect((await post(deviceAPush({ "X-Payment-Manager-Expected-User": "another-user" }))).status).toBe(409);
      expect((await pull(deviceBPull({ "Sec-Fetch-Site": "cross-site" }))).status).toBe(403);
    } finally {
      await database.delete(tables.users).where(eq(tables.users.id, trustedUserId));
      vi.unstubAllEnvs();
    }
  });

  it("synchronizes two device cursors through update and delete conflicts", async () => {
    const initialMethod = {
      id: "operation-two-device-method",
      type: "PAYMENT_METHOD_UPSERT",
      entityId: "two-device-method",
      createdAt: timestamp,
      payload: { id: "two-device-method", name: "2デバイス用カード", sortOrder: 0, isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
    };
    const initial = {
      id: "operation-two-device-initial",
      type: "PAYMENT_UPSERT",
      entityId: "two-device-payment",
      createdAt: timestamp,
      payload: paymentPayload("two-device-payment", "two-device-method"),
    };
    expect((await post(request([initialMethod, initial]))).status).toBe(200);

    const deviceAPull = await pull(pullRequest());
    const deviceBPull = await pull(pullRequest());
    const deviceABody = (await deviceAPull.json()) as { changes: Array<{ entityId: string }>; nextCursor: string | null; hasMore: boolean };
    const deviceBBody = (await deviceBPull.json()) as { changes: Array<{ entityId: string }>; nextCursor: string | null; hasMore: boolean };
    expect(deviceAPull.status).toBe(200);
    expect(deviceBPull.status).toBe(200);
    expect(deviceABody.changes).toEqual([
      { type: "PAYMENT_METHOD_UPSERT", entityId: "two-device-method", payload: expect.any(Object) },
      { type: "PAYMENT_UPSERT", entityId: "two-device-payment", payload: expect.any(Object) },
    ]);
    expect(deviceBBody.nextCursor).toBe(deviceABody.nextCursor);

    const newerUpdate = {
      id: "operation-two-device-newer-update",
      type: "PAYMENT_UPSERT",
      entityId: "two-device-payment",
      createdAt: timestamp,
      payload: { ...paymentPayload("two-device-payment", "two-device-method"), amount: 2400, updatedAt: "2026-09-08T00:02:00.000Z" },
    };
    expect((await post(request([newerUpdate]))).status).toBe(200);

    const olderUpdate = {
      id: "operation-two-device-older-update",
      type: "PAYMENT_UPSERT",
      entityId: "two-device-payment",
      createdAt: timestamp,
      payload: { ...newerUpdate.payload, amount: 1800, updatedAt: "2026-09-08T00:01:00.000Z" },
    };
    const staleUpdateResponse = await post(request([olderUpdate]));
    const staleUpdateBody = (await staleUpdateResponse.json()) as { changes: Array<{ type: string; entityId: string; payload: { amount: number } }> };
    expect(staleUpdateResponse.status).toBe(200);
    expect(staleUpdateBody.changes).toEqual([{ type: "PAYMENT_UPSERT", entityId: "two-device-payment", payload: expect.objectContaining({ amount: 2400 }) }]);

    const deviceBUpdatePull = await pull(pullRequest(deviceBBody.nextCursor!));
    const deviceBUpdateBody = (await deviceBUpdatePull.json()) as { changes: Array<{ type: string; entityId: string; payload: { amount: number } }>; nextCursor: string | null };
    expect(deviceBUpdatePull.status).toBe(200);
    expect(deviceBUpdateBody.changes).toEqual([{ type: "PAYMENT_UPSERT", entityId: "two-device-payment", payload: expect.objectContaining({ amount: 2400 }) }]);

    const deleteOperation = {
      id: "operation-two-device-delete",
      type: "PAYMENT_DELETE",
      entityId: "two-device-payment",
      createdAt: timestamp,
      payload: { ...newerUpdate.payload, updatedAt: "2026-09-08T00:03:00.000Z", deletedAt: "2026-09-08T00:03:00.000Z" },
    };
    expect((await post(request([deleteOperation]))).status).toBe(200);

    const staleAfterDelete = {
      id: "operation-two-device-stale-after-delete",
      type: "PAYMENT_UPSERT",
      entityId: "two-device-payment",
      createdAt: timestamp,
      payload: { ...newerUpdate.payload, amount: 3600, updatedAt: "2026-09-08T00:02:30.000Z", deletedAt: null },
    };
    const staleAfterDeleteResponse = await post(request([staleAfterDelete]));
    const staleAfterDeleteBody = (await staleAfterDeleteResponse.json()) as { changes: Array<{ type: string; entityId: string; payload: { deletedAt: string | null } }> };
    expect(staleAfterDeleteResponse.status).toBe(200);
    expect(staleAfterDeleteBody.changes).toEqual([{ type: "PAYMENT_DELETE", entityId: "two-device-payment", payload: expect.objectContaining({ deletedAt: "2026-09-08T00:03:00.000Z" }) }]);

    const deviceBDeletePull = await pull(pullRequest(deviceBUpdateBody.nextCursor!));
    const deviceBDeleteBody = (await deviceBDeletePull.json()) as { changes: Array<{ type: string; entityId: string; payload: { deletedAt: string | null } }> };
    expect(deviceBDeletePull.status).toBe(200);
    expect(deviceBDeleteBody.changes).toEqual([{ type: "PAYMENT_DELETE", entityId: "two-device-payment", payload: expect.objectContaining({ deletedAt: "2026-09-08T00:03:00.000Z" }) }]);
  });

  it("keeps the newer server state when an older update arrives", async () => {
    const newer = {
      id: "operation-lww-newer",
      type: "GROUP_UPSERT",
      entityId: "lww-group",
      createdAt: timestamp,
      payload: {
        id: "lww-group",
        name: "新しい更新",
        status: "active",
        createdAt: timestamp,
        updatedAt: "2026-09-07T00:02:00.000Z",
        deletedAt: null,
      },
    };
    const older = {
      id: "operation-lww-older",
      type: "GROUP_UPSERT",
      entityId: "lww-group",
      createdAt: timestamp,
      payload: {
        ...newer.payload,
        name: "古い更新",
        updatedAt: "2026-09-07T00:01:00.000Z",
      },
    };

    expect((await post(request([newer]))).status).toBe(200);
    const staleResponse = await post(request([older]));
    expect(staleResponse.status).toBe(200);
    expect(await staleResponse.json()).toMatchObject({
      accepted: ["operation-lww-older"],
      changes: [{ type: "GROUP_UPSERT", entityId: "lww-group", payload: { name: "新しい更新" } }],
    });

    const [stored] = await database
      .select()
      .from(tables.groups)
      .where(and(eq(tables.groups.userId, userId), eq(tables.groups.id, "lww-group")));
    expect(stored).toMatchObject({ name: "新しい更新", updatedAt: new Date("2026-09-07T00:02:00.000Z") });
  });

  it("returns owned changes in a stable order and resumes after its cursor", async () => {
    const operations = [
      {
        id: "operation-pull-group",
        type: "GROUP_UPSERT",
        entityId: "pull-group",
        createdAt: timestamp,
        payload: { id: "pull-group", name: "Pull", status: "active", createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
      },
      {
        id: "operation-pull-method",
        type: "PAYMENT_METHOD_UPSERT",
        entityId: "pull-method",
        createdAt: timestamp,
        payload: { id: "pull-method", name: "Pullカード", sortOrder: 0, isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
      },
      {
        id: "operation-pull-payment",
        type: "PAYMENT_UPSERT",
        entityId: "pull-payment",
        createdAt: timestamp,
        payload: paymentPayload("pull-payment", "pull-method", "pull-group"),
      },
      {
        id: "operation-pull-settings",
        type: "SETTINGS_UPSERT",
        entityId: "local",
        createdAt: timestamp,
        payload: { id: "local", currentGroupId: "pull-group", createdAt: timestamp, updatedAt: timestamp },
      },
    ];

    expect((await post(request(operations))).status).toBe(200);

    const firstResponse = await pull(pullRequest());
    const firstBody = (await firstResponse.json()) as {
      changes: Array<{ type: string; entityId: string }>;
      nextCursor: string | null;
      hasMore: boolean;
    };
    expect(firstResponse.status).toBe(200);
    expect(firstBody.changes.map((change) => change.type)).toEqual([
      "GROUP_UPSERT",
      "PAYMENT_METHOD_UPSERT",
      "PAYMENT_UPSERT",
      "SETTINGS_UPSERT",
    ]);
    expect(firstBody.changes.map((change) => change.entityId)).toEqual([
      "pull-group",
      "pull-method",
      "pull-payment",
      "local",
    ]);
    expect(firstBody.nextCursor).toEqual(expect.any(String));
    expect(firstBody.hasMore).toBe(false);

    const lateOperation = {
      id: "operation-pull-late-payment",
      type: "PAYMENT_UPSERT",
      entityId: "pull-late-payment",
      createdAt: "2026-09-05T23:59:00.000Z",
      payload: {
        ...paymentPayload("pull-late-payment", "pull-method"),
        createdAt: "2026-09-05T23:59:00.000Z",
        updatedAt: "2026-09-05T23:59:00.000Z",
        paidAt: "2026-09-05T23:59:00.000Z",
      },
    };
    expect((await post(request([lateOperation]))).status).toBe(200);

    const secondResponse = await pull(pullRequest(firstBody.nextCursor!));
    const secondBody = (await secondResponse.json()) as {
      changes: Array<{ type: string; entityId: string }>;
      nextCursor: string | null;
      hasMore: boolean;
    };
    expect(secondResponse.status).toBe(200);
    expect(secondBody.changes).toEqual([{ type: "PAYMENT_UPSERT", entityId: "pull-late-payment", payload: expect.any(Object) }]);
    expect(secondBody.nextCursor).not.toBe(firstBody.nextCursor);
    expect(secondBody.hasMore).toBe(false);

    const thirdResponse = await pull(pullRequest(secondBody.nextCursor!));
    const thirdBody = (await thirdResponse.json()) as { changes: unknown[]; nextCursor: string | null; hasMore: boolean };
    expect(thirdResponse.status).toBe(200);
    expect(thirdBody.changes).toEqual([]);
    expect(thirdBody.nextCursor).toBe(secondBody.nextCursor);
    expect(thirdBody.hasMore).toBe(false);
  });

  it("rejects an invalid cursor before querying changes", async () => {
    const response = await pull(pullRequest("invalid-cursor"));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "sync-pull-failed" });
  });

  it("serializes same-user pushes before assigning sync versions", async () => {
    const lockSql = postgres(testDatabaseUrl!, { max: 1 });
    let releaseLock!: () => void;
    let signalLockReady!: () => void;
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const lockReady = new Promise<void>((resolve) => {
      signalLockReady = resolve;
    });

    const lockTransaction = lockSql.begin(async (transactionSql) => {
      await transactionSql`select pg_advisory_xact_lock(hashtextextended(${userId}, 0))`;
      signalLockReady();
      await lockReleased;
    });

    try {
      await lockReady;
      const operations = [
        {
          id: "operation-concurrent-group-a",
          type: "GROUP_UPSERT",
          entityId: "concurrent-group-a",
          createdAt: timestamp,
          payload: { id: "concurrent-group-a", name: "同時A", status: "active", createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
        },
        {
          id: "operation-concurrent-group-b",
          type: "GROUP_UPSERT",
          entityId: "concurrent-group-b",
          createdAt: timestamp,
          payload: { id: "concurrent-group-b", name: "同時B", status: "active", createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
        },
      ];
      const pushes = operations.map((operation) => post(request([operation])));
      const resultBeforeRelease = await Promise.race([
        Promise.all(pushes).then(() => "completed" as const),
        new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 100)),
      ]);
      expect(resultBeforeRelease).toBe("blocked");

      releaseLock();
      const responses = await Promise.all(pushes);
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      await lockTransaction;

      const response = await pull(pullRequest());
      const body = (await response.json()) as { changes: Array<{ entityId: string }> };
      expect(response.status).toBe(200);
      expect(body.changes).toEqual([
        expect.objectContaining({ entityId: "concurrent-group-a" }),
        expect.objectContaining({ entityId: "concurrent-group-b" }),
      ]);
    } finally {
      releaseLock();
      await lockTransaction.catch(() => undefined);
      await lockSql.end({ timeout: 1 });
    }
  });

  it("creates a missing Local First default method for a payment", async () => {
    const operation = {
      id: "operation-default-payment",
      type: "PAYMENT_UPSERT",
      entityId: "payment-default",
      createdAt: timestamp,
      payload: paymentPayload("payment-default", "default-method-0"),
    };

    const response = await post(request([operation]));
    expect(response.status).toBe(200);

    const [method] = await database
      .select()
      .from(tables.paymentMethods)
      .where(and(eq(tables.paymentMethods.userId, userId), eq(tables.paymentMethods.id, "default-method-0")));
    expect(method).toMatchObject({ userId, id: "default-method-0", name: "現金" });
  });

  it("rolls back earlier operations when a referenced entity is not owned", async () => {
    await database.insert(tables.users).values({ id: foreignUserId, email: `${foreignUserId}@example.test` });
    await database.insert(tables.paymentMethods).values({
      id: "foreign-method",
      userId: foreignUserId,
      name: "他人の方法",
      sortOrder: 0,
      isActive: true,
      createdAt: new Date(timestamp),
      updatedAt: new Date(timestamp),
      deletedAt: null,
    });

    const response = await post(request([
      {
        id: "operation-rollback-group",
        type: "GROUP_UPSERT",
        entityId: "rollback-group",
        createdAt: timestamp,
        payload: { id: "rollback-group", name: "ロールバック", status: "active", createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
      },
      {
        id: "operation-foreign-payment",
        type: "PAYMENT_UPSERT",
        entityId: "foreign-payment",
        createdAt: timestamp,
        payload: paymentPayload("foreign-payment", "foreign-method"),
      },
    ]));

    expect(response.status).toBe(422);
    const groups = await database
      .select()
      .from(tables.groups)
      .where(and(eq(tables.groups.userId, userId), eq(tables.groups.id, "rollback-group")));
    expect(groups).toEqual([]);
  });

  it("rejects another user's category reference and rolls back the whole push", async () => {
    await database.insert(tables.users).values({ id: foreignUserId, email: `${foreignUserId}@example.test` });
    await database.insert(tables.categories).values({
      id: "foreign-expense-category",
      userId: foreignUserId,
      name: "他人のカテゴリ",
      isActive: true,
      createdAt: new Date(timestamp),
      updatedAt: new Date(timestamp),
      deletedAt: null,
    });
    const response = await post(request([
      {
        id: "rollback-category-op",
        type: "CATEGORY_UPSERT",
        entityId: "should-rollback-category",
        createdAt: timestamp,
        payload: { id: "should-rollback-category", name: "保存されない", isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null },
      },
      {
        id: "foreign-category-payment-op",
        type: "PAYMENT_UPSERT",
        entityId: "foreign-category-payment",
        createdAt: timestamp,
        payload: { ...paymentPayload("foreign-category-payment", "default-method-0"), categoryId: "foreign-expense-category" },
      },
    ]));
    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("ownership-check-failed");
    const rows = await database.select().from(tables.categories)
      .where(and(eq(tables.categories.userId, userId), eq(tables.categories.id, "should-rollback-category")));
    expect(rows).toEqual([]);
    const payments = await database.select().from(tables.payments)
      .where(and(eq(tables.payments.userId, userId), eq(tables.payments.id, "foreign-category-payment")));
    expect(payments).toEqual([]);
  });

  it("stores logical deletes and remains idempotent on retry", async () => {
    const upsert = {
      id: "operation-idempotent-upsert",
      type: "PAYMENT_UPSERT",
      entityId: "payment-delete",
      createdAt: timestamp,
      payload: paymentPayload("payment-delete", "default-method-1"),
    };
    const deletion = {
      id: "operation-idempotent-delete",
      type: "PAYMENT_DELETE",
      entityId: "payment-delete",
      createdAt: timestamp,
      payload: { ...paymentPayload("payment-delete", "default-method-1"), deletedAt: "2026-09-06T00:01:00.000Z" },
    };

    expect((await post(request([upsert, deletion]))).status).toBe(200);
    expect((await post(request([deletion]))).status).toBe(200);

    const [payment] = await database
      .select()
      .from(tables.payments)
      .where(and(eq(tables.payments.userId, userId), eq(tables.payments.id, "payment-delete")));
    expect(payment?.deletedAt?.toISOString()).toBe("2026-09-06T00:01:00.000Z");
  });

  it("syncs recurring rules before referenced payments and preserves the occurrence tombstone", async () => {
    const rule = {
      id: "subscription-1", name: "サービス利用料", amount: 880, amountType: "fixed",
      paymentMethodId: "default-method-0", groupId: null, categoryId: null,
      startDate: "2026-09-01", endDate: null, frequency: "monthly", isActive: true,
      createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
    };
    const occurrenceDate = "2026-09-01";
    const linkedPayment = {
      ...paymentPayload("recurring-entry-1", "default-method-0"),
      amount: 880, recurringPaymentId: rule.id, recurringOccurrenceDate: occurrenceDate,
    };
    const push = (id: string, type: string, entityId: string, payload: unknown) => ({
      id, type, entityId, createdAt: timestamp, payload,
    });

    // Operations deliberately arrive out of dependency order.
    const created = await post(request([
      push("linked-payment-op", "PAYMENT_UPSERT", linkedPayment.id, linkedPayment),
      push("rule-op", "RECURRING_UPSERT", rule.id, rule),
    ]));
    expect(created.status).toBe(200);
    const [savedRule] = await database.select().from(tables.recurringPayments)
      .where(and(eq(tables.recurringPayments.userId, userId), eq(tables.recurringPayments.id, rule.id)));
    const [savedPayment] = await database.select().from(tables.payments)
      .where(and(eq(tables.payments.userId, userId), eq(tables.payments.id, linkedPayment.id)));
    expect(savedRule).toMatchObject({ id: rule.id, amountType: "fixed", frequency: "monthly", startDate: "2026-09-01" });
    expect(savedPayment).toMatchObject({ recurringPaymentId: rule.id, recurringOccurrenceDate: occurrenceDate });

    const pulled = await pull(pullRequest());
    const body = (await pulled.json()) as { changes: Array<{ type: string; entityId: string; payload: Record<string, unknown> }> };
    expect(pulled.status).toBe(200);
    expect(body.changes).toContainEqual(expect.objectContaining({
      type: "RECURRING_UPSERT", entityId: rule.id,
      payload: expect.objectContaining({ name: rule.name, startDate: rule.startDate, schedule: { interval: 1 } }),
    }));
    expect(body.changes).toContainEqual(expect.objectContaining({
      type: "PAYMENT_UPSERT", entityId: linkedPayment.id,
      payload: expect.objectContaining({ recurringPaymentId: rule.id, recurringOccurrenceDate: occurrenceDate }),
    }));

    const deletedAt = "2026-09-06T01:00:00.000Z";
    const deleted = await post(request([push("linked-payment-delete-op", "PAYMENT_DELETE", linkedPayment.id, {
      ...linkedPayment, updatedAt: deletedAt, deletedAt,
    })]));
    expect(deleted.status).toBe(200);

    // A late offline device must not unlink or resurrect a processed occurrence.
    const unlinked = await post(request([push("bad-unlink-op", "PAYMENT_UPSERT", linkedPayment.id, {
      ...linkedPayment, recurringPaymentId: null, recurringOccurrenceDate: null,
      updatedAt: "2026-09-06T02:00:00.000Z",
    })]));
    expect(unlinked.status).toBe(422);
    const revived = await post(request([push("bad-resurrection-op", "PAYMENT_UPSERT", linkedPayment.id, {
      ...linkedPayment, updatedAt: "2026-09-06T02:00:00.000Z",
    })]));
    expect(revived.status).toBe(200);
    const revivalBody = (await revived.json()) as { changes: Array<{ type: string }> };
    expect(revivalBody.changes[0]?.type).toBe("PAYMENT_DELETE");

    const [tombstone] = await database.select().from(tables.payments)
      .where(and(eq(tables.payments.userId, userId), eq(tables.payments.id, linkedPayment.id)));
    expect(tombstone.deletedAt?.toISOString()).toBe(deletedAt);
    expect(tombstone.recurringOccurrenceDate).toBe(occurrenceDate);
  });

  it("keeps an offline recurring tombstone when the scheduler created a newer payment", async () => {
    const ruleId = "offline-delete-subscription";
    const occurrenceDate = "2026-09-08";
    const occurrenceId = `recurring:${ruleId}:${occurrenceDate}`;
    const methodId = "default-method-0";
    const offlineCreatedAt = "2026-09-08T00:00:00.000Z";
    const offlineDeletedAt = "2026-09-08T00:05:00.000Z";
    const schedulerCreatedAt = "2026-09-08T12:00:00.000Z";
    const rule = {
      id: ruleId, name: "通信料金", amount: 1800, amountType: "fixed",
      paymentMethodId: methodId, groupId: null, categoryId: null,
      startDate: occurrenceDate, endDate: null, frequency: "monthly", isActive: true,
      createdAt: offlineCreatedAt, updatedAt: offlineCreatedAt, deletedAt: null,
    };
    const operation = (id: string, type: string, payload: unknown) => ({
      id, type, entityId: type.startsWith("RECURRING") ? ruleId : occurrenceId,
      createdAt: offlineCreatedAt, payload,
    });
    expect((await post(request([operation("offline-rule", "RECURRING_UPSERT", rule)]))).status).toBe(200);

    // Device A recorded and deleted the occurrence while offline. Device B
    // has not synced yet; meanwhile the scheduler generated the same ID.
    // Server creation is deliberately newer than the pending local delete.
    const offlinePayment = {
      ...paymentPayload(occurrenceId, methodId),
      amount: 1200, paidAt: offlineCreatedAt, createdAt: offlineCreatedAt,
      updatedAt: offlineCreatedAt, recurringPaymentId: ruleId, recurringOccurrenceDate: occurrenceDate,
    };
    const offlineUpsert = operation("offline-payment-upsert", "PAYMENT_UPSERT", offlinePayment);
    const offlineDelete = operation("offline-payment-delete", "PAYMENT_DELETE", {
      ...offlinePayment, updatedAt: offlineDeletedAt, deletedAt: offlineDeletedAt,
    });
    await database.insert(tables.payments).values({
      id: occurrenceId, userId, amount: 1800, paymentMethodId: methodId,
      title: "サーバーが生成した支払い", isSecret: false,
      groupId: null, categoryId: null, recurringPaymentId: ruleId,
      recurringOccurrenceDate: occurrenceDate,
      paidAt: new Date("2026-09-07T15:00:00.000Z"),
      createdAt: new Date(schedulerCreatedAt), updatedAt: new Date(schedulerCreatedAt),
      deletedAt: null,
    });

    const synced = await post(request([offlineUpsert, offlineDelete]));
    expect(synced.status).toBe(200);
    const syncBody = (await synced.json()) as {
      accepted: string[];
      changes: Array<{ type: string; entityId: string; payload: Record<string, unknown> }>;
    };
    expect(syncBody.accepted).toEqual([offlineUpsert.id, offlineDelete.id]);
    // A conflicting UPSERT earlier in this batch must not return the active
    // scheduler row after the DELETE has successfully won.
    expect(syncBody.changes).toEqual([{
      type: "PAYMENT_DELETE", entityId: occurrenceId,
      payload: expect.objectContaining({ deletedAt: offlineDeletedAt, recurringPaymentId: ruleId }),
    }]);

    const [tombstone] = await database.select().from(tables.payments)
      .where(and(eq(tables.payments.userId, userId), eq(tables.payments.id, occurrenceId)));
    expect(tombstone).toMatchObject({
      amount: 1800, title: "サーバーが生成した支払い",
      recurringPaymentId: ruleId, recurringOccurrenceDate: occurrenceDate,
    });
    expect(tombstone.deletedAt?.toISOString()).toBe(offlineDeletedAt);
    expect(tombstone.updatedAt.getTime()).toBeGreaterThanOrEqual(Date.parse(schedulerCreatedAt));

    // A second device must Pull the permanent deletion, not the scheduler's
    // temporarily active row. Retried stale creates must not revive it.
    const pulled = await pull(pullRequest());
    const pullBody = (await pulled.json()) as { changes: Array<{ type: string; entityId: string; payload: { deletedAt: string | null } }> };
    expect(pullBody.changes.find((change) => change.entityId === occurrenceId)).toMatchObject({
      type: "PAYMENT_DELETE", payload: { deletedAt: offlineDeletedAt },
    });
    const retry = await post(request([offlineUpsert, offlineDelete]));
    expect(retry.status).toBe(200);
    const [afterRetry] = await database.select().from(tables.payments)
      .where(and(eq(tables.payments.userId, userId), eq(tables.payments.id, occurrenceId)));
    expect(afterRetry.deletedAt?.toISOString()).toBe(offlineDeletedAt);
    expect(afterRetry.syncVersion).toBe(tombstone.syncVersion);
  });

  it("rejects another user's recurring rule and its linked payments", async () => {
    await database.insert(tables.users).values({ id: foreignUserId, email: `${foreignUserId}@example.test` });
    await database.insert(tables.paymentMethods).values({
      id: "foreign-subscription-method", userId: foreignUserId, name: "他人の方法",
      sortOrder: 0, isActive: true, createdAt: new Date(timestamp), updatedAt: new Date(timestamp), deletedAt: null,
    });
    await database.insert(tables.recurringPayments).values({
      id: "foreign-subscription", userId: foreignUserId, name: "他人の定期支払い",
      amount: 1500, amountType: "fixed", paymentMethodId: "foreign-subscription-method",
      groupId: null, categoryId: null, startDate: "2026-09-01", endDate: null,
      frequency: "monthly", isActive: true, createdAt: new Date(timestamp), updatedAt: new Date(timestamp), deletedAt: null,
    });
    const linked = {
      ...paymentPayload("foreign-subscription-attempt", "default-method-0"),
      recurringPaymentId: "foreign-subscription", recurringOccurrenceDate: "2026-09-01",
    };
    const response = await post(request([{
      id: "foreign-subscription-payment-op", type: "PAYMENT_UPSERT", entityId: linked.id,
      createdAt: timestamp, payload: linked,
    }]));
    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("ownership-check-failed");
    const rows = await database.select().from(tables.payments)
      .where(and(eq(tables.payments.userId, userId), eq(tables.payments.id, linked.id)));
    expect(rows).toEqual([]);
  });
});
