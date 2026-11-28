import type { PaymentMethod } from "./types";

/** A temporary ID is replaced with a permanent UUID only on commit. */
export type PaymentMethodDraft = Pick<PaymentMethod, "id" | "name" | "isActive">;

export function paymentMethodDrafts(methods: PaymentMethod[]): PaymentMethodDraft[] {
  const sorted = [...methods].sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return [
    ...sorted.filter((method) => method.isActive && !method.deletedAt),
    ...sorted.filter((method) => !method.isActive || method.deletedAt),
  ].map(({ id, name, isActive }) => ({ id, name, isActive }));
}

export function paymentMethodDraftChangeCount(snapshot: PaymentMethod[], draft: PaymentMethodDraft[]) {
  const baseline = paymentMethodDrafts(snapshot);
  const baselineById = new Map(baseline.map((method, index) => [method.id, { method, index }]));
  let changes = 0;
  draft.forEach((method, index) => {
    const original = baselineById.get(method.id);
    if (!original || original.method.name !== method.name || original.method.isActive !== method.isActive || original.index !== index) changes += 1;
  });
  return changes + baseline.filter((method) => !draft.some((entry) => entry.id === method.id)).length;
}
