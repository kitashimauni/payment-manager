import type { PaymentExportData, PaymentExportRecord } from "./payment-export";
import { defaultPaymentMethodName } from "./default-payment-methods";
import { MAX_PRESET_ITEMS } from "./payment-preset";
import { defaultRecordingMode, isCivilDate, isRecurringFrequency, isRecurringSchedule, recurringOccurrenceSkipId } from "./recurring";
import type { Category, Group, Payment, PaymentMethod, PaymentPreset, RecurringOccurrenceSkip, RecurringPayment, UserSettings } from "./types";

type ImportRecord = Record<string, unknown>;

export type PaymentImportParseResult =
  | { ok: true; data: PaymentExportData }
  | { ok: false; error: string };

function isRecord(value: unknown): value is ImportRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: ImportRecord, key: string) {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function requiredString(record: ImportRecord, key: string, label: string, maxLength: number) {
  const value = record[key];
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) throw new Error(`${label}が正しくありません。`);
  return value;
}

function nullableString(record: ImportRecord, key: string, label: string, maxLength: number) {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== "string" || value.length > maxLength) throw new Error(`${label}が正しくありません。`);
  return value;
}

function nullableId(record: ImportRecord, key: string, label: string, maxLength: number) {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) throw new Error(`${label}が正しくありません。`);
  return value;
}

function safeInteger(record: ImportRecord, key: string, label: string, minimum: number) {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) throw new Error(`${label}が正しくありません。`);
  return value;
}

function optionalBoolean(record: ImportRecord, key: string, label: string) {
  const value = record[key];
  if (value === undefined) return false; // Existing v1 backups predate this field.
  if (typeof value !== "boolean") throw new Error(`${label}が正しくありません。`);
  return value;
}

function timestamp(record: ImportRecord, key: string, label: string) {
  const value = requiredString(record, key, label, 80);
  if (Number.isNaN(Date.parse(value))) throw new Error(`${label}が正しくありません。`);
  return value;
}

function nullableTimestamp(record: ImportRecord, key: string, label: string) {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 80 || Number.isNaN(Date.parse(value))) throw new Error(`${label}が正しくありません。`);
  return value;
}

function calendarDate(record: ImportRecord, key: string, label: string) {
  const value = requiredString(record, key, label, 10);
  if (!isCivilDate(value)) {
    throw new Error(`${label}が正しくありません。`);
  }
  return value;
}

function nullableCalendarDate(record: ImportRecord, key: string, label: string) {
  return record[key] === null ? null : calendarDate(record, key, label);
}

function arrayValue(record: ImportRecord, key: string, label: string) {
  const value = record[key];
  if (!Array.isArray(value)) throw new Error(`${label}が正しくありません。`);
  return value;
}

function uniqueIds(records: Array<{ id: string }>, label: string) {
  const ids = new Set<string>();
  records.forEach((record) => {
    if (ids.has(record.id)) throw new Error(`${label}に同じIDが複数あります。`);
    ids.add(record.id);
  });
  return ids;
}

function parsePayment(value: unknown, index: number, schemaVersion: 1 | 2 | 3 | 4 | 5 | 6): PaymentExportRecord {
  if (!isRecord(value)) throw new Error(`payments[${index}]が正しくありません。`);
  const recurringPaymentId = schemaVersion < 3 ? null : nullableId(value, "recurringPaymentId", `payments[${index}].recurringPaymentId`, 200);
  const recurringOccurrenceDate = schemaVersion < 3 ? null : nullableCalendarDate(value, "recurringOccurrenceDate", `payments[${index}].recurringOccurrenceDate`);
  if ((recurringPaymentId === null) !== (recurringOccurrenceDate === null)) {
    throw new Error(`payments[${index}]の定期支払い参照が正しくありません。`);
  }
  const order = value.presetItemOrder;
  if (order != null && (typeof order !== "number" || !Number.isInteger(order) || order < 0 || order >= MAX_PRESET_ITEMS)) {
    throw new Error("明細の順序が正しくありません。");
  }
  const payment: PaymentExportRecord = {
    id: requiredString(value, "id", `payments[${index}].id`, 200),
    amount: safeInteger(value, "amount", `payments[${index}].amount`, 1),
    paymentMethodId: requiredString(value, "paymentMethodId", `payments[${index}].paymentMethodId`, 200),
    title: nullableString(value, "title", `payments[${index}].title`, 200),
    groupId: nullableId(value, "groupId", `payments[${index}].groupId`, 200),
    categoryId: schemaVersion === 1 && !hasOwn(value, "categoryId") ? null : nullableId(value, "categoryId", `payments[${index}].categoryId`, 200),
    recurringPaymentId,
    ...(order === undefined ? {} : { presetItemOrder: order }),
    recurringOccurrenceDate,
    paidAt: timestamp(value, "paidAt", `payments[${index}].paidAt`),
    createdAt: timestamp(value, "createdAt", `payments[${index}].createdAt`),
    updatedAt: timestamp(value, "updatedAt", `payments[${index}].updatedAt`),
    deletedAt: nullableTimestamp(value, "deletedAt", `payments[${index}].deletedAt`),
    isSecret: optionalBoolean(value, "isSecret", `payments[${index}].isSecret`),
    groupName: nullableString(value, "groupName", `payments[${index}].groupName`, 200),
    paymentMethodName: nullableString(value, "paymentMethodName", `payments[${index}].paymentMethodName`, 200),
    categoryName: schemaVersion === 1 && !hasOwn(value, "categoryName") ? null : nullableString(value, "categoryName", `payments[${index}].categoryName`, 200),
  };
  return payment;
}

function parseRecurringPayment(value: unknown, index: number): RecurringPayment {
  const label = `recurringPayments[${index}]`;
  if (!isRecord(value)) throw new Error(`${label}が正しくありません。`);
  if (value.amountType !== "fixed" && value.amountType !== "variable") throw new Error(`${label}.amountTypeが正しくありません。`);
  const recordingMode = value.recordingMode === undefined
    ? defaultRecordingMode(value.amountType)
    : value.recordingMode === "automatic" || value.recordingMode === "confirm"
      ? value.recordingMode
      : null;
  if (recordingMode === null) throw new Error(`${label}.recordingModeが正しくありません。`);
  if (value.amountType === "variable" && recordingMode === "automatic") throw new Error(`${label}の変動額は自動記録にできません。`);
  if (!isRecurringFrequency(value.frequency)) throw new Error(`${label}.frequencyが正しくありません。`);
  if (!isRecurringSchedule(value.frequency, value.schedule)) throw new Error(`${label}.scheduleが正しくありません。`);
  if (typeof value.isActive !== "boolean") throw new Error(`${label}.isActiveが正しくありません。`);
  const amount = value.amount === null ? null : safeInteger(value, "amount", `${label}.amount`, 1);
  if (value.amountType === "fixed" && amount === null) throw new Error(`${label}.amountは固定額の場合必須です。`);
  const startDate = calendarDate(value, "startDate", `${label}.startDate`);
  const endDate = nullableCalendarDate(value, "endDate", `${label}.endDate`);
  if (endDate !== null && endDate < startDate) throw new Error(`${label}.endDateは開始日以降にしてください。`);
  return {
    id: requiredString(value, "id", `${label}.id`, 200),
    name: requiredString(value, "name", `${label}.name`, 80),
    amount,
    amountType: value.amountType,
    recordingMode,
    ...(value.presetId === undefined ? {} : { presetId: nullableId(value, "presetId", `${label}.presetId`, 200) }),
    paymentMethodId: requiredString(value, "paymentMethodId", `${label}.paymentMethodId`, 200),
    groupId: nullableId(value, "groupId", `${label}.groupId`, 200),
    categoryId: nullableId(value, "categoryId", `${label}.categoryId`, 200),
    startDate,
    endDate,
    frequency: value.frequency,
    ...(value.schedule === undefined ? {} : { schedule: value.schedule }),
    isActive: value.isActive,
    createdAt: timestamp(value, "createdAt", `${label}.createdAt`),
    updatedAt: timestamp(value, "updatedAt", `${label}.updatedAt`),
    deletedAt: nullableTimestamp(value, "deletedAt", `${label}.deletedAt`),
  };
}

function parsePaymentPreset(value: unknown, index: number): PaymentPreset {
  const label = `paymentPresets[${index}]`;
  if (!isRecord(value)) throw new Error(`${label}が正しくありません。`);
  if (typeof value.isActive !== "boolean") throw new Error(`${label}.isActiveが正しくありません。`);
  const items = arrayValue(value, "items", `${label}.items`);
  if (items.length === 0 || items.length > MAX_PRESET_ITEMS) throw new Error(`${label}.itemsは1〜${MAX_PRESET_ITEMS}件にしてください。`);
  const itemIds = new Set<string>();
  const parsedItems = items.map((item, itemIndex) => {
    const itemLabel = `${label}.items[${itemIndex}]`;
    if (!isRecord(item)) throw new Error(`${itemLabel}が正しくありません。`);
    const id = requiredString(item, "id", `${itemLabel}.id`, 100);
    if (itemIds.has(id)) throw new Error(`${label}.itemsに重複IDがあります。`);
    itemIds.add(id);
    return {
      id,
      title: requiredString(item, "title", `${itemLabel}.title`, 200),
      amount: safeInteger(item, "amount", `${itemLabel}.amount`, 1),
      paymentMethodId: requiredString(item, "paymentMethodId", `${itemLabel}.paymentMethodId`, 200),
      categoryId: nullableId(item, "categoryId", `${itemLabel}.categoryId`, 200),
      groupId: nullableId(item, "groupId", `${itemLabel}.groupId`, 200),
      isSecret: optionalBoolean(item, "isSecret", `${itemLabel}.isSecret`),
    };
  });
  const updatedAt = timestamp(value, "updatedAt", `${label}.updatedAt`);
  return {
    id: requiredString(value, "id", `${label}.id`, 200),
    name: requiredString(value, "name", `${label}.name`, 80),
    items: parsedItems,
    isActive: value.isActive,
    statusUpdatedAt: value.statusUpdatedAt === undefined
      ? updatedAt
      : timestamp(value, "statusUpdatedAt", `${label}.statusUpdatedAt`),
    createdAt: timestamp(value, "createdAt", `${label}.createdAt`),
    updatedAt,
    deletedAt: nullableTimestamp(value, "deletedAt", `${label}.deletedAt`),
  };
}

function parseRecurringOccurrenceSkip(value: unknown, index: number): RecurringOccurrenceSkip {
  const label = `recurringOccurrenceSkips[${index}]`;
  if (!isRecord(value)) throw new Error(`${label}が正しくありません。`);
  const recurringPaymentId = requiredString(value, "recurringPaymentId", `${label}.recurringPaymentId`, 200);
  const occurrenceDate = calendarDate(value, "occurrenceDate", `${label}.occurrenceDate`);
  const expectedId = recurringOccurrenceSkipId(recurringPaymentId, occurrenceDate);
  if (value.id !== expectedId) throw new Error(`${label}.idが予定回IDと一致しません。`);
  if (typeof value.isSkipped !== "boolean") throw new Error(`${label}.isSkippedが正しくありません。`);
  const ids = value.recordedPaymentIds;
  if (ids != null && (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_PRESET_ITEMS || ids.some((id) => typeof id !== "string" || !id.startsWith("preset:scheduled-") || id.length > 200) || new Set(ids).size !== ids.length || value.isSkipped !== true)) throw new Error("予定回の記録済み明細IDが正しくありません。");
  return {
    id: expectedId,
    recurringPaymentId,
    occurrenceDate,
    isSkipped: value.isSkipped,
    ...(ids === undefined ? {} : { recordedPaymentIds: ids as string[] | null }),
    createdAt: timestamp(value, "createdAt", `${label}.createdAt`),
    updatedAt: timestamp(value, "updatedAt", `${label}.updatedAt`),
    deletedAt: nullableTimestamp(value, "deletedAt", `${label}.deletedAt`),
  };
}

function parseCategory(value: unknown, index: number): Category {
  if (!isRecord(value)) throw new Error(`categories[${index}]が正しくありません。`);
  if (typeof value.isActive !== "boolean") throw new Error(`categories[${index}].isActiveが正しくありません。`);
  return {
    id: requiredString(value, "id", `categories[${index}].id`, 200),
    name: requiredString(value, "name", `categories[${index}].name`, 80),
    isActive: value.isActive,
    createdAt: timestamp(value, "createdAt", `categories[${index}].createdAt`),
    updatedAt: timestamp(value, "updatedAt", `categories[${index}].updatedAt`),
    deletedAt: nullableTimestamp(value, "deletedAt", `categories[${index}].deletedAt`),
  };
}

function parseGroup(value: unknown, index: number): Group {
  if (!isRecord(value)) throw new Error(`groups[${index}]が正しくありません。`);
  const status = value.status;
  if (status !== "active" && status !== "archived") throw new Error(`groups[${index}].statusが正しくありません。`);
  const updatedAt = timestamp(value, "updatedAt", `groups[${index}].updatedAt`);
  return {
    id: requiredString(value, "id", `groups[${index}].id`, 200),
    name: requiredString(value, "name", `groups[${index}].name`, 80),
    status,
    // Backups created before status versioning used `updatedAt` for both.
    statusUpdatedAt: value.statusUpdatedAt === undefined
      ? updatedAt
      : timestamp(value, "statusUpdatedAt", `groups[${index}].statusUpdatedAt`),
    createdAt: timestamp(value, "createdAt", `groups[${index}].createdAt`),
    updatedAt,
    deletedAt: nullableTimestamp(value, "deletedAt", `groups[${index}].deletedAt`),
  };
}

function parsePaymentMethod(value: unknown, index: number): PaymentMethod {
  if (!isRecord(value)) throw new Error(`paymentMethods[${index}]が正しくありません。`);
  const sortOrder = safeInteger(value, "sortOrder", `paymentMethods[${index}].sortOrder`, 0);
  if (typeof value.isActive !== "boolean") throw new Error(`paymentMethods[${index}].isActiveが正しくありません。`);
  return {
    id: requiredString(value, "id", `paymentMethods[${index}].id`, 200),
    name: requiredString(value, "name", `paymentMethods[${index}].name`, 80),
    sortOrder,
    isActive: value.isActive,
    createdAt: timestamp(value, "createdAt", `paymentMethods[${index}].createdAt`),
    updatedAt: timestamp(value, "updatedAt", `paymentMethods[${index}].updatedAt`),
    deletedAt: nullableTimestamp(value, "deletedAt", `paymentMethods[${index}].deletedAt`),
  };
}

function legacyRelationName(value: string | null, label: string) {
  if (value === null || value.trim().length === 0 || value.length > 80) {
    throw new Error(`${label}から参照Entityを復元できません。`);
  }
  return value;
}

function earliestTimestamp(left: string, right: string) {
  return new Date(left).getTime() <= new Date(right).getTime() ? left : right;
}

function latestTimestamp(left: string, right: string) {
  return new Date(left).getTime() >= new Date(right).getTime() ? left : right;
}

function parseLegacyEntities(payments: PaymentExportRecord[], exportedAt: string) {
  const groups = new Map<string, Group>();
  const paymentMethods = new Map<string, PaymentMethod>();

  payments.forEach((payment, index) => {
    if (payment.groupId !== null) {
      const name = legacyRelationName(payment.groupName, `payments[${index}].groupName`);
      const current = groups.get(payment.groupId);
      if (current && current.name !== name) {
        throw new Error(`payments[${index}].groupNameが同じgroupIdで一致しません。`);
      }
      const updatedAt = current ? latestTimestamp(current.updatedAt, payment.updatedAt) : payment.updatedAt;
      groups.set(payment.groupId, {
        id: payment.groupId,
        name,
        status: "active",
        createdAt: current ? earliestTimestamp(current.createdAt, payment.createdAt) : payment.createdAt,
        updatedAt,
        statusUpdatedAt: updatedAt,
        deletedAt: null,
      });
    }

    const paymentMethodName = payment.paymentMethodName ?? defaultPaymentMethodName(payment.paymentMethodId) ?? null;
    const name = legacyRelationName(paymentMethodName, `payments[${index}].paymentMethodName`);
    const current = paymentMethods.get(payment.paymentMethodId);
    if (current && current.name !== name) {
      throw new Error(`payments[${index}].paymentMethodNameが同じpaymentMethodIdで一致しません。`);
    }
    paymentMethods.set(payment.paymentMethodId, {
      id: payment.paymentMethodId,
      name,
      sortOrder: current?.sortOrder ?? (defaultPaymentMethodName(payment.paymentMethodId) ? Number(payment.paymentMethodId.slice("default-method-".length)) : paymentMethods.size),
      isActive: true,
      createdAt: current ? earliestTimestamp(current.createdAt, payment.createdAt) : payment.createdAt,
      updatedAt: current ? latestTimestamp(current.updatedAt, payment.updatedAt) : payment.updatedAt,
      deletedAt: null,
    });
  });

  return {
    groups: [...groups.values()],
    paymentMethods: [...paymentMethods.values()],
    settings: null,
    exportedAt,
  };
}

function parseSettings(value: unknown): UserSettings | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value) || value.id !== "local") throw new Error("settingsが正しくありません。");
  const currentGroupId = value.currentGroupId;
  if (currentGroupId !== null && (typeof currentGroupId !== "string" || currentGroupId.trim().length === 0 || currentGroupId.length > 200)) throw new Error("settings.currentGroupIdが正しくありません。");
  return {
    id: "local",
    currentGroupId,
    createdAt: timestamp(value, "createdAt", "settings.createdAt"),
    updatedAt: timestamp(value, "updatedAt", "settings.updatedAt"),
  };
}

/**
 * A preset occurrence is a single historical execution, even though its
 * marker and payments are stored as separate entities. Verify the whole
 * claim before restoring it. Old builds could export rejected provisional
 * rows as tombstones; these unclaimed rows are not recorded history.
 */
export function validateRecurringPresetBackup(data: PaymentExportData): Set<string> {
  const markers = data.recurringOccurrenceSkips ?? [];
  const rules = new Map((data.recurringPayments ?? []).map((rule) => [rule.id, rule]));
  const presets = new Set((data.paymentPresets ?? []).map((preset) => preset.id));
  const payments = new Map(data.payments.map((payment) => [payment.id, payment]));
  const markerById = new Map(markers.map((marker) => [marker.id, marker]));
  const ignored = new Set<string>();

  for (const rule of rules.values()) {
    if (rule.presetId && (!presets.has(rule.presetId) || rule.recordingMode !== "confirm")) {
      throw new Error("定期支払いのプリセット参照が正しくありません。");
    }
  }
  for (const marker of markers) {
    if (marker.recordedPaymentIds == null) continue;
    const ids = marker.recordedPaymentIds;
    if (!marker.isSkipped || marker.deletedAt !== null || !rules.has(marker.recurringPaymentId) ||
        marker.id !== recurringOccurrenceSkipId(marker.recurringPaymentId, marker.occurrenceDate) ||
        !Array.isArray(ids) || ids.length < 1 || ids.length > MAX_PRESET_ITEMS || new Set(ids).size !== ids.length) {
      throw new Error("予定回の記録済み明細IDが正しくありません。");
    }
    const prefix = `preset:scheduled-${marker.recurringPaymentId}-${marker.occurrenceDate}:`;
    let previousOrder = -1;
    let recordedAt: number | undefined;
    for (const id of ids) {
      const payment = payments.get(id);
      if (!id.startsWith(prefix) || id.length <= prefix.length || !payment ||
          payment.recurringPaymentId !== marker.recurringPaymentId || payment.recurringOccurrenceDate !== marker.occurrenceDate ||
          payment.presetItemOrder == null || !Number.isInteger(payment.presetItemOrder) ||
          payment.presetItemOrder >= MAX_PRESET_ITEMS || payment.presetItemOrder <= previousOrder ||
          !Number.isFinite(Date.parse(payment.createdAt)) ||
          (recordedAt !== undefined && recordedAt !== Date.parse(payment.createdAt))) {
        throw new Error("予定回の記録済み明細が不足しているか不正です。");
      }
      previousOrder = payment.presetItemOrder;
      recordedAt = Date.parse(payment.createdAt);
    }
  }
  for (const payment of data.payments) {
    if (!payment.recurringPaymentId || !payment.recurringOccurrenceDate) {
      if (payment.id.startsWith("preset:scheduled-")) throw new Error("予定回のプリセット明細の参照が不正です。");
      continue;
    }
    const marker = markerById.get(recurringOccurrenceSkipId(payment.recurringPaymentId, payment.recurringOccurrenceDate));
    const ids = marker?.recordedPaymentIds;
    const scheduled = payment.id.startsWith("preset:scheduled-") || payment.presetItemOrder != null;
    if ((ids?.length && !ids.includes(payment.id)) || (scheduled && !ids?.includes(payment.id))) {
      if (payment.deletedAt) ignored.add(payment.id);
      else throw new Error("予定回に属さないプリセット明細があります。");
    }
  }

  return ignored;
}

export function parsePaymentBackup(value: unknown): PaymentImportParseResult {
  try {
    if (!isRecord(value) || (value.schemaVersion !== 1 && value.schemaVersion !== 2 && value.schemaVersion !== 3 && value.schemaVersion !== 4 && value.schemaVersion !== 5 && value.schemaVersion !== 6)) throw new Error("対応していないバックアップ形式です。");
    const schemaVersion = value.schemaVersion;
    if (schemaVersion >= 5 && !hasOwn(value, "recurringOccurrenceSkips")) {
      throw new Error("予定回のスキップ情報が不足しています。");
    }
    const exportedAt = timestamp(value, "exportedAt", "exportedAt");
    const payments = arrayValue(value, "payments", "payments").map((payment, index) => parsePayment(payment, index, schemaVersion));
    const hasEntitySnapshot = hasOwn(value, "groups") || hasOwn(value, "paymentMethods") || hasOwn(value, "settings");
    if (schemaVersion >= 2 && (!hasOwn(value, "groups") || !hasOwn(value, "paymentMethods") || !hasOwn(value, "categories") || !hasOwn(value, "settings") || (schemaVersion >= 3 && !hasOwn(value, "recurringPayments")) || (schemaVersion >= 4 && !hasOwn(value, "paymentPresets")))) {
      throw new Error(`schemaVersion ${schemaVersion}のバックアップには全Entity情報が必要です。`);
    }
    if (schemaVersion === 1 && hasEntitySnapshot && (!hasOwn(value, "groups") || !hasOwn(value, "paymentMethods") || !hasOwn(value, "settings"))) {
      throw new Error("バックアップのEntity情報が不足しています。対応する旧形式の場合はEntity情報をすべて省略してください。");
    }
    const legacyEntities = hasEntitySnapshot ? null : parseLegacyEntities(payments, exportedAt);
    const groups = legacyEntities?.groups ?? arrayValue(value, "groups", "groups").map(parseGroup);
    const categories = schemaVersion >= 2 ? arrayValue(value, "categories", "categories").map(parseCategory) : [];
    const recurringPayments = schemaVersion >= 3 ? arrayValue(value, "recurringPayments", "recurringPayments").map(parseRecurringPayment) : [];
    const recurringOccurrenceSkips = schemaVersion >= 4 && hasOwn(value, "recurringOccurrenceSkips")
      ? arrayValue(value, "recurringOccurrenceSkips", "recurringOccurrenceSkips").map(parseRecurringOccurrenceSkip).map((skip) => (
        skip.isSkipped && !skip.recordedPaymentIds?.length && payments.some((payment) => payment.id === `recurring:${skip.recurringPaymentId}:${skip.occurrenceDate}`)
          ? { ...skip, isSkipped: false }
          : skip
      ))
      : [];
    const paymentPresets = schemaVersion >= 4 ? arrayValue(value, "paymentPresets", "paymentPresets").map(parsePaymentPreset) : [];
    const paymentMethods = legacyEntities?.paymentMethods ?? arrayValue(value, "paymentMethods", "paymentMethods").map(parsePaymentMethod);
    const settings = legacyEntities?.settings ?? parseSettings(value.settings);
    const groupIds = uniqueIds(groups, "groups");
    const categoryIds = uniqueIds(categories, "categories");
    const paymentMethodIds = uniqueIds(paymentMethods, "paymentMethods");
    const recurringPaymentIds = uniqueIds(recurringPayments, "recurringPayments");
    uniqueIds(recurringOccurrenceSkips, "recurringOccurrenceSkips");
    uniqueIds(paymentPresets, "paymentPresets");
    uniqueIds(payments, "payments");

    recurringPayments.forEach((rule, index) => {
      if (!paymentMethodIds.has(rule.paymentMethodId)) throw new Error(`recurringPayments[${index}]のpaymentMethodIdが存在しません。`);
      if (rule.groupId && !groupIds.has(rule.groupId)) throw new Error(`recurringPayments[${index}]のgroupIdが存在しません。`);
      if (rule.categoryId && !categoryIds.has(rule.categoryId)) throw new Error(`recurringPayments[${index}]のcategoryIdが存在しません。`);
    });

    const recurringById = new Map(recurringPayments.map((rule) => [rule.id, rule]));
    recurringOccurrenceSkips.forEach((skip, index) => {
      if (!skip.isSkipped) return;
      if (!recurringById.has(skip.recurringPaymentId)) {
        throw new Error(`recurringOccurrenceSkips[${index}]のrecurringPaymentIdが存在しません。`);
      }
    });

    paymentPresets.forEach((preset, index) => {
      preset.items.forEach((item, itemIndex) => {
        const label = `paymentPresets[${index}].items[${itemIndex}]`;
        if (!paymentMethodIds.has(item.paymentMethodId)) throw new Error(`${label}のpaymentMethodIdが存在しません。`);
        if (item.groupId && !groupIds.has(item.groupId)) throw new Error(`${label}のgroupIdが存在しません。`);
        if (item.categoryId && !categoryIds.has(item.categoryId)) throw new Error(`${label}のcategoryIdが存在しません。`);
      });
    });

    const occurrenceKeys = new Set<string>();
    payments.forEach((payment, index) => {
      if (payment.groupId && !groupIds.has(payment.groupId)) throw new Error(`payments[${index}]のgroupIdが存在しません。`);
      if (payment.categoryId && !categoryIds.has(payment.categoryId)) throw new Error(`payments[${index}]のcategoryIdが存在しません。`);
      if (!paymentMethodIds.has(payment.paymentMethodId)) throw new Error(`payments[${index}]のpaymentMethodIdが存在しません。`);
      if (payment.recurringPaymentId) {
        if (!recurringPaymentIds.has(payment.recurringPaymentId)) throw new Error(`payments[${index}]のrecurringPaymentIdが存在しません。`);
        const key = `${payment.recurringPaymentId}:${payment.recurringOccurrenceDate}`;
        if (payment.presetItemOrder == null && occurrenceKeys.has(key)) throw new Error(`payments[${index}]の定期支払い予定回が重複しています。`);
        if (payment.presetItemOrder == null) occurrenceKeys.add(key);
      }
    });
    if (settings?.currentGroupId && !groupIds.has(settings.currentGroupId)) throw new Error("settings.currentGroupIdが存在しません。");

    const data: PaymentExportData = { schemaVersion: 6, exportedAt, payments, groups, categories, recurringPayments, recurringOccurrenceSkips, paymentPresets, paymentMethods, settings };
    validateRecurringPresetBackup(data);
    return { ok: true, data };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : "バックアップの内容を確認できません。" };
  }
}
