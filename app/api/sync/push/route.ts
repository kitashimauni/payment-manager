import { and, eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { resolveSyncPrincipal } from "@/server/sync/principal";
import { defaultPaymentMethodName } from "@/lib/default-payment-methods";
import { db } from "@/server/db/client";
import {
  categories,
  groups,
  payments,
  paymentMethods,
  paymentPresets,
  recurringOccurrenceSkips,
  recurringPayments,
  userSettings,
  users,
} from "@/server/db/schema";
import {
  parsePushRequest,
  PushValidationError,
  type CategoryPushPayload,
  type GroupPushPayload,
  type PaymentMethodPushPayload,
  type PaymentPushPayload,
  type PresetPushPayload,
  type PushOperation,
  type RecurrencePushPayload,
  type RecurringSkipPushPayload,
  type SettingsPushPayload,
} from "@/server/sync/push";
import type { PullChange } from "@/server/sync/pull";
import { recurringOccurrenceSkipId, recurringPaymentId } from "@/lib/recurring";

class PushRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushRejectedError";
  }
}

function date(value: string) {
  return new Date(value);
}

function nextSyncVersion() {
  return sql`nextval('sync_change_version_seq')`;
}

function groupChange(row: typeof groups.$inferSelect): PullChange {
  return {
    type: row.deletedAt ? "GROUP_DELETE" : "GROUP_UPSERT",
    entityId: row.id,
    payload: {
      id: row.id,
      name: row.name,
      status: row.status,
      statusUpdatedAt: row.statusUpdatedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      deletedAt: row.deletedAt?.toISOString() ?? null,
    },
  };
}

function categoryChange(row: typeof categories.$inferSelect): PullChange {
  return {
    type: row.deletedAt ? "CATEGORY_DELETE" : "CATEGORY_UPSERT",
    entityId: row.id,
    payload: {
      id: row.id,
      name: row.name,
      isActive: row.isActive,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      deletedAt: row.deletedAt?.toISOString() ?? null,
    },
  };
}

function recurringChange(row: typeof recurringPayments.$inferSelect): PullChange {
  return {
    type: row.deletedAt ? "RECURRING_DELETE" : "RECURRING_UPSERT",
    entityId: row.id,
    payload: {
      id: row.id,
      name: row.name,
      amount: row.amount,
      amountType: row.amountType,
      recordingMode: row.recordingMode,
      ...(row.presetId === null ? {} : { presetId: row.presetId }),
      paymentMethodId: row.paymentMethodId,
      groupId: row.groupId,
      categoryId: row.categoryId,
      startDate: row.startDate,
      endDate: row.endDate,
      frequency: row.frequency,
      schedule: row.schedule ?? { interval: 1 },
      isActive: row.isActive,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      deletedAt: row.deletedAt?.toISOString() ?? null,
    },
  };
}

function recurringSkipChange(row: typeof recurringOccurrenceSkips.$inferSelect): PullChange {
  return {
    type: "RECURRING_SKIP_UPSERT",
    entityId: row.id,
    payload: {
      id: row.id,
      recurringPaymentId: row.recurringPaymentId,
      occurrenceDate: row.occurrenceDate,
      isSkipped: row.isSkipped,
      ...(row.recordedPaymentIds === null ? {} : { recordedPaymentIds: row.recordedPaymentIds }),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      deletedAt: row.deletedAt?.toISOString() ?? null,
    },
  };
}

function presetChange(row: typeof paymentPresets.$inferSelect): PullChange {
  return {
    type: row.deletedAt ? "PRESET_DELETE" : "PRESET_UPSERT",
    entityId: row.id,
    payload: {
      id: row.id,
      name: row.name,
      items: row.items,
      isActive: row.isActive,
      statusUpdatedAt: row.statusUpdatedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      deletedAt: row.deletedAt?.toISOString() ?? null,
    },
  };
}

function paymentMethodChange(row: typeof paymentMethods.$inferSelect): PullChange {
  return {
    type: "PAYMENT_METHOD_UPSERT",
    entityId: row.id,
    payload: {
      id: row.id,
      name: row.name,
      sortOrder: row.sortOrder,
      isActive: row.isActive,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      deletedAt: row.deletedAt?.toISOString() ?? null,
    },
  };
}

function paymentChange(row: typeof payments.$inferSelect): PullChange {
  return {
    type: row.deletedAt ? "PAYMENT_DELETE" : "PAYMENT_UPSERT",
    entityId: row.id,
    payload: {
      id: row.id,
      amount: row.amount,
      paymentMethodId: row.paymentMethodId,
      title: row.title,
      isSecret: row.isSecret,
      groupId: row.groupId,
      categoryId: row.categoryId,
      recurringPaymentId: row.recurringPaymentId,
      recurringOccurrenceDate: row.recurringOccurrenceDate,
      presetItemOrder: row.presetItemOrder,
      paidAt: row.paidAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      deletedAt: row.deletedAt?.toISOString() ?? null,
    },
  };
}

function settingsChange(row: typeof userSettings.$inferSelect): PullChange {
  return {
    type: "SETTINGS_UPSERT",
    entityId: "local",
    payload: {
      id: "local",
      currentGroupId: row.currentGroupId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    },
  };
}

function orderedOperations(operations: PushOperation[]) {
  const order = [
    "GROUP_UPSERT",
    "GROUP_DELETE",
    "CATEGORY_UPSERT",
    "CATEGORY_DELETE",
    "PAYMENT_METHOD_UPSERT",
    "PRESET_UPSERT",
    "PRESET_DELETE",
    "RECURRING_UPSERT",
    "RECURRING_DELETE",
    "RECURRING_SKIP_UPSERT",
    "PAYMENT_UPSERT",
    "PAYMENT_DELETE",
    "SETTINGS_UPSERT",
  ] as const;
  return order.flatMap((type) => operations.filter((operation) => operation.type === type));
}

export async function POST(request: Request) {
  const database = db;
  if (!database) {
    return NextResponse.json(
      { accepted: [], reason: "server-sync-not-configured" },
      { status: 503 },
    );
  }

  const principal = await resolveSyncPrincipal(request, true);
  if (!principal.ok) {
    return NextResponse.json(
      { accepted: [], reason: principal.reason },
      { status: principal.status },
    );
  }
  const userId = principal.principal.userId;

  let parsed: ReturnType<typeof parsePushRequest>;
  try {
    parsed = parsePushRequest(await request.json());
  } catch (error) {
    const message = error instanceof PushValidationError ? error.message : "request body must be valid JSON";
    return NextResponse.json({ accepted: [], error: "invalid-payload", message }, { status: 400 });
  }

  const staleChanges: PullChange[] = [];

  try {
    await database.transaction(async (transaction) => {
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userId}, 0))`);

      const [user] = await transaction
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      if (!user) {
        throw new PushRejectedError("authenticated user does not exist");
      }

      const assertGroupOwned = async (groupId: string) => {
        const [group] = await transaction
          .select({ status: groups.status, deletedAt: groups.deletedAt })
          .from(groups)
          .where(and(eq(groups.userId, userId), eq(groups.id, groupId)))
          .limit(1);
        if (!group) throw new PushRejectedError("group is not owned by the authenticated user");
        return group;
      };

      const assertCategoryOwned = async (categoryId: string) => {
        const [category] = await transaction
          .select({ id: categories.id })
          .from(categories)
          .where(and(eq(categories.userId, userId), eq(categories.id, categoryId)))
          .limit(1);
        if (!category) throw new PushRejectedError("category is not owned by the authenticated user");
      };

      const assertRecurringOwned = async (recurringId: string) => {
        const [rule] = await transaction
          .select({ id: recurringPayments.id })
          .from(recurringPayments)
          .where(and(eq(recurringPayments.userId, userId), eq(recurringPayments.id, recurringId)))
          .limit(1);
        if (!rule) throw new PushRejectedError("recurring rule is not owned by the authenticated user");
      };

      const assertPaymentMethodOwned = async (paymentMethodId: string) => {
        let [method] = await transaction
          .select({ id: paymentMethods.id })
          .from(paymentMethods)
          .where(and(eq(paymentMethods.userId, userId), eq(paymentMethods.id, paymentMethodId)))
          .limit(1);

        if (!method) {
          const defaultName = defaultPaymentMethodName(paymentMethodId);
          if (defaultName) {
            // A reference can materialize a default before its first real
            // edit arrives from an offline device. Do not version that
            // implicit baseline with the (possibly much later) server clock.
            const timestamp = new Date(0);
            await transaction
              .insert(paymentMethods)
              .values({
                id: paymentMethodId,
                userId,
                name: defaultName,
                sortOrder: Number(paymentMethodId.slice("default-method-".length)),
                isActive: true,
                createdAt: timestamp,
                updatedAt: timestamp,
                deletedAt: null,
              })
              .onConflictDoNothing({ target: [paymentMethods.userId, paymentMethods.id] });
            [method] = await transaction
              .select({ id: paymentMethods.id })
              .from(paymentMethods)
              .where(and(eq(paymentMethods.userId, userId), eq(paymentMethods.id, paymentMethodId)))
              .limit(1);
          }
        }

        if (!method) throw new PushRejectedError("payment method is not owned by the authenticated user");
      };

      const saveGroup = async (payload: GroupPushPayload, operationType: "GROUP_UPSERT" | "GROUP_DELETE") => {
        const [current] = await transaction
          .select()
          .from(groups)
          .where(and(eq(groups.userId, userId), eq(groups.id, payload.id)))
          .limit(1);

        if (!current) {
          const statusUpdatedAt = date(payload.statusUpdatedAt ?? payload.updatedAt);
          await transaction.insert(groups).values({
            id: payload.id,
            userId,
            name: payload.name,
            status: payload.status,
            statusUpdatedAt,
            createdAt: date(payload.createdAt),
            updatedAt: date(payload.updatedAt),
            deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
          });
          if (payload.status === "archived" || payload.deletedAt !== null) {
            await clearSelectedGroup(payload.id, date(payload.updatedAt));
          }
          if (payload.deletedAt !== null) {
            await clearPresetGroupReferences(payload.id, date(payload.updatedAt));
          }
          return;
        }

        const nameTimestamp = date(payload.updatedAt);
        // A pre-status-version client cannot distinguish a rename from a
        // restore. Treat it as name-only, but preserve a legacy archive and
        // deletion so an outbox entry created before this schema is not lost.
        const legacyArchive = payload.status === "archived" && current.status === "active";
        const statusTimestamp = payload.statusUpdatedAt !== undefined
          ? date(payload.statusUpdatedAt)
          : operationType === "GROUP_DELETE" || legacyArchive ? nameTimestamp : null;
        const incomingDeletedAt = payload.deletedAt === null ? null : date(payload.deletedAt);

        const nameWins = nameTimestamp.getTime() >= current.updatedAt.getTime();
        const statusWins = statusTimestamp !== null && statusTimestamp.getTime() >= current.statusUpdatedAt.getTime();

        const nextName = nameWins ? payload.name : current.name;
        const nextStatus = statusWins ? payload.status : current.status;
        const nextStatusUpdatedAt = statusWins && statusTimestamp !== null ? statusTimestamp : current.statusUpdatedAt;
        const nextDeletedAt = statusWins ? incomingDeletedAt : current.deletedAt;
        const nextUpdatedAt = new Date(Math.max(
          current.updatedAt.getTime(),
          nameTimestamp.getTime(),
          statusTimestamp?.getTime() ?? 0,
        ));

        const changed = nextName !== current.name ||
          nextStatus !== current.status ||
          nextStatusUpdatedAt.getTime() !== current.statusUpdatedAt.getTime() ||
          (nextDeletedAt?.getTime() ?? null) !== (current.deletedAt?.getTime() ?? null) ||
          nextUpdatedAt.getTime() !== current.updatedAt.getTime();

        if (changed) {
          await transaction.update(groups)
            .set({
              name: nextName,
              status: nextStatus,
              statusUpdatedAt: nextStatusUpdatedAt,
              updatedAt: nextUpdatedAt,
              deletedAt: nextDeletedAt,
              syncVersion: nextSyncVersion(),
            })
            .where(and(eq(groups.userId, userId), eq(groups.id, payload.id)));
        }

        const effective = await transaction
          .select()
          .from(groups)
          .where(and(eq(groups.userId, userId), eq(groups.id, payload.id)))
          .limit(1)
          .then((rows) => rows[0]);
        if (!effective) throw new Error("group conflict row disappeared");

        // The archiving device may not know another device selected this group.
        if (effective.status === "archived" || effective.deletedAt !== null) {
          await clearSelectedGroup(effective.id, effective.updatedAt);
        }
        if (effective.deletedAt !== null) {
          await clearPresetGroupReferences(effective.id, effective.updatedAt);
        }

        const lostValues = payload.name !== effective.name ||
          payload.status !== effective.status ||
          (incomingDeletedAt?.getTime() ?? null) !== (effective.deletedAt?.getTime() ?? null) ||
          nameTimestamp.getTime() !== effective.updatedAt.getTime() ||
          (payload.statusUpdatedAt !== undefined &&
            date(payload.statusUpdatedAt).getTime() !== effective.statusUpdatedAt.getTime());
        if (lostValues) {
          if (!changed) {
            // The merge changed nothing, but the pusher still needs a durable
            // Pull record if applying the Push response fails.
            await transaction.update(groups)
              .set({ syncVersion: nextSyncVersion() })
              .where(and(eq(groups.userId, userId), eq(groups.id, payload.id)));
          }
          staleChanges.push(groupChange(effective));
        }
      };

      const clearSelectedGroup = async (groupId: string, updatedAt: Date) => {
        await transaction.update(userSettings)
          .set({
            currentGroupId: null,
            updatedAt: sql`greatest(${userSettings.updatedAt}, ${updatedAt.toISOString()}::timestamptz)`,
            syncVersion: nextSyncVersion(),
          })
          .where(and(eq(userSettings.userId, userId), eq(userSettings.currentGroupId, groupId)));
      };

      const clearPresetGroupReferences = async (groupId: string, updatedAt: Date) => {
        const rows = await transaction
          .select()
          .from(paymentPresets)
          .where(eq(paymentPresets.userId, userId));
        for (const preset of rows) {
          if (!preset.items.some((item) => item.groupId === groupId)) continue;
          const [updated] = await transaction.update(paymentPresets)
            .set({
              items: preset.items.map((item) => item.groupId === groupId ? { ...item, groupId: null } : item),
              updatedAt: new Date(Math.max(preset.updatedAt.getTime(), updatedAt.getTime())),
              syncVersion: nextSyncVersion(),
            })
            .where(and(eq(paymentPresets.userId, userId), eq(paymentPresets.id, preset.id)))
            .returning();
          if (updated) staleChanges.push(presetChange(updated));
        }
      };

      const savePaymentMethod = async (payload: PaymentMethodPushPayload) => {
        const saved = await transaction
          .insert(paymentMethods)
          .values({
            id: payload.id,
            userId,
            name: payload.name,
            sortOrder: payload.sortOrder,
            isActive: payload.isActive,
            createdAt: date(payload.createdAt),
            updatedAt: date(payload.updatedAt),
            deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
          })
          .onConflictDoUpdate({
            target: [paymentMethods.userId, paymentMethods.id],
            where: sql`${paymentMethods.updatedAt} <= excluded.updated_at`,
            set: {
              name: payload.name,
              sortOrder: payload.sortOrder,
              isActive: payload.isActive,
              updatedAt: date(payload.updatedAt),
              deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
              syncVersion: nextSyncVersion(),
            },
          })
          .returning({ id: paymentMethods.id });
        if (saved.length === 0) {
          const [current] = await transaction
            .select()
            .from(paymentMethods)
            .where(and(eq(paymentMethods.userId, userId), eq(paymentMethods.id, payload.id)))
            .limit(1);
          if (!current) throw new Error("payment method conflict row disappeared");
          staleChanges.push(paymentMethodChange(current));
        }
      };

      const saveCategory = async (payload: CategoryPushPayload) => {
        const saved = await transaction
          .insert(categories)
          .values({
            id: payload.id,
            userId,
            name: payload.name,
            isActive: payload.isActive,
            createdAt: date(payload.createdAt),
            updatedAt: date(payload.updatedAt),
            deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
          })
          .onConflictDoUpdate({
            target: [categories.userId, categories.id],
            where: sql`${categories.updatedAt} <= excluded.updated_at`,
            set: {
              name: payload.name,
              isActive: payload.isActive,
              updatedAt: date(payload.updatedAt),
              deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
              syncVersion: nextSyncVersion(),
            },
          })
          .returning({ id: categories.id });
        if (saved.length === 0) {
          const [current] = await transaction
            .select()
            .from(categories)
            .where(and(eq(categories.userId, userId), eq(categories.id, payload.id)))
            .limit(1);
          if (!current) throw new Error("category conflict row disappeared");
          staleChanges.push(categoryChange(current));
        }
      };

      const savePreset = async (payload: PresetPushPayload) => {
        const items = [];
        for (const item of payload.items) {
          await assertPaymentMethodOwned(item.paymentMethodId);
          let groupId = item.groupId;
          if (groupId !== null) {
            const group = await assertGroupOwned(groupId);
            // Deleted groups must not remain referenced by exported presets.
            if (group.deletedAt !== null) groupId = null;
          }
          if (item.categoryId !== null) await assertCategoryOwned(item.categoryId);
          items.push({ ...item, groupId });
        }
        const groupCorrected = (candidate: PresetPushPayload["items"]) =>
          candidate.some((item, index) => item.groupId !== payload.items[index]?.groupId);
        const [current] = await transaction
          .select()
          .from(paymentPresets)
          .where(and(eq(paymentPresets.userId, userId), eq(paymentPresets.id, payload.id)))
          .limit(1);

        if (!current) {
          const [inserted] = await transaction.insert(paymentPresets).values({
            id: payload.id,
            userId,
            name: payload.name,
            items,
            isActive: payload.isActive,
            statusUpdatedAt: date(payload.statusUpdatedAt ?? payload.updatedAt),
            createdAt: date(payload.createdAt),
            updatedAt: date(payload.updatedAt),
            deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
          }).returning();
          if (groupCorrected(items)) staleChanges.push(presetChange(inserted));
          return;
        }

        const nameTimestamp = date(payload.updatedAt);
        const statusTimestamp = date(payload.statusUpdatedAt ?? payload.updatedAt);
        const incomingDeletedAt = payload.deletedAt === null ? null : date(payload.deletedAt);
        const nameWins = nameTimestamp.getTime() >= current.updatedAt.getTime();
        const statusWins = statusTimestamp.getTime() >= current.statusUpdatedAt.getTime();
        const nextName = nameWins ? payload.name : current.name;
        const nextItems = nameWins ? items : current.items;
        const nextIsActive = statusWins ? payload.isActive : current.isActive;
        const nextDeletedAt = statusWins ? incomingDeletedAt : current.deletedAt;
        const nextStatusUpdatedAt = statusWins ? statusTimestamp : current.statusUpdatedAt;
        const nextUpdatedAt = new Date(Math.max(
          current.updatedAt.getTime(),
          nameTimestamp.getTime(),
          statusTimestamp.getTime(),
        ));
        const changed = nextName !== current.name ||
          JSON.stringify(nextItems) !== JSON.stringify(current.items) ||
          nextIsActive !== current.isActive ||
          nextDeletedAt?.getTime() !== current.deletedAt?.getTime() ||
          nextStatusUpdatedAt.getTime() !== current.statusUpdatedAt.getTime() ||
          nextUpdatedAt.getTime() !== current.updatedAt.getTime();
        const effective = changed
          ? (await transaction.update(paymentPresets)
            .set({
              name: nextName,
              items: nextItems,
              isActive: nextIsActive,
              statusUpdatedAt: nextStatusUpdatedAt,
              updatedAt: nextUpdatedAt,
              deletedAt: nextDeletedAt,
              syncVersion: nextSyncVersion(),
            })
            .where(and(eq(paymentPresets.userId, userId), eq(paymentPresets.id, payload.id)))
            .returning())[0]
          : current;
        if (!effective) throw new Error("payment preset conflict row disappeared");

        const lostValues = payload.name !== effective.name ||
          JSON.stringify(items) !== JSON.stringify(effective.items) ||
          payload.isActive !== effective.isActive ||
          incomingDeletedAt?.getTime() !== effective.deletedAt?.getTime() ||
          nameTimestamp.getTime() !== effective.updatedAt.getTime() ||
          statusTimestamp.getTime() !== effective.statusUpdatedAt.getTime();
        if (lostValues) {
          if (!changed) {
            await transaction.update(paymentPresets)
              .set({ syncVersion: nextSyncVersion() })
              .where(and(eq(paymentPresets.userId, userId), eq(paymentPresets.id, payload.id)));
          }
          staleChanges.push(presetChange(effective));
        }
      };

      const saveRecurring = async (payload: RecurrencePushPayload) => {
        await assertPaymentMethodOwned(payload.paymentMethodId);
        const [existing] = await transaction.select().from(recurringPayments)
          .where(and(eq(recurringPayments.userId, userId), eq(recurringPayments.id, payload.id))).limit(1);

        let groupId = payload.groupId;
        if (groupId !== null) {
          const group = await assertGroupOwned(groupId);
          // Existing rules keep their historical group even after archiving;
          // a new or re-pointed rule must use an active group.
          const keepsHistoricalGroup = existing?.groupId === groupId;
          if ((group.status !== "active" || group.deletedAt !== null) && !keepsHistoricalGroup) {
            groupId = null;
          }
        }
        if (payload.categoryId !== null) await assertCategoryOwned(payload.categoryId);
        const recordingMode = payload.recordingMode ?? (
          payload.amountType === "variable" ? "confirm" : existing?.recordingMode ?? "automatic"
        );
        // Legacy clients omit schedule on rename/pause. Only carry it over
        // for the same frequency, since weekdays and month days are exclusive.
        const schedule = payload.schedule ?? (existing?.frequency === payload.frequency ? existing.schedule : null);
        const presetId = payload.presetId === undefined ? existing?.presetId ?? null : payload.presetId;
        if (presetId && recordingMode !== "confirm") throw new PushRejectedError("preset rules require confirmation");
        if (presetId) {
          const [preset] = await transaction.select({ id: paymentPresets.id }).from(paymentPresets)
            .where(and(eq(paymentPresets.userId, userId), eq(paymentPresets.id, presetId))).limit(1);
          if (!preset) throw new PushRejectedError("preset is not owned by the authenticated user");
        }
        const saved = await transaction
          .insert(recurringPayments)
          .values({
            id: payload.id,
            userId,
            name: payload.name,
            amount: payload.amount,
            amountType: payload.amountType,
            recordingMode,
            presetId,
            paymentMethodId: payload.paymentMethodId,
            groupId,
            categoryId: payload.categoryId,
            startDate: payload.startDate,
            endDate: payload.endDate,
            frequency: payload.frequency,
            schedule,
            isActive: payload.isActive,
            createdAt: date(payload.createdAt),
            updatedAt: date(payload.updatedAt),
            deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
          })
          .onConflictDoUpdate({
            target: [recurringPayments.userId, recurringPayments.id],
            where: sql`${recurringPayments.updatedAt} <= excluded.updated_at`,
            set: {
              name: payload.name,
              amount: payload.amount,
              amountType: payload.amountType,
              recordingMode,
              presetId,
              paymentMethodId: payload.paymentMethodId,
              groupId,
              categoryId: payload.categoryId,
              startDate: payload.startDate,
              endDate: payload.endDate,
              frequency: payload.frequency,
              schedule,
              isActive: payload.isActive,
              updatedAt: date(payload.updatedAt),
              deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
              syncVersion: nextSyncVersion(),
            },
          })
          .returning();
        if (saved.length === 0) {
          const [current] = await transaction
            .select()
            .from(recurringPayments)
            .where(and(eq(recurringPayments.userId, userId), eq(recurringPayments.id, payload.id)))
            .limit(1);
          if (!current) throw new Error("recurring rule conflict row disappeared");
          staleChanges.push(recurringChange(current));
        } else if (saved[0].groupId !== payload.groupId || (payload.schedule === undefined && schedule !== null)) {
          staleChanges.push(recurringChange(saved[0]));
        }
      };

      const saveRecurringSkip = async (payload: RecurringSkipPushPayload) => {
        const [rule] = await transaction.select({ id: recurringPayments.id }).from(recurringPayments)
          .where(and(eq(recurringPayments.userId, userId), eq(recurringPayments.id, payload.recurringPaymentId))).limit(1);
        if (!rule) throw new PushRejectedError("recurring rule is not available");
        const ids = payload.recordedPaymentIds ?? null;
        if (ids?.some((id) => !id.startsWith(`preset:scheduled-${payload.recurringPaymentId}-${payload.occurrenceDate}:`))) {
          throw new PushRejectedError("recorded payment IDs do not belong to this occurrence");
        }
        const [current] = await transaction.select().from(recurringOccurrenceSkips)
          .where(and(eq(recurringOccurrenceSkips.userId, userId), eq(recurringOccurrenceSkips.id, payload.id))).limit(1);
        const existingPayments = await transaction.select({ id: payments.id }).from(payments)
          .where(and(eq(payments.userId, userId), eq(payments.recurringPaymentId, payload.recurringPaymentId),
            eq(payments.recurringOccurrenceDate, payload.occurrenceDate)));
        // First processed claim wins across offline devices; a late run may not
        // replace an earlier skip or the line-set of an earlier preset run.
        const competing = ids && (current?.isSkipped || existingPayments.some((row) => !ids.includes(row.id)));
        if (current?.recordedPaymentIds?.length || competing) {
          if (current) staleChanges.push(recurringSkipChange(current));
          return;
        }
        const isSkipped = payload.isSkipped && existingPayments.length === 0;
        const saved = await transaction.insert(recurringOccurrenceSkips)
          .values({
            id: payload.id, userId,
            recurringPaymentId: payload.recurringPaymentId, occurrenceDate: payload.occurrenceDate,
            isSkipped, recordedPaymentIds: ids,
            createdAt: date(payload.createdAt), updatedAt: date(payload.updatedAt),
            deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
          })
          .onConflictDoUpdate({
            target: [recurringOccurrenceSkips.userId, recurringOccurrenceSkips.id],
            // A first confirmed run is a durable claim, not an LWW edit to
            // the earlier unskip toggle. Device clocks may differ.
            ...(ids ? {} : { where: sql`${recurringOccurrenceSkips.updatedAt} <= excluded.updated_at` }),
            set: {
              isSkipped, recordedPaymentIds: ids,
              updatedAt: date(payload.updatedAt),
              deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
              syncVersion: nextSyncVersion(),
            },
          }).returning();
        if (!saved.length) {
          const [latest] = await transaction.select().from(recurringOccurrenceSkips)
            .where(and(eq(recurringOccurrenceSkips.userId, userId), eq(recurringOccurrenceSkips.id, payload.id))).limit(1);
          if (latest) staleChanges.push(recurringSkipChange(latest));
        } else if (saved[0].isSkipped !== payload.isSkipped) staleChanges.push(recurringSkipChange(saved[0]));
      };

      const clearOccurrenceSkip = async (ruleId: string, occurrenceDate: string, at: Date) => {
        const skipId = recurringOccurrenceSkipId(ruleId, occurrenceDate);
        const [row] = await transaction
          .select()
          .from(recurringOccurrenceSkips)
          .where(and(eq(recurringOccurrenceSkips.userId, userId), eq(recurringOccurrenceSkips.id, skipId)))
          .limit(1);
        if (!row?.isSkipped || row.recordedPaymentIds?.length) return;
        const [updated] = await transaction.update(recurringOccurrenceSkips)
          .set({
            isSkipped: false,
            updatedAt: new Date(Math.max(row.updatedAt.getTime(), at.getTime())),
            syncVersion: nextSyncVersion(),
          })
          .where(and(eq(recurringOccurrenceSkips.userId, userId), eq(recurringOccurrenceSkips.id, skipId)))
          .returning();
        if (updated) staleChanges.push(recurringSkipChange(updated));
      };

      const savePayment = async (payload: PaymentPushPayload) => {
        await assertPaymentMethodOwned(payload.paymentMethodId);
        // The occurrence identity must survive user edits and logical deletes.
        // Clearing it would allow the scheduler to register the same charge again.
        const [existing] = await transaction.select().from(payments)
          .where(and(eq(payments.userId, userId), eq(payments.id, payload.id))).limit(1);
        const skipRuleId = existing?.recurringPaymentId ?? payload.recurringPaymentId;
        const skipOccurrenceDate = existing?.recurringOccurrenceDate ?? payload.recurringOccurrenceDate;
        if (skipRuleId && skipOccurrenceDate) {
          await clearOccurrenceSkip(skipRuleId, skipOccurrenceDate, date(payload.updatedAt));
        }

        let groupId = payload.groupId;
        if (groupId !== null) {
          const group = await assertGroupOwned(groupId);
          // Archiving only removes the group from new records. A payment that
          // already belonged to it keeps its historical association, while a
          // stale offline device must not create a new link to an archived or
          // deleted group.
          const keepsHistoricalGroup = existing?.groupId === groupId;
          if ((group.status !== "active" || group.deletedAt !== null) && !keepsHistoricalGroup) {
            groupId = null;
          }
        }
        if (payload.categoryId !== null && payload.categoryId !== undefined) await assertCategoryOwned(payload.categoryId);
        if (payload.recurringPaymentId) await assertRecurringOwned(payload.recurringPaymentId);
        // A scheduled preset run carries an authoritative per-occurrence line
        // list in the skip/processed row. The skip operation is applied before
        // Payment operations in this same PostgreSQL transaction.
        if (payload.recurringPaymentId && payload.recurringOccurrenceDate &&
            payload.presetItemOrder != null && payload.id.startsWith("preset:scheduled-")) {
          const skipId = recurringOccurrenceSkipId(payload.recurringPaymentId, payload.recurringOccurrenceDate);
          const [claim] = await transaction.select().from(recurringOccurrenceSkips)
            .where(and(eq(recurringOccurrenceSkips.userId, userId), eq(recurringOccurrenceSkips.id, skipId))).limit(1);
          if (!claim?.recordedPaymentIds?.includes(payload.id)) {
            // Record a durable tombstone so the losing offline device removes
            // its provisional line on Pull, rather than counting two runs.
            const rejectedAt = new Date(Math.max(Date.now(), Date.parse(payload.updatedAt) + 1));
            const [tombstone] = await transaction.insert(payments).values({
              id: payload.id, userId, amount: payload.amount,
              paymentMethodId: payload.paymentMethodId, title: payload.title,
              isSecret: payload.isSecret ?? false, groupId: null,
              categoryId: payload.categoryId ?? null,
              recurringPaymentId: payload.recurringPaymentId, recurringOccurrenceDate: payload.recurringOccurrenceDate,
              presetItemOrder: payload.presetItemOrder, paidAt: date(payload.paidAt),
              createdAt: date(payload.createdAt), updatedAt: rejectedAt, deletedAt: rejectedAt,
            }).onConflictDoNothing().returning();
            const [authoritative] = tombstone ? [tombstone] : await transaction.select().from(payments)
              .where(and(eq(payments.userId, userId), eq(payments.id, payload.id))).limit(1);
            if (authoritative) staleChanges.push(paymentChange(authoritative));
            return;
          }
        }

        if (existing?.recurringPaymentId && payload.recurringPaymentId !== undefined &&
          (existing.recurringPaymentId !== payload.recurringPaymentId ||
           existing.recurringOccurrenceDate !== payload.recurringOccurrenceDate)) {
          throw new PushRejectedError("recurring occurrence identity cannot be changed after recording");
        }
        if (existing?.recurringPaymentId && existing.presetItemOrder != null &&
            payload.presetItemOrder != null && existing.createdAt.toISOString() !== payload.createdAt) {
          // A second offline run used the same deterministic item ID; it may
          // not overwrite the first device's authoritative recorded amount.
          staleChanges.push(paymentChange(existing));
          return;
        }
        if (existing?.recurringPaymentId && existing.deletedAt && payload.deletedAt === null) {
          // A deleted occurrence is a permanent tombstone: a late offline
          // upsert must not revive it and let it count twice.
          staleChanges.push(paymentChange(existing));
          return;
        }
        if (existing?.recurringPaymentId && payload.deletedAt !== null) {
          // Deleting a scheduled occurrence is final even when its offline
          // timestamp predates a Payment created by the server scheduler.
          // Preserve the server's recorded details and occurrence identity;
          // only advance the tombstone and its sync version. Keep updatedAt
          // monotonic so legacy LWW clients also observe the deletion.
          const tombstone = existing.deletedAt ? existing : (await transaction
            .update(payments)
            .set({
              deletedAt: date(payload.deletedAt),
              // This transaction holds the same per-user advisory lock as
              // the scheduler, so the row read above cannot change here.
              updatedAt: new Date(Math.max(existing.updatedAt.getTime(), Date.parse(payload.updatedAt), Date.now())),
              syncVersion: nextSyncVersion(),
            })
            .where(and(eq(payments.userId, userId), eq(payments.id, payload.id)))
            .returning())[0];
          if (!tombstone) throw new Error("recurring payment tombstone row disappeared");

          // The same batch may contain an older offline UPSERT before its
          // DELETE. Never report the scheduler's previously active snapshot
          // as a conflict after the delete has won.
          for (let index = staleChanges.length - 1; index >= 0; index -= 1) {
            const change = staleChanges[index];
            if ((change.type === "PAYMENT_UPSERT" || change.type === "PAYMENT_DELETE") && change.entityId === payload.id) {
              staleChanges.splice(index, 1);
            }
          }
          staleChanges.push(paymentChange(tombstone));
          return;
        }

        if (payload.recurringPaymentId && payload.recurringOccurrenceDate &&
            payload.presetItemOrder == null && !existing) {
          const skipId = recurringOccurrenceSkipId(payload.recurringPaymentId, payload.recurringOccurrenceDate);
          const [claim] = await transaction.select().from(recurringOccurrenceSkips)
            .where(and(eq(recurringOccurrenceSkips.userId, userId), eq(recurringOccurrenceSkips.id, skipId))).limit(1);
          if (claim?.recordedPaymentIds?.length) {
            // A stale client may attempt an old single-payment occurrence
            // against a new preset run; preserve the winning run.
            const rejectedAt = new Date(Math.max(Date.now(), Date.parse(payload.updatedAt) + 1));
            const [tombstone] = await transaction.insert(payments).values({
              id: payload.id, userId, amount: payload.amount, paymentMethodId: payload.paymentMethodId,
              title: payload.title, isSecret: payload.isSecret ?? false, groupId: null,
              categoryId: payload.categoryId ?? null,
              recurringPaymentId: payload.recurringPaymentId, recurringOccurrenceDate: payload.recurringOccurrenceDate,
              paidAt: date(payload.paidAt), createdAt: date(payload.createdAt),
              updatedAt: rejectedAt, deletedAt: rejectedAt,
            }).onConflictDoNothing().returning();
            if (tombstone) staleChanges.push(paymentChange(tombstone));
            return;
          }
        }
        const saved = await transaction
          .insert(payments)
          .values({
            id: payload.id,
            userId,
            amount: payload.amount,
            paymentMethodId: payload.paymentMethodId,
            title: payload.title,
            isSecret: payload.isSecret ?? false,
            groupId,
            categoryId: payload.categoryId ?? null,
            recurringPaymentId: payload.recurringPaymentId ?? null,
            recurringOccurrenceDate: payload.recurringOccurrenceDate ?? null,
            presetItemOrder: payload.presetItemOrder ?? null,
            paidAt: date(payload.paidAt),
            createdAt: date(payload.createdAt),
            updatedAt: date(payload.updatedAt),
            deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
          })
          .onConflictDoUpdate({
            target: [payments.userId, payments.id],
            where: sql`${payments.updatedAt} <= excluded.updated_at`,
            set: {
              amount: payload.amount,
              paymentMethodId: payload.paymentMethodId,
              title: payload.title,
              // Legacy clients do not know this field: omission must never
              // clear a previously saved secret flag.
              ...(payload.isSecret === undefined ? {} : { isSecret: payload.isSecret }),
              groupId,
              // Updates from pre-category clients must not erase the existing
              // assignment just because their payload omitted the field.
              ...(payload.categoryId === undefined ? {} : { categoryId: payload.categoryId }),
              ...(payload.recurringPaymentId === undefined ? {} : {
                recurringPaymentId: payload.recurringPaymentId,
                recurringOccurrenceDate: payload.recurringOccurrenceDate,
              }),
              // Preserve execution order during edits, including writes by older clients.
              presetItemOrder: existing?.presetItemOrder ?? payload.presetItemOrder ?? null,
              paidAt: date(payload.paidAt),
              updatedAt: date(payload.updatedAt),
              deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
              syncVersion: nextSyncVersion(),
            },
          })
          .returning();
        if (saved.length === 0) {
          const [current] = await transaction
            .select()
            .from(payments)
            .where(and(eq(payments.userId, userId), eq(payments.id, payload.id)))
            .limit(1);
          if (!current) throw new Error("payment conflict row disappeared");
          staleChanges.push(paymentChange(current));
        } else if (saved[0].groupId !== payload.groupId) {
          // Return the corrected payment so the offline device converges on
          // the same group assignment instead of retrying the archived link.
          staleChanges.push(paymentChange(saved[0]));
        }
      };

      const saveSettings = async (payload: SettingsPushPayload) => {
        // An offline device may still be selecting a group archived since its last Pull.
        const group = payload.currentGroupId === null ? null : await assertGroupOwned(payload.currentGroupId);
        const currentGroupId = group?.status === "active" && !group.deletedAt ? payload.currentGroupId : null;

        const saved = await transaction
          .insert(userSettings)
          .values({
            userId,
            currentGroupId,
            createdAt: date(payload.createdAt),
            updatedAt: date(payload.updatedAt),
            deletedAt: null,
          })
          .onConflictDoUpdate({
            target: userSettings.userId,
            where: sql`${userSettings.updatedAt} <= excluded.updated_at`,
            set: {
              currentGroupId,
              updatedAt: date(payload.updatedAt),
              deletedAt: null,
              syncVersion: nextSyncVersion(),
            },
          })
          .returning();
        if (saved.length === 0) {
          const [current] = await transaction
            .select()
            .from(userSettings)
            .where(eq(userSettings.userId, userId))
            .limit(1);
          if (!current) throw new Error("settings conflict row disappeared");
          staleChanges.push(settingsChange(current));
        } else if (currentGroupId !== payload.currentGroupId) {
          staleChanges.push(settingsChange(saved[0]));
        }
      };

      for (const operation of orderedOperations(parsed.operations)) {
        switch (operation.type) {
          case "GROUP_UPSERT":
          case "GROUP_DELETE":
            await saveGroup(operation.payload, operation.type);
            break;
          case "CATEGORY_UPSERT":
          case "CATEGORY_DELETE":
            await saveCategory(operation.payload);
            break;
          case "PAYMENT_METHOD_UPSERT":
            await savePaymentMethod(operation.payload);
            break;
          case "PRESET_UPSERT":
          case "PRESET_DELETE":
            await savePreset(operation.payload);
            break;
          case "RECURRING_UPSERT":
          case "RECURRING_DELETE":
            await saveRecurring(operation.payload);
            break;
          case "RECURRING_SKIP_UPSERT":
            await saveRecurringSkip(operation.payload);
            break;
          case "PAYMENT_UPSERT":
          case "PAYMENT_DELETE":
            await savePayment(operation.payload);
            break;
          case "SETTINGS_UPSERT":
            await saveSettings(operation.payload);
            break;
        }
      }
    });
  } catch (error) {
    if (error instanceof PushRejectedError) {
      return NextResponse.json({ accepted: [], error: "ownership-check-failed", message: error.message }, { status: 422 });
    }
    return NextResponse.json({ accepted: [], error: "sync-failed" }, { status: 500 });
  }

  return NextResponse.json({
    accepted: parsed.operations.map((operation) => operation.id),
    changes: staleChanges,
  });
}
