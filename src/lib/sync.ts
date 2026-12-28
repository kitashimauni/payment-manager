import type { SyncChange, SyncPullResponse, SyncPushResponse } from "./types";
import { defaultRecordingMode, isCivilDate, isRecurringFrequency, isRecurringSchedule, recurringOccurrenceSkipId } from "./recurring";
import { MAX_PRESET_ITEMS } from "./payment-preset";
import { isPaymentAmount } from "./payment-amount";

export class SyncResponseValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncResponseValidationError";
  }
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SyncResponseValidationError(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, field: string, maxLength = 255): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw new SyncResponseValidationError(`${field} must be a non-empty string`);
  }
  return value;
}

function nullableString(value: unknown, field: string, maxLength = 255): string | null {
  if (value === null) return null;
  return stringValue(value, field, maxLength);
}

function isoDate(value: unknown, field: string): string {
  const parsed = stringValue(value, field, 64);
  if (Number.isNaN(Date.parse(parsed))) {
    throw new SyncResponseValidationError(`${field} must be an ISO date`);
  }
  return parsed;
}

function paymentAmount(value: unknown, field: string): number {
  if (!isPaymentAmount(value)) {
    throw new SyncResponseValidationError(`${field} must be a non-negative safe integer`);
  }
  return value;
}

function integer(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new SyncResponseValidationError(`${field} must be an integer`);
  }
  return value;
}

function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new SyncResponseValidationError(`${field} must be a boolean`);
  }
  return value;
}

function dateOnly(value: unknown, field: string) {
  const parsed = stringValue(value, field, 10);
  if (!isCivilDate(parsed)) throw new SyncResponseValidationError(`${field} must be a valid YYYY-MM-DD date`);
  return parsed;
}

function timestamps(payload: Record<string, unknown>, field: string) {
  return {
    createdAt: isoDate(payload.createdAt, `${field}.createdAt`),
    updatedAt: isoDate(payload.updatedAt, `${field}.updatedAt`),
    deletedAt: payload.deletedAt === null ? null : isoDate(payload.deletedAt, `${field}.deletedAt`),
  };
}

function paymentChange(type: "PAYMENT_UPSERT" | "PAYMENT_DELETE", entityId: string, value: unknown): SyncChange {
  const payload = record(value, "change.payload");
  if (payload.id !== entityId) throw new SyncResponseValidationError("change.entityId must match payload.id");
  const ruleId = payload.recurringPaymentId === undefined ? undefined : nullableString(payload.recurringPaymentId, "change.payload.recurringPaymentId");
  const order = payload.presetItemOrder;
  if (order != null && (typeof order !== "number" || !Number.isInteger(order) || order < 0 || order >= MAX_PRESET_ITEMS)) {
    throw new SyncResponseValidationError("Invalid change.payload.presetItemOrder");
  }
  const occurrenceDate = payload.recurringOccurrenceDate === undefined ? undefined : payload.recurringOccurrenceDate === null ? null : dateOnly(payload.recurringOccurrenceDate, "change.payload.recurringOccurrenceDate");
  if ((ruleId ?? null) === null !== ((occurrenceDate ?? null) === null)) {
    throw new SyncResponseValidationError("change.payload recurring identity fields must be both set or both null");
  }
  return {
    type,
    entityId,
    payload: {
      ...timestamps(payload, "change.payload"),
      id: stringValue(payload.id, "change.payload.id"),
      amount: paymentAmount(payload.amount, "change.payload.amount"),
      paymentMethodId: stringValue(payload.paymentMethodId, "change.payload.paymentMethodId"),
      title: nullableString(payload.title, "change.payload.title", 200),
      // Preserve absence for pre-secret server payloads so remote apply can
      // retain an existing local flag; truly new legacy records default false.
      ...(payload.isSecret === undefined ? {} : { isSecret: booleanValue(payload.isSecret, "change.payload.isSecret") }),
      groupId: nullableString(payload.groupId, "change.payload.groupId"),
      // Preserve omission from servers predating category support; remote apply
      // needs to distinguish it from an explicit unassignment (null).
      ...(payload.categoryId === undefined ? {} : { categoryId: nullableString(payload.categoryId, "change.payload.categoryId") }),
      ...(ruleId === undefined ? {} : { recurringPaymentId: ruleId }),
      ...(occurrenceDate === undefined ? {} : { recurringOccurrenceDate: occurrenceDate }),
      ...(order === undefined ? {} : { presetItemOrder: order }),
      paidAt: isoDate(payload.paidAt, "change.payload.paidAt"),
    },
  };
}

function recurringChange(type: "RECURRING_UPSERT" | "RECURRING_DELETE", entityId: string, value: unknown): SyncChange {
  const payload = record(value, "change.payload");
  if (payload.id !== entityId) throw new SyncResponseValidationError("change.entityId must match payload.id");
  const amountType = payload.amountType;
  if (amountType !== "fixed" && amountType !== "variable") throw new SyncResponseValidationError("change.payload.amountType is invalid");
  const recordingMode = payload.recordingMode === undefined
    ? defaultRecordingMode(amountType)
    : payload.recordingMode === "automatic" || payload.recordingMode === "confirm"
      ? payload.recordingMode
      : null;
  if (recordingMode === null) throw new SyncResponseValidationError("change.payload.recordingMode is invalid");
  if (amountType === "variable" && recordingMode === "automatic") {
    throw new SyncResponseValidationError("variable recurring rules require confirm recording");
  }
  const presetId = payload.presetId === undefined ? undefined : nullableString(payload.presetId, "change.payload.presetId");
  if (presetId && recordingMode === "automatic") throw new SyncResponseValidationError("preset recurring rules require confirm recording");
  const frequency = payload.frequency;
  if (!isRecurringFrequency(frequency)) throw new SyncResponseValidationError("change.payload.frequency is invalid");
  if (!isRecurringSchedule(frequency, payload.schedule)) throw new SyncResponseValidationError("change.payload.schedule is invalid");
  const amount = payload.amount === null ? null : paymentAmount(payload.amount, "change.payload.amount");
  if (amountType === "fixed" && amount === null) throw new SyncResponseValidationError("fixed recurring amount is required");
  const name = stringValue(payload.name, "change.payload.name", 80);
  if (!name.trim()) throw new SyncResponseValidationError("change.payload.name must not be blank");
  const startDate = dateOnly(payload.startDate, "change.payload.startDate");
  const endDate = payload.endDate === null ? null : dateOnly(payload.endDate, "change.payload.endDate");
  if (endDate && endDate < startDate) throw new SyncResponseValidationError("change.payload.endDate cannot precede startDate");
  return { type, entityId, payload: {
    ...timestamps(payload, "change.payload"),
    id: stringValue(payload.id, "change.payload.id"), name, amount, amountType, recordingMode,
    ...(presetId === undefined ? {} : { presetId }),
    paymentMethodId: stringValue(payload.paymentMethodId, "change.payload.paymentMethodId"),
    groupId: nullableString(payload.groupId, "change.payload.groupId"),
    categoryId: nullableString(payload.categoryId, "change.payload.categoryId"),
    startDate, endDate, frequency,
    ...(payload.schedule === undefined ? {} : { schedule: payload.schedule }),
    isActive: booleanValue(payload.isActive, "change.payload.isActive"),
  } };
}

function presetChange(type: "PRESET_UPSERT" | "PRESET_DELETE", entityId: string, value: unknown): SyncChange {
  const payload = record(value, "change.payload");
  if (payload.id !== entityId) throw new SyncResponseValidationError("change.entityId must match payload.id");
  const name = stringValue(payload.name, "change.payload.name", 80);
  if (!name.trim()) throw new SyncResponseValidationError("change.payload.name must not be blank");
  if (!Array.isArray(payload.items) || payload.items.length === 0 || payload.items.length > MAX_PRESET_ITEMS) {
    throw new SyncResponseValidationError(`change.payload.items must contain 1-${MAX_PRESET_ITEMS} items`);
  }
  if (typeof payload.isActive !== "boolean") throw new SyncResponseValidationError("change.payload.isActive must be a boolean");
  const itemIds = new Set<string>();
  const items = payload.items.map((value, index) => {
    const item = record(value, `change.payload.items[${index}]`);
    const id = stringValue(item.id, `change.payload.items[${index}].id`, 100);
    if (itemIds.has(id)) throw new SyncResponseValidationError("change.payload.items must not contain duplicate IDs");
    itemIds.add(id);
    const title = stringValue(item.title, `change.payload.items[${index}].title`, 200);
    if (!title.trim()) throw new SyncResponseValidationError(`change.payload.items[${index}].title must not be blank`);
    return {
      id,
      title,
      amount: paymentAmount(item.amount, `change.payload.items[${index}].amount`),
      paymentMethodId: stringValue(item.paymentMethodId, `change.payload.items[${index}].paymentMethodId`),
      categoryId: nullableString(item.categoryId, `change.payload.items[${index}].categoryId`),
      groupId: nullableString(item.groupId, `change.payload.items[${index}].groupId`),
      isSecret: item.isSecret === undefined ? false : booleanValue(item.isSecret, `change.payload.items[${index}].isSecret`),
    };
  });
  const timestampsValue = timestamps(payload, "change.payload");
  return {
    type,
    entityId,
    payload: {
      ...timestampsValue,
      id: stringValue(payload.id, "change.payload.id"),
      name,
      items,
      isActive: payload.isActive,
      statusUpdatedAt: payload.statusUpdatedAt === undefined
        ? timestampsValue.updatedAt
        : isoDate(payload.statusUpdatedAt, "change.payload.statusUpdatedAt"),
    },
  };
}

function recurringSkipChange(entityId: string, value: unknown): SyncChange {
  const payload = record(value, "change.payload");
  if (payload.id !== entityId) throw new SyncResponseValidationError("change.entityId must match payload.id");
  const recurringPaymentId = stringValue(payload.recurringPaymentId, "change.payload.recurringPaymentId");
  const occurrenceDate = dateOnly(payload.occurrenceDate, "change.payload.occurrenceDate");
  if (recurringOccurrenceSkipId(recurringPaymentId, occurrenceDate) !== entityId) {
    throw new SyncResponseValidationError("change.payload.id must match the recurring occurrence skip identity");
  }
  const ids = payload.recordedPaymentIds;
  if (ids != null && (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_PRESET_ITEMS ||
    ids.some((id) => typeof id !== "string" || !id.startsWith(`preset:scheduled-${recurringPaymentId}-${occurrenceDate}:`) || id.length > 200) || new Set(ids).size !== ids.length || payload.isSkipped !== true)) {
    throw new SyncResponseValidationError("Invalid change.payload.recordedPaymentIds");
  }
  return {
    type: "RECURRING_SKIP_UPSERT",
    entityId,
    payload: {
      ...timestamps(payload, "change.payload"),
      id: entityId,
      recurringPaymentId,
      occurrenceDate,
      isSkipped: booleanValue(payload.isSkipped, "change.payload.isSkipped"),
      ...(ids === undefined ? {} : { recordedPaymentIds: ids as string[] | null }),
    },
  };
}

function groupChange(type: "GROUP_UPSERT" | "GROUP_DELETE", entityId: string, value: unknown): SyncChange {
  const payload = record(value, "change.payload");
  if (payload.id !== entityId) throw new SyncResponseValidationError("change.entityId must match payload.id");
  const status = payload.status;
  if (status !== "active" && status !== "archived") {
    throw new SyncResponseValidationError("change.payload.status is invalid");
  }
  const name = stringValue(payload.name, "change.payload.name", 80);
  if (name.trim().length === 0) throw new SyncResponseValidationError("change.payload.name must not be blank");
  const timestampsValue = timestamps(payload, "change.payload");
  return {
    type,
    entityId,
    payload: {
      ...timestampsValue,
      id: stringValue(payload.id, "change.payload.id"),
      name,
      status,
      // Servers predating status versioning only knew `updatedAt`; using it
      // preserves their name-vs-status ordering without inventing a new one.
      statusUpdatedAt: payload.statusUpdatedAt === undefined
        ? timestampsValue.updatedAt
        : isoDate(payload.statusUpdatedAt, "change.payload.statusUpdatedAt"),
    },
  };
}

function paymentMethodChange(entityId: string, value: unknown): SyncChange {
  const payload = record(value, "change.payload");
  if (payload.id !== entityId) throw new SyncResponseValidationError("change.entityId must match payload.id");
  const name = stringValue(payload.name, "change.payload.name", 80);
  if (name.trim().length === 0) throw new SyncResponseValidationError("change.payload.name must not be blank");
  return {
    type: "PAYMENT_METHOD_UPSERT",
    entityId,
    payload: {
      ...timestamps(payload, "change.payload"),
      id: stringValue(payload.id, "change.payload.id"),
      name,
      sortOrder: integer(payload.sortOrder, "change.payload.sortOrder"),
      isActive: booleanValue(payload.isActive, "change.payload.isActive"),
    },
  };
}

function categoryChange(type: "CATEGORY_UPSERT" | "CATEGORY_DELETE", entityId: string, value: unknown): SyncChange {
  const payload = record(value, "change.payload");
  if (payload.id !== entityId) throw new SyncResponseValidationError("change.entityId must match payload.id");
  const name = stringValue(payload.name, "change.payload.name", 80);
  if (name.trim().length === 0) throw new SyncResponseValidationError("change.payload.name must not be blank");
  return {
    type,
    entityId,
    payload: {
      ...timestamps(payload, "change.payload"),
      id: stringValue(payload.id, "change.payload.id"),
      name,
      isActive: booleanValue(payload.isActive, "change.payload.isActive"),
    },
  };
}

function settingsChange(entityId: string, value: unknown): SyncChange {
  if (entityId !== "local") throw new SyncResponseValidationError("settings entityId must be local");
  const payload = record(value, "change.payload");
  if (payload.id !== "local") throw new SyncResponseValidationError("settings payload.id must be local");
  return {
    type: "SETTINGS_UPSERT",
    entityId,
    payload: {
      id: "local",
      currentGroupId: nullableString(payload.currentGroupId, "change.payload.currentGroupId"),
      createdAt: isoDate(payload.createdAt, "change.payload.createdAt"),
      updatedAt: isoDate(payload.updatedAt, "change.payload.updatedAt"),
    },
  };
}

function parseChange(value: unknown): SyncChange {
  const change = record(value, "change");
  const type = stringValue(change.type, "change.type");
  const entityId = stringValue(change.entityId, "change.entityId");
  switch (type) {
    case "GROUP_UPSERT":
    case "GROUP_DELETE":
      return groupChange(type, entityId, change.payload);
    case "PAYMENT_METHOD_UPSERT":
      return paymentMethodChange(entityId, change.payload);
    case "CATEGORY_UPSERT":
    case "CATEGORY_DELETE":
      return categoryChange(type, entityId, change.payload);
    case "RECURRING_UPSERT":
    case "RECURRING_DELETE":
      return recurringChange(type, entityId, change.payload);
    case "RECURRING_SKIP_UPSERT":
      return recurringSkipChange(entityId, change.payload);
    case "PRESET_UPSERT":
    case "PRESET_DELETE":
      return presetChange(type, entityId, change.payload);
    case "PAYMENT_UPSERT":
    case "PAYMENT_DELETE":
      return paymentChange(type, entityId, change.payload);
    case "SETTINGS_UPSERT":
      return settingsChange(entityId, change.payload);
    default:
      throw new SyncResponseValidationError("change.type is not supported");
  }
}

function parseChanges(value: unknown): SyncChange[] {
  if (!Array.isArray(value)) throw new SyncResponseValidationError("changes must be an array");
  return value.map(parseChange);
}

export function parseSyncPullResponse(value: unknown): SyncPullResponse {
  const body = record(value, "sync pull response");
  if (body.nextCursor !== null && typeof body.nextCursor !== "string") {
    throw new SyncResponseValidationError("nextCursor must be a string or null");
  }
  if (typeof body.nextCursor === "string" && (body.nextCursor.length === 0 || body.nextCursor.length > 512)) {
    throw new SyncResponseValidationError("nextCursor is invalid");
  }
  if (typeof body.hasMore !== "boolean") throw new SyncResponseValidationError("hasMore must be a boolean");
  return {
    changes: parseChanges(body.changes),
    nextCursor: body.nextCursor,
    hasMore: body.hasMore,
  };
}

export function parseSyncPushResponse(value: unknown): SyncPushResponse {
  const body = record(value, "sync push response");
  if (!Array.isArray(body.accepted)) throw new SyncResponseValidationError("accepted must be an array");
  const accepted = body.accepted.map((entry, index) => stringValue(entry, `accepted[${index}]`));
  const rejected = body.rejectedPaymentIds;
  if (rejected !== undefined && (!Array.isArray(rejected) ||
    rejected.some((id) => typeof id !== "string" || !id.length || id.length > 200) ||
    new Set(rejected).size !== rejected.length)) {
    throw new SyncResponseValidationError("rejectedPaymentIds must contain unique payment IDs");
  }
  return {
    accepted,
    changes: parseChanges(body.changes),
    ...(rejected === undefined ? {} : { rejectedPaymentIds: rejected as string[] }),
  };
}
