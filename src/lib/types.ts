export type EntityStatus = "active" | "archived";

export type Payment = {
  id: string;
  amount: number;
  paymentMethodId: string;
  title: string | null;
  groupId: string | null;
  categoryId: string | null;
  /** Scheduled occurrence identity. Optional for pre-recurring local backups. */
  recurringPaymentId?: string | null;
  recurringOccurrenceDate?: string | null;
  /** Display-only privacy flag; not encryption or access control. */
  isSecret: boolean;
  /** Zero-based line position at execution. Absent on legacy payments. */
  presetItemOrder?: number | null;
  paidAt: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

export type PaymentMethod = {
  id: string;
  name: string;
  sortOrder: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

export type Group = {
  id: string;
  name: string;
  status: EntityStatus;
  /**
   * Last status transition version. Name-only updates advance `updatedAt`
   * without moving this value, so an offline rename cannot revert an archive.
   */
  statusUpdatedAt: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

/** Independent, user-defined expense classification (not a Group). */
export type Category = {
  id: string;
  name: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

export type RecurringRecordingMode = "automatic" | "confirm";

export type RecurringSchedule = {
  interval: number;
  /** Weekly only. Sunday = 0; weeks start on Monday. */
  weekdays?: number[];
  /** Monthly only. An absent day follows the start date. */
  monthDay?: number | "last";
};

/** A rule for expected charges, independent of the resulting Payment ledger. */
export type RecurringPayment = {
  id: string;
  name: string;
  /** Required for fixed payments; optional suggested amount for variable bills. */
  amount: number | null;
  amountType: "fixed" | "variable";
  /** Fixed amounts may auto-record; variable amounts must be confirmed. */
  recordingMode: RecurringRecordingMode;
  /** Optional multi-line preset; always requires confirmation. */
  presetId?: string | null;
  paymentMethodId: string;
  groupId: string | null;
  categoryId: string | null;
  /** Japan-local civil dates, YYYY-MM-DD, with no time-of-day conversion. */
  startDate: string;
  endDate: string | null;
  frequency: "daily" | "weekly" | "monthly" | "yearly";
  /** Legacy rules repeat every period on the original start date's weekday/day. */
  schedule?: RecurringSchedule;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

/** Persistent skip choice for one scheduled occurrence. */
export type RecurringOccurrenceSkip = {
  id: string;
  recurringPaymentId: string;
  occurrenceDate: string;
  isSkipped: boolean;
  /** Authoritative line IDs of a recorded preset occurrence. */
  recordedPaymentIds?: string[] | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

/** A saved set of payment lines that can be recorded together. */
export type PaymentPresetItem = {
  id: string;
  /** Required so every generated Payment has a meaningful history label. */
  title: string;
  amount: number;
  paymentMethodId: string;
  categoryId: string | null;
  groupId: string | null;
  isSecret: boolean;
};

export type PaymentPreset = {
  id: string;
  name: string;
  /** Ordered lines; the array order is the execution order. */
  items: PaymentPresetItem[];
  isActive: boolean;
  /**
   * Last archive/restore/tombstone version. Content edits advance `updatedAt`
   * without moving this value, so an offline edit cannot revive an archive.
   */
  statusUpdatedAt: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

export type UserSettings = {
  id: "local";
  currentGroupId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type OutboxOperationType =
  | "PAYMENT_UPSERT"
  | "PAYMENT_DELETE"
  | "GROUP_UPSERT"
  | "GROUP_DELETE"
  | "CATEGORY_UPSERT"
  | "CATEGORY_DELETE"
  | "RECURRING_UPSERT"
  | "RECURRING_DELETE"
  | "RECURRING_SKIP_UPSERT"
  | "PRESET_UPSERT"
  | "PRESET_DELETE"
  | "PAYMENT_METHOD_UPSERT"
  | "SETTINGS_UPSERT";

export type OutboxEntry = {
  id: string;
  type: OutboxOperationType;
  entityId: string;
  payload: unknown;
  createdAt: string;
};

/** Older remote servers may omit fields added after the initial Payment schema. */
export type SyncPaymentPayload = Omit<Payment, "isSecret" | "categoryId"> & { isSecret?: boolean; categoryId?: string | null };

export type SyncChange =
  | { type: "GROUP_UPSERT" | "GROUP_DELETE"; entityId: string; payload: Group }
  | { type: "CATEGORY_UPSERT" | "CATEGORY_DELETE"; entityId: string; payload: Category }
  | { type: "RECURRING_UPSERT" | "RECURRING_DELETE"; entityId: string; payload: RecurringPayment }
  | { type: "RECURRING_SKIP_UPSERT"; entityId: string; payload: RecurringOccurrenceSkip }
  | { type: "PRESET_UPSERT" | "PRESET_DELETE"; entityId: string; payload: PaymentPreset }
  | { type: "PAYMENT_METHOD_UPSERT"; entityId: string; payload: PaymentMethod }
  | { type: "PAYMENT_UPSERT" | "PAYMENT_DELETE"; entityId: string; payload: SyncPaymentPayload }
  | { type: "SETTINGS_UPSERT"; entityId: "local"; payload: UserSettings };

export type SyncPullResponse = {
  changes: SyncChange[];
  nextCursor: string | null;
  hasMore: boolean;
};

export type SyncPushResponse = {
  accepted: string[];
  changes: SyncChange[];
  /** Provisional lines rejected before recording; not ledger tombstones. */
  rejectedPaymentIds?: string[];
};

export type SyncState = {
  id: "default";
  cursor: string | null;
  lastSyncedAt: string | null;
  migrationConfirmed: boolean;
  syncOwnerUserId: string | null;
};

export type PaymentWithRelations = Payment & {
  paymentMethod?: PaymentMethod;
  group?: Group;
  category?: Category;
};
