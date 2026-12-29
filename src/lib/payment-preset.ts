import { isPaymentAmount } from "./payment-amount";
import type { Category, Group, Payment, PaymentPreset, PaymentMethod } from "./types";

export const MAX_PRESET_ITEMS = 30;

/** Confirmations are valid only for the exact revision and ordered lines shown. */
export function isSamePresetRevision(current: PaymentPreset, snapshot: PaymentPreset): boolean {
  return current.id === snapshot.id &&
    current.name === snapshot.name &&
    current.isActive === snapshot.isActive &&
    current.deletedAt === snapshot.deletedAt &&
    current.updatedAt === snapshot.updatedAt &&
    current.statusUpdatedAt === snapshot.statusUpdatedAt &&
    current.items.length === snapshot.items.length &&
    current.items.every((item, index) => {
      const confirmed = snapshot.items[index];
      return confirmed !== undefined && item.id === confirmed.id && item.title === confirmed.title &&
        item.amount === confirmed.amount && item.paymentMethodId === confirmed.paymentMethodId &&
        item.groupId === confirmed.groupId && item.categoryId === confirmed.categoryId &&
        item.isSecret === confirmed.isSecret;
    });
}

export const presetPaymentId = (executionId: string, itemId: string) => `preset:${executionId}:${itemId}`;

export type PresetReferences = {
  paymentMethods: readonly PaymentMethod[];
  groups: readonly Group[];
  categories: readonly Category[];
};

export type PresetExecutionOverride = {
  included?: boolean;
  amount?: number;
};

export type ResolvedPresetItem = {
  itemId: string;
  title: string;
  amount: number;
  paymentMethodId: string;
  groupId: string | null;
  categoryId: string | null;
  isSecret: boolean;
  included: boolean;
  warnings: string[];
  error: string | null;
};

function usableMethod(method: PaymentMethod | undefined) {
  return Boolean(method && method.isActive && !method.deletedAt);
}

/**
 * Resolve a preset against the latest catalogs. Archived/deleted optional
 * references fall back to null with a visible warning; an unavailable payment
 * method blocks only that line so the user can edit the run before recording.
 */
export function resolvePresetItems(
  preset: PaymentPreset,
  references: PresetReferences,
  overrides: Record<string, PresetExecutionOverride> = {},
): ResolvedPresetItem[] {
  return preset.items.map((item) => {
    const override = overrides[item.id] ?? {};
    const included = override.included ?? true;
    const amount = override.amount ?? item.amount;
    const method = references.paymentMethods.find((candidate) => candidate.id === item.paymentMethodId);
    const warnings: string[] = [];
    let error: string | null = null;
    let groupId = item.groupId;
    let categoryId = item.categoryId;

    if (included) {
      if (!item.title.trim()) error = "明細名を入力してください。";
      else if (!isPaymentAmount(amount)) error = "金額は0円以上の整数で入力してください。";
      else if (!method) error = `支払い方法が見つかりません（${item.title}）。`;
      else if (!usableMethod(method)) error = `支払い方法「${method.name}」はアーカイブ済みです。プリセットを編集してください。`;

      if (groupId) {
        const group = references.groups.find((candidate) => candidate.id === groupId);
        if (!group || group.status !== "active" || group.deletedAt) {
          warnings.push(group
            ? `グループ「${group.name}」はアーカイブ済みのため、グループなしで記録します。`
            : "グループが見つからないため、グループなしで記録します。");
          groupId = null;
        }
      }
      if (categoryId) {
        const category = references.categories.find((candidate) => candidate.id === categoryId);
        if (!category || !category.isActive || category.deletedAt) {
          warnings.push(category
            ? `カテゴリ「${category.name}」はアーカイブ済みのため、未分類で記録します。`
            : "カテゴリが見つからないため、未分類で記録します。");
          categoryId = null;
        }
      }
    }

    return {
      itemId: item.id,
      title: item.title.trim(),
      amount,
      paymentMethodId: item.paymentMethodId,
      groupId,
      categoryId,
      isSecret: item.isSecret,
      included,
      warnings,
      error,
    };
  });
}

export function presetExecutionError(items: readonly ResolvedPresetItem[]) {
  const included = items.filter((item) => item.included);
  if (included.length === 0) return "登録する明細を1件以上選んでください。";
  return included.find((item) => item.error)?.error ?? null;
}

export function buildPresetPayments({
  items,
  executionId,
  paidAt,
  timestamp,
}: {
  items: readonly ResolvedPresetItem[];
  executionId: string;
  paidAt: string;
  timestamp: string;
}): Payment[] {
  const error = presetExecutionError(items);
  if (error) throw new Error(error);
  return items.flatMap((item, presetItemOrder) => item.included ? [{
    presetItemOrder,
    id: presetPaymentId(executionId, item.itemId),
    amount: item.amount,
    paymentMethodId: item.paymentMethodId,
    title: item.title,
    groupId: item.groupId,
    categoryId: item.categoryId,
    isSecret: item.isSecret,
    paidAt,
    createdAt: timestamp,
    updatedAt: timestamp,
    deletedAt: null,
  }] : []);
}
