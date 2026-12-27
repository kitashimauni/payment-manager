import { and, asc, eq, gt } from "drizzle-orm";
import { NextResponse } from "next/server";
import { resolveSyncPrincipal } from "@/server/sync/principal";
import { db } from "@/server/db/client";
import { categories, groups, payments, paymentMethods, paymentPresets, recurringOccurrenceSkips, recurringPayments, userSettings, users } from "@/server/db/schema";
import {
  compareSyncPositions,
  decodeCursor,
  encodeCursor,
  type PullChange,
  type PullCursor,
  type SyncPosition,
} from "@/server/sync/pull";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 100;

type PullRecord = SyncPosition & { change: PullChange };

function groupRecord(row: typeof groups.$inferSelect): PullRecord {
  const payload = {
    id: row.id,
    name: row.name,
    status: row.status,
    statusUpdatedAt: row.statusUpdatedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: row.deletedAt?.toISOString() ?? null,
  };
  return {
    kind: "groups",
    id: row.id,
    syncVersion: row.syncVersion,
    change: {
      type: row.deletedAt ? "GROUP_DELETE" : "GROUP_UPSERT",
      entityId: row.id,
      payload,
    },
  };
}

function paymentMethodRecord(row: typeof paymentMethods.$inferSelect): PullRecord {
  return {
    kind: "paymentMethods",
    id: row.id,
    syncVersion: row.syncVersion,
    change: {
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
    },
  };
}

function categoryRecord(row: typeof categories.$inferSelect): PullRecord {
  return {
    kind: "categories",
    id: row.id,
    syncVersion: row.syncVersion,
    change: {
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
    },
  };
}

function recurringRecord(row: typeof recurringPayments.$inferSelect): PullRecord {
  return {
    kind: "recurringPayments",
    id: row.id,
    syncVersion: row.syncVersion,
    change: {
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
    },
  };
}

function presetRecord(row: typeof paymentPresets.$inferSelect): PullRecord {
  return {
    kind: "paymentPresets",
    id: row.id,
    syncVersion: row.syncVersion,
    change: {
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
    },
  };
}

function recurringSkipRecord(row: typeof recurringOccurrenceSkips.$inferSelect): PullRecord {
  return {
    kind: "recurringOccurrenceSkips",
    id: row.id,
    syncVersion: row.syncVersion,
    change: {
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
    },
  };
}

function paymentRecord(row: typeof payments.$inferSelect): PullRecord {
  return {
    kind: "payments",
    id: row.id,
    syncVersion: row.syncVersion,
    change: {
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
    },
  };
}

function settingsRecord(row: typeof userSettings.$inferSelect): PullRecord {
  return {
    kind: "settings",
    id: "local",
    syncVersion: row.syncVersion,
    change: {
      type: "SETTINGS_UPSERT",
      entityId: "local",
      payload: {
        id: "local",
        currentGroupId: row.currentGroupId,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      },
    },
  };
}

function pullError(message: string, status: number) {
  return NextResponse.json({ changes: [], nextCursor: null, error: "sync-pull-failed", message }, { status });
}

export async function GET(request: Request) {
  const database = db;
  if (!database) {
    return pullError("server sync is not configured", 503);
  }

  const principal = await resolveSyncPrincipal(request, true);
  if (!principal.ok) return pullError(principal.reason, principal.status);
  const userId = principal.principal.userId;

  let cursor: PullCursor | null;
  try {
    cursor = decodeCursor(new URL(request.url).searchParams.get("cursor"));
  } catch (error) {
    const message = error instanceof Error ? error.message : "cursor is invalid";
    return pullError(message, 400);
  }

  try {
    const records = await database.transaction(async (transaction) => {
      const [user] = await transaction.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
      if (!user) return null;

      const syncVersion = cursor ? BigInt(cursor.syncVersion) : null;
      const limit = PAGE_SIZE + 1;
      const groupRows = await transaction
        .select()
        .from(groups)
        .where(syncVersion === null ? eq(groups.userId, userId) : and(eq(groups.userId, userId), gt(groups.syncVersion, syncVersion)))
        .orderBy(asc(groups.syncVersion))
        .limit(limit);
      const categoryRows = await transaction
        .select()
        .from(categories)
        .where(syncVersion === null ? eq(categories.userId, userId) : and(eq(categories.userId, userId), gt(categories.syncVersion, syncVersion)))
        .orderBy(asc(categories.syncVersion))
        .limit(limit);
      const paymentMethodRows = await transaction
        .select()
        .from(paymentMethods)
        .where(syncVersion === null ? eq(paymentMethods.userId, userId) : and(eq(paymentMethods.userId, userId), gt(paymentMethods.syncVersion, syncVersion)))
        .orderBy(asc(paymentMethods.syncVersion))
        .limit(limit);
      const recurringRows = await transaction
        .select()
        .from(recurringPayments)
        .where(syncVersion === null ? eq(recurringPayments.userId, userId) : and(eq(recurringPayments.userId, userId), gt(recurringPayments.syncVersion, syncVersion)))
        .orderBy(asc(recurringPayments.syncVersion))
        .limit(limit);
      const presetRows = await transaction
        .select()
        .from(paymentPresets)
        .where(syncVersion === null ? eq(paymentPresets.userId, userId) : and(eq(paymentPresets.userId, userId), gt(paymentPresets.syncVersion, syncVersion)))
        .orderBy(asc(paymentPresets.syncVersion))
        .limit(limit);
      const recurringSkipRows = await transaction
        .select()
        .from(recurringOccurrenceSkips)
        .where(syncVersion === null ? eq(recurringOccurrenceSkips.userId, userId) : and(eq(recurringOccurrenceSkips.userId, userId), gt(recurringOccurrenceSkips.syncVersion, syncVersion)))
        .orderBy(asc(recurringOccurrenceSkips.syncVersion))
        .limit(limit);
      const paymentRows = await transaction
        .select()
        .from(payments)
        .where(syncVersion === null ? eq(payments.userId, userId) : and(eq(payments.userId, userId), gt(payments.syncVersion, syncVersion)))
        .orderBy(asc(payments.syncVersion))
        .limit(limit);
      const settingsRows = await transaction
        .select()
        .from(userSettings)
        .where(syncVersion === null ? eq(userSettings.userId, userId) : and(eq(userSettings.userId, userId), gt(userSettings.syncVersion, syncVersion)))
        .orderBy(asc(userSettings.syncVersion))
        .limit(limit);

      return [
        ...groupRows.map(groupRecord),
        ...categoryRows.map(categoryRecord),
        ...paymentMethodRows.map(paymentMethodRecord),
        ...presetRows.map(presetRecord),
        ...recurringRows.map(recurringRecord),
        ...recurringSkipRows.map(recurringSkipRecord),
        ...paymentRows.map(paymentRecord),
        ...settingsRows.map(settingsRecord),
      ];
    }, { isolationLevel: "repeatable read", accessMode: "read only" });

    if (!records) return pullError("authenticated user does not exist", 401);

    const sortedRecords = records.sort(compareSyncPositions);
    const page = sortedRecords.slice(0, PAGE_SIZE);
    const lastRecord = page.at(-1);
    const nextCursor = lastRecord ? encodeCursor(lastRecord) : cursor ? encodeCursor(cursor) : null;

    return NextResponse.json({
      changes: page.map((record) => record.change),
      nextCursor,
      hasMore: sortedRecords.length > PAGE_SIZE,
    });
  } catch {
    return pullError("sync pull failed", 500);
  }
}
