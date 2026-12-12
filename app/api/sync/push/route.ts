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
  type PushOperation,
  type RecurrencePushPayload,
  type SettingsPushPayload,
} from "@/server/sync/push";
import type { PullChange } from "@/server/sync/pull";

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
      paymentMethodId: row.paymentMethodId,
      groupId: row.groupId,
      categoryId: row.categoryId,
      startDate: row.startDate,
      endDate: row.endDate,
      frequency: row.frequency,
      isActive: row.isActive,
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
    "RECURRING_UPSERT",
    "RECURRING_DELETE",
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
            const timestamp = new Date();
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

      const saveGroup = async (payload: GroupPushPayload) => {
        const saved = await transaction
          .insert(groups)
          .values({
            id: payload.id,
            userId,
            name: payload.name,
            status: payload.status,
            createdAt: date(payload.createdAt),
            updatedAt: date(payload.updatedAt),
            deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
          })
          .onConflictDoUpdate({
            target: [groups.userId, groups.id],
            where: sql`${groups.updatedAt} <= excluded.updated_at`,
            set: {
              name: payload.name,
              status: payload.status,
              updatedAt: date(payload.updatedAt),
              deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
              syncVersion: nextSyncVersion(),
            },
          })
          .returning({ id: groups.id });
        if (saved.length === 0) {
          const [current] = await transaction
            .select()
            .from(groups)
            .where(and(eq(groups.userId, userId), eq(groups.id, payload.id)))
            .limit(1);
          if (!current) throw new Error("group conflict row disappeared");
          staleChanges.push(groupChange(current));
        } else if (payload.status === "archived" || payload.deletedAt !== null) {
          // The archiving device may not know another device selected this group.
          await transaction.update(userSettings)
            .set({
              currentGroupId: null,
              updatedAt: sql`greatest(${userSettings.updatedAt}, ${payload.updatedAt}::timestamptz)`,
              syncVersion: nextSyncVersion(),
            })
            .where(and(eq(userSettings.userId, userId), eq(userSettings.currentGroupId, payload.id)));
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

      const saveRecurring = async (payload: RecurrencePushPayload) => {
        await assertPaymentMethodOwned(payload.paymentMethodId);
        if (payload.groupId !== null) await assertGroupOwned(payload.groupId);
        if (payload.categoryId !== null) await assertCategoryOwned(payload.categoryId);
        const saved = await transaction
          .insert(recurringPayments)
          .values({
            id: payload.id,
            userId,
            name: payload.name,
            amount: payload.amount,
            amountType: payload.amountType,
            paymentMethodId: payload.paymentMethodId,
            groupId: payload.groupId,
            categoryId: payload.categoryId,
            startDate: payload.startDate,
            endDate: payload.endDate,
            frequency: payload.frequency,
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
              paymentMethodId: payload.paymentMethodId,
              groupId: payload.groupId,
              categoryId: payload.categoryId,
              startDate: payload.startDate,
              endDate: payload.endDate,
              frequency: payload.frequency,
              isActive: payload.isActive,
              updatedAt: date(payload.updatedAt),
              deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
              syncVersion: nextSyncVersion(),
            },
          })
          .returning({ id: recurringPayments.id });
        if (saved.length === 0) {
          const [current] = await transaction
            .select()
            .from(recurringPayments)
            .where(and(eq(recurringPayments.userId, userId), eq(recurringPayments.id, payload.id)))
            .limit(1);
          if (!current) throw new Error("recurring rule conflict row disappeared");
          staleChanges.push(recurringChange(current));
        }
      };

      const savePayment = async (payload: PaymentPushPayload) => {
        await assertPaymentMethodOwned(payload.paymentMethodId);
        if (payload.groupId !== null) await assertGroupOwned(payload.groupId);
        if (payload.categoryId !== null && payload.categoryId !== undefined) await assertCategoryOwned(payload.categoryId);
        if (payload.recurringPaymentId) await assertRecurringOwned(payload.recurringPaymentId);

        // The occurrence identity must survive user edits and logical deletes.
        // Clearing it would allow the scheduler to register the same charge again.
        const [existing] = await transaction.select().from(payments)
          .where(and(eq(payments.userId, userId), eq(payments.id, payload.id))).limit(1);
        if (existing?.recurringPaymentId && payload.recurringPaymentId !== undefined &&
          (existing.recurringPaymentId !== payload.recurringPaymentId ||
           existing.recurringOccurrenceDate !== payload.recurringOccurrenceDate)) {
          throw new PushRejectedError("recurring occurrence identity cannot be changed after recording");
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

        const saved = await transaction
          .insert(payments)
          .values({
            id: payload.id,
            userId,
            amount: payload.amount,
            paymentMethodId: payload.paymentMethodId,
            title: payload.title,
            isSecret: payload.isSecret ?? false,
            groupId: payload.groupId,
            categoryId: payload.categoryId ?? null,
            recurringPaymentId: payload.recurringPaymentId ?? null,
            recurringOccurrenceDate: payload.recurringOccurrenceDate ?? null,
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
              groupId: payload.groupId,
              // Updates from pre-category clients must not erase the existing
              // assignment just because their payload omitted the field.
              ...(payload.categoryId === undefined ? {} : { categoryId: payload.categoryId }),
              ...(payload.recurringPaymentId === undefined ? {} : {
                recurringPaymentId: payload.recurringPaymentId,
                recurringOccurrenceDate: payload.recurringOccurrenceDate,
              }),
              paidAt: date(payload.paidAt),
              updatedAt: date(payload.updatedAt),
              deletedAt: payload.deletedAt === null ? null : date(payload.deletedAt),
              syncVersion: nextSyncVersion(),
            },
          })
          .returning({ id: payments.id });
        if (saved.length === 0) {
          const [current] = await transaction
            .select()
            .from(payments)
            .where(and(eq(payments.userId, userId), eq(payments.id, payload.id)))
            .limit(1);
          if (!current) throw new Error("payment conflict row disappeared");
          staleChanges.push(paymentChange(current));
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
            await saveGroup(operation.payload);
            break;
          case "CATEGORY_UPSERT":
          case "CATEGORY_DELETE":
            await saveCategory(operation.payload);
            break;
          case "PAYMENT_METHOD_UPSERT":
            await savePaymentMethod(operation.payload);
            break;
          case "RECURRING_UPSERT":
          case "RECURRING_DELETE":
            await saveRecurring(operation.payload);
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
