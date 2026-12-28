import type { OutboxOperationType, RecurringPayment } from "@/lib/types";
import { MAX_PRESET_ITEMS } from "@/lib/payment-preset";
import { isPaymentAmount } from "@/lib/payment-amount";
import { isCivilDate, isRecurringFrequency, isRecurringSchedule, recurringOccurrenceSkipId } from "@/lib/recurring";

const operationTypes = [
  "PAYMENT_UPSERT",
  "PAYMENT_DELETE",
  "GROUP_UPSERT",
  "GROUP_DELETE",
  "CATEGORY_UPSERT",
  "CATEGORY_DELETE",
  "RECURRING_UPSERT",
  "RECURRING_DELETE",
  "RECURRING_SKIP_UPSERT",
  "PRESET_UPSERT",
  "PRESET_DELETE",
  "PAYMENT_METHOD_UPSERT",
  "SETTINGS_UPSERT",
] as const satisfies readonly OutboxOperationType[];

type TimestampPayload = {
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

export type PaymentPushPayload = TimestampPayload & {
  id: string;
  amount: number;
  paymentMethodId: string;
  title: string | null;
  /** Omitted by pre-secret clients; preserve the server flag on updates. */
  isSecret?: boolean;
  groupId: string | null;
  /** Omitted by pre-category clients; preserve existing assignment on updates. */
  categoryId?: string | null;
  /** Older clients omit recurrence fields entirely; never clear on updates. */
  recurringPaymentId?: string | null;
  recurringOccurrenceDate?: string | null;
  presetItemOrder?: number | null;
  paidAt: string;
};

export type RecurrencePushPayload = TimestampPayload & {
  id: string;
  name: string;
  amount: number | null;
  amountType: "fixed" | "variable";
  recordingMode?: "automatic" | "confirm";
  presetId?: string | null;
  paymentMethodId: string;
  groupId: string | null;
  categoryId: string | null;
  startDate: string;
  endDate: string | null;
  frequency: RecurringPayment["frequency"];
  schedule?: RecurringPayment["schedule"];
  isActive: boolean;
};

export type RecurringSkipPushPayload = TimestampPayload & {
  id: string;
  recurringPaymentId: string;
  occurrenceDate: string;
  isSkipped: boolean;
  recordedPaymentIds?: string[] | null;
};

export type GroupPushPayload = TimestampPayload & {
  id: string;
  name: string;
  status: "active" | "archived";
  /**
   * Optional for pre-status-version clients. Omission means the operation is a
   * name-only update and must not change the server's status.
   */
  statusUpdatedAt?: string;
};

export type PresetItemPushPayload = {
  id: string;
  title: string;
  amount: number;
  paymentMethodId: string;
  categoryId: string | null;
  groupId: string | null;
  isSecret: boolean;
};

export type PresetPushPayload = TimestampPayload & {
  id: string;
  name: string;
  items: PresetItemPushPayload[];
  isActive: boolean;
  /** Optional for payloads created before preset status versioning. */
  statusUpdatedAt?: string;
};

export type PaymentMethodPushPayload = TimestampPayload & {
  id: string;
  name: string;
  sortOrder: number;
  isActive: boolean;
};

export type CategoryPushPayload = TimestampPayload & {
  id: string;
  name: string;
  isActive: boolean;
};

export type SettingsPushPayload = {
  id: "local";
  currentGroupId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PushPayload =
  | PaymentPushPayload
  | GroupPushPayload
  | CategoryPushPayload
  | RecurrencePushPayload
  | RecurringSkipPushPayload
  | PresetPushPayload
  | PaymentMethodPushPayload
  | SettingsPushPayload;

type PushOperationBase<T extends OutboxOperationType, P extends PushPayload> = {
  id: string;
  type: T;
  entityId: string;
  payload: P;
  createdAt: string;
};

export type PushOperation =
  | PushOperationBase<"PAYMENT_UPSERT" | "PAYMENT_DELETE", PaymentPushPayload>
  | PushOperationBase<"GROUP_UPSERT" | "GROUP_DELETE", GroupPushPayload>
  | PushOperationBase<"CATEGORY_UPSERT" | "CATEGORY_DELETE", CategoryPushPayload>
  | PushOperationBase<"RECURRING_UPSERT" | "RECURRING_DELETE", RecurrencePushPayload>
  | PushOperationBase<"RECURRING_SKIP_UPSERT", RecurringSkipPushPayload>
  | PushOperationBase<"PRESET_UPSERT" | "PRESET_DELETE", PresetPushPayload>
  | PushOperationBase<"PAYMENT_METHOD_UPSERT", PaymentMethodPushPayload>
  | PushOperationBase<"SETTINGS_UPSERT", SettingsPushPayload>;

export class PushValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushValidationError";
  }
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PushValidationError(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, field: string, maxLength = 200): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw new PushValidationError(`${field} must be a non-empty string of at most ${maxLength} characters`);
  }
  return value;
}

function nullableString(value: unknown, field: string, maxLength = 200): string | null {
  if (value === null) return null;
  return stringValue(value, field, maxLength);
}

function isoDate(value: unknown, field: string): string {
  const parsed = stringValue(value, field, 64);
  if (Number.isNaN(Date.parse(parsed))) {
    throw new PushValidationError(`${field} must be an ISO date`);
  }
  return parsed;
}

/** Calendar date without a time component, deliberately independent of UTC offset. */
function calendarDate(value: unknown, field: string): string {
  if (typeof value !== "string" || !isCivilDate(value)) {
    throw new PushValidationError(`${field} must be a valid YYYY-MM-DD calendar date`);
  }
  return value;
}

function paymentAmount(value: unknown, field: string): number {
  if (!isPaymentAmount(value)) {
    throw new PushValidationError(`${field} must be a non-negative safe integer`);
  }
  return value;
}

function integer(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new PushValidationError(`${field} must be an integer`);
  }
  return value;
}

function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new PushValidationError(`${field} must be a boolean`);
  }
  return value;
}

function timestampPayload(value: unknown, field: string): TimestampPayload {
  const payload = record(value, field);
  return {
    createdAt: isoDate(payload.createdAt, `${field}.createdAt`),
    updatedAt: isoDate(payload.updatedAt, `${field}.updatedAt`),
    deletedAt: payload.deletedAt === null ? null : isoDate(payload.deletedAt, `${field}.deletedAt`),
  };
}

function paymentPayload(value: unknown): PaymentPushPayload {
  const payload = record(value, "payload");
  const presetItemOrder = payload.presetItemOrder == null
    ? payload.presetItemOrder
    : integer(payload.presetItemOrder, "payload.presetItemOrder");
  if (presetItemOrder != null && (presetItemOrder < 0 || presetItemOrder >= MAX_PRESET_ITEMS)) {
    throw new PushValidationError(`payload.presetItemOrder must be between 0 and ${MAX_PRESET_ITEMS - 1}`);
  }
  const hasRule = payload.recurringPaymentId !== undefined;
  const hasOccurrence = payload.recurringOccurrenceDate !== undefined;
  if (hasRule !== hasOccurrence ||
    (hasRule && ((payload.recurringPaymentId === null) !== (payload.recurringOccurrenceDate === null)))) {
    throw new PushValidationError("payload recurrence fields must both be null or both populated");
  }
  return {
    ...timestampPayload(payload, "payload"),
    id: stringValue(payload.id, "payload.id"),
    amount: paymentAmount(payload.amount, "payload.amount"),
    paymentMethodId: stringValue(payload.paymentMethodId, "payload.paymentMethodId"),
    title: nullableString(payload.title, "payload.title"),
    isSecret: payload.isSecret === undefined ? undefined : booleanValue(payload.isSecret, "payload.isSecret"),
    groupId: nullableString(payload.groupId, "payload.groupId"),
    categoryId: payload.categoryId === undefined ? undefined : nullableString(payload.categoryId, "payload.categoryId"),
    ...(hasRule ? {
      recurringPaymentId: nullableString(payload.recurringPaymentId, "payload.recurringPaymentId"),
      recurringOccurrenceDate: payload.recurringOccurrenceDate === null ? null : calendarDate(payload.recurringOccurrenceDate, "payload.recurringOccurrenceDate"),
    } : {}),
    ...(presetItemOrder === undefined ? {} : { presetItemOrder }),
    paidAt: isoDate(payload.paidAt, "payload.paidAt"),
  };
}

function recurrencePayload(value: unknown): RecurrencePushPayload {
  const payload = record(value, "payload");
  if (payload.amountType !== "fixed" && payload.amountType !== "variable") {
    throw new PushValidationError("payload.amountType must be fixed or variable");
  }
  const recordingMode = payload.recordingMode;
  if (recordingMode !== undefined && recordingMode !== "automatic" && recordingMode !== "confirm") {
    throw new PushValidationError("payload.recordingMode must be automatic or confirm");
  }
  if (payload.amountType === "variable" && recordingMode === "automatic") {
    throw new PushValidationError("variable recurring rules require confirm recording");
  }
  const presetId = payload.presetId === undefined ? undefined : nullableString(payload.presetId, "payload.presetId");
  if (presetId && recordingMode === "automatic") throw new PushValidationError("preset recurring rules require confirm recording");
  if (!isRecurringFrequency(payload.frequency)) {
    throw new PushValidationError("payload.frequency must be daily, weekly, monthly or yearly");
  }
  if (!isRecurringSchedule(payload.frequency, payload.schedule)) {
    throw new PushValidationError("payload.schedule must be valid for the selected frequency");
  }
  const amount = payload.amount === null ? null : paymentAmount(payload.amount, "payload.amount");
  if (payload.amountType === "fixed" && amount === null) {
    throw new PushValidationError("payload.amount must be a non-negative safe integer for fixed rules");
  }
  const startDate = calendarDate(payload.startDate, "payload.startDate");
  const endDate = payload.endDate === null ? null : calendarDate(payload.endDate, "payload.endDate");
  if (endDate !== null && endDate < startDate) throw new PushValidationError("payload.endDate must not precede startDate");
  const name = stringValue(payload.name, "payload.name", 80);
  if (!name.trim()) throw new PushValidationError("payload.name must not be blank");
  return {
    ...timestampPayload(payload, "payload"),
    id: stringValue(payload.id, "payload.id"),
    name,
    amount,
    amountType: payload.amountType,
    ...(recordingMode === undefined ? {} : { recordingMode }),
    ...(presetId === undefined ? {} : { presetId }),
    paymentMethodId: stringValue(payload.paymentMethodId, "payload.paymentMethodId"),
    groupId: nullableString(payload.groupId, "payload.groupId"),
    categoryId: nullableString(payload.categoryId, "payload.categoryId"),
    startDate,
    endDate,
    frequency: payload.frequency,
    ...(payload.schedule === undefined ? {} : { schedule: payload.schedule }),
    isActive: booleanValue(payload.isActive, "payload.isActive"),
  };
}

function recurringSkipPayload(value: unknown): RecurringSkipPushPayload {
  const payload = record(value, "payload");
  if (typeof payload.isSkipped !== "boolean") {
    throw new PushValidationError("payload.isSkipped must be a boolean");
  }
  const recurringPaymentId = stringValue(payload.recurringPaymentId, "payload.recurringPaymentId");
  const occurrenceDate = calendarDate(payload.occurrenceDate, "payload.occurrenceDate");
  const expectedId = recurringOccurrenceSkipId(recurringPaymentId, occurrenceDate);
  if (payload.id !== expectedId) {
    throw new PushValidationError("payload.id must match the recurring occurrence skip identity");
  }
  const ids = payload.recordedPaymentIds;
  if (ids != null && (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_PRESET_ITEMS ||
    ids.some((id) => typeof id !== "string" || !id.startsWith("preset:scheduled-") || id.length > 200) || new Set(ids).size !== ids.length || !payload.isSkipped)) {
    throw new PushValidationError("payload.recordedPaymentIds is invalid");
  }
  return {
    ...timestampPayload(payload, "payload"),
    id: expectedId,
    recurringPaymentId,
    occurrenceDate,
    isSkipped: payload.isSkipped,
    ...(ids === undefined ? {} : { recordedPaymentIds: ids as string[] | null }),
  };
}

function presetPayload(value: unknown): PresetPushPayload {
  const payload = record(value, "payload");
  if (typeof payload.isActive !== "boolean") {
    throw new PushValidationError("payload.isActive must be a boolean");
  }
  const name = stringValue(payload.name, "payload.name", 80);
  if (!name.trim()) throw new PushValidationError("payload.name must not be blank");
  if (!Array.isArray(payload.items) || payload.items.length === 0 || payload.items.length > MAX_PRESET_ITEMS) {
    throw new PushValidationError(`payload.items must contain 1-${MAX_PRESET_ITEMS} items`);
  }
  const itemIds = new Set<string>();
  const items = payload.items.map((value, index) => {
    const item = record(value, `payload.items[${index}]`);
    const id = stringValue(item.id, `payload.items[${index}].id`, 100);
    if (itemIds.has(id)) throw new PushValidationError("payload.items must not contain duplicate IDs");
    itemIds.add(id);
    const title = stringValue(item.title, `payload.items[${index}].title`, 200);
    if (!title.trim()) throw new PushValidationError(`payload.items[${index}].title must not be blank`);
    return {
      id,
      title,
      amount: paymentAmount(item.amount, `payload.items[${index}].amount`),
      paymentMethodId: stringValue(item.paymentMethodId, `payload.items[${index}].paymentMethodId`),
      categoryId: nullableString(item.categoryId, `payload.items[${index}].categoryId`),
      groupId: nullableString(item.groupId, `payload.items[${index}].groupId`),
      isSecret: item.isSecret === undefined ? false : booleanValue(item.isSecret, `payload.items[${index}].isSecret`),
    } satisfies PresetItemPushPayload;
  });
  return {
    ...timestampPayload(payload, "payload"),
    id: stringValue(payload.id, "payload.id"),
    name,
    items,
    isActive: payload.isActive,
    ...(payload.statusUpdatedAt === undefined
      ? {}
      : { statusUpdatedAt: isoDate(payload.statusUpdatedAt, "payload.statusUpdatedAt") }),
  };
}

function groupPayload(value: unknown): GroupPushPayload {
  const payload = record(value, "payload");
  const status = payload.status;
  if (status !== "active" && status !== "archived") {
    throw new PushValidationError("payload.status must be active or archived");
  }
  const result = {
    ...timestampPayload(payload, "payload"),
    id: stringValue(payload.id, "payload.id"),
    name: stringValue(payload.name, "payload.name", 80),
    status,
    ...(payload.statusUpdatedAt === undefined
      ? {}
      : { statusUpdatedAt: isoDate(payload.statusUpdatedAt, "payload.statusUpdatedAt") }),
  } satisfies GroupPushPayload;
  if (result.name.trim().length === 0) {
    throw new PushValidationError("payload.name must not be blank");
  }
  return result;
}

function paymentMethodPayload(value: unknown): PaymentMethodPushPayload {
  const payload = record(value, "payload");
  const result = {
    ...timestampPayload(payload, "payload"),
    id: stringValue(payload.id, "payload.id"),
    name: stringValue(payload.name, "payload.name", 80),
    sortOrder: integer(payload.sortOrder, "payload.sortOrder"),
    isActive: booleanValue(payload.isActive, "payload.isActive"),
  } satisfies PaymentMethodPushPayload;
  if (result.name.trim().length === 0) {
    throw new PushValidationError("payload.name must not be blank");
  }
  return result;
}

function categoryPayload(value: unknown): CategoryPushPayload {
  const payload = record(value, "payload");
  const result = {
    ...timestampPayload(payload, "payload"),
    id: stringValue(payload.id, "payload.id"),
    name: stringValue(payload.name, "payload.name", 80),
    isActive: booleanValue(payload.isActive, "payload.isActive"),
  } satisfies CategoryPushPayload;
  if (result.name.trim().length === 0) {
    throw new PushValidationError("payload.name must not be blank");
  }
  return result;
}

function settingsPayload(value: unknown): SettingsPushPayload {
  const payload = record(value, "payload");
  const id = payload.id;
  if (id !== "local") {
    throw new PushValidationError("payload.id must be local");
  }
  return {
    id,
    currentGroupId: nullableString(payload.currentGroupId, "payload.currentGroupId"),
    createdAt: isoDate(payload.createdAt, "payload.createdAt"),
    updatedAt: isoDate(payload.updatedAt, "payload.updatedAt"),
  };
}

function operationType(value: unknown): OutboxOperationType {
  if (typeof value !== "string" || !operationTypes.includes(value as OutboxOperationType)) {
    throw new PushValidationError("operation.type is not supported");
  }
  return value as OutboxOperationType;
}

function parseOperation(value: unknown): PushOperation {
  const operation = record(value, "operation");
  const type = operationType(operation.type);
  const id = stringValue(operation.id, "operation.id");
  const entityId = stringValue(operation.entityId, "operation.entityId");
  const createdAt = isoDate(operation.createdAt, "operation.createdAt");

  const assertEntityId = (payload: PushPayload) => {
    if (entityId !== payload.id) {
      throw new PushValidationError("operation.entityId must match payload.id");
    }
  };

  switch (type) {
    case "PAYMENT_UPSERT":
    case "PAYMENT_DELETE":
      {
        const payload = paymentPayload(operation.payload);
        assertEntityId(payload);
        return { id, type, entityId, payload, createdAt };
      }
    case "GROUP_UPSERT":
    case "GROUP_DELETE":
      {
        const payload = groupPayload(operation.payload);
        assertEntityId(payload);
        return { id, type, entityId, payload, createdAt };
      }
    case "PAYMENT_METHOD_UPSERT":
      {
        const payload = paymentMethodPayload(operation.payload);
        assertEntityId(payload);
        return { id, type, entityId, payload, createdAt };
      }
    case "CATEGORY_UPSERT":
    case "CATEGORY_DELETE":
      {
        const payload = categoryPayload(operation.payload);
        assertEntityId(payload);
        return { id, type, entityId, payload, createdAt };
      }
    case "RECURRING_UPSERT":
    case "RECURRING_DELETE":
      {
        const payload = recurrencePayload(operation.payload);
        assertEntityId(payload);
        return { id, type, entityId, payload, createdAt };
      }
    case "RECURRING_SKIP_UPSERT":
      {
        const payload = recurringSkipPayload(operation.payload);
        assertEntityId(payload);
        return { id, type, entityId, payload, createdAt };
      }
    case "PRESET_UPSERT":
    case "PRESET_DELETE":
      {
        const payload = presetPayload(operation.payload);
        assertEntityId(payload);
        return { id, type, entityId, payload, createdAt };
      }
    case "SETTINGS_UPSERT":
      {
        const payload = settingsPayload(operation.payload);
        assertEntityId(payload);
        return { id, type, entityId, payload, createdAt };
      }
  }
}

export function parsePushRequest(value: unknown): { operations: PushOperation[] } {
  const body = record(value, "request");
  if (!Array.isArray(body.operations)) {
    throw new PushValidationError("request.operations must be an array");
  }

  const ids = new Set<string>();
  const operations = body.operations.map((value) => {
    const operation = parseOperation(value);
    if (ids.has(operation.id)) {
      throw new PushValidationError("request.operations must not contain duplicate IDs");
    }
    ids.add(operation.id);
    return operation;
  });

  return { operations };
}
