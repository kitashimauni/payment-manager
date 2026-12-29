import type {
  Category,
  Group,
  OutboxEntry,
  OutboxOperationType,
  Payment,
  PaymentMethod,
  PaymentPreset,
  RecurringOccurrenceSkip,
  RecurringPayment,
  SyncChange,
  SyncState,
  UserSettings,
} from "./types";
import { defaultPaymentMethods } from "./default-payment-methods";
import { paymentMethodDrafts, type PaymentMethodDraft } from "./payment-method-draft";
import { comparePayments, normalizePayment } from "./payment";
import { isPaymentAmount } from "./payment-amount";
import { buildPresetPayments, isSamePresetRevision, resolvePresetItems, type ResolvedPresetItem } from "./payment-preset";
import { defaultRecordingMode, isCivilDate, isRecurringFrequency, isRecurringSchedule, occurrencesThrough, recurringOccurrenceSkipId, recurringPaymentId } from "./recurring";
import { parseSyncPullResponse, parseSyncPushResponse } from "./sync";
import type { PaymentExportData } from "./payment-export";
import { validateRecurringPresetBackup } from "./payment-import";

const DB_NAME = "payment-manager-local";
const DB_VERSION = 5;
const STORE_NAMES = [
  "payments",
  "groups",
  "categories",
  "recurringPayments",
  "recurringOccurrenceSkips",
  "paymentPresets",
  "paymentMethods",
  "settings",
  "outbox",
  "syncState",
] as const;

type SyncResult = "offline" | "pending" | "synced";
type SyncOptions = {
  retryInFlight?: boolean;
};

type StoreName = (typeof STORE_NAMES)[number];
type LocalEntityStoreName = Exclude<StoreName, "outbox" | "syncState">;

// Provenance belongs to IndexedDB only, not to PaymentMethod, Outbox or JSON.
type StoredPaymentMethod = PaymentMethod & { localDefaultSeededAt?: string };

function withoutLocalSeed(method: StoredPaymentMethod): PaymentMethod {
  const { localDefaultSeededAt: _seed, ...value } = method;
  return value;
}

function isUntouchedDefaultSeed(method: StoredPaymentMethod | undefined) {
  return Boolean(method?.localDefaultSeededAt &&
    method.createdAt === method.localDefaultSeededAt &&
    method.updatedAt === method.localDefaultSeededAt &&
    method.id === `default-method-${method.sortOrder}` &&
    method.name === defaultPaymentMethods[method.sortOrder] &&
    method.isActive && method.deletedAt === null);
}

export const OUTBOX_CHANGED_EVENT = "payment-manager:outbox-changed";
export const SYNC_STATE_CHANGED_EVENT = "payment-manager:sync-state-changed";
export const LOCAL_DATA_CHANGED_EVENT = "payment-manager:local-data-changed";

let syncInFlight: {
  userId: string;
  promise: Promise<SyncResult>;
  rerunRequested: boolean;
} | undefined;

export type LocalDataChange = {
  kind: LocalEntityStoreName;
  entityId: string;
  source: "local" | "remote";
};

export function subscribeToOutboxChanges(onChange: () => void) {
  if (typeof window === "undefined") return () => undefined;

  const handleChange = () => onChange();
  window.addEventListener(OUTBOX_CHANGED_EVENT, handleChange);
  return () => window.removeEventListener(OUTBOX_CHANGED_EVENT, handleChange);
}

export function subscribeToSyncStateChanges(onChange: () => void) {
  if (typeof window === "undefined") return () => undefined;

  const handleChange = () => onChange();
  window.addEventListener(SYNC_STATE_CHANGED_EVENT, handleChange);
  return () => window.removeEventListener(SYNC_STATE_CHANGED_EVENT, handleChange);
}

export function subscribeToLocalDataChanges(onChange: (change: LocalDataChange) => void) {
  if (typeof window === "undefined") return () => undefined;

  const handleChange = (event: Event) => onChange((event as CustomEvent<LocalDataChange>).detail);
  window.addEventListener(LOCAL_DATA_CHANGED_EVENT, handleChange);
  return () => window.removeEventListener(LOCAL_DATA_CHANGED_EVENT, handleChange);
}

function notifyOutboxChanged(source: "local" | "sync" = "local") {
  if (source === "local" && syncInFlight) {
    syncInFlight.rerunRequested = true;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(OUTBOX_CHANGED_EVENT));
  }
}

function notifySyncStateChanged() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SYNC_STATE_CHANGED_EVENT));
  }
}

function notifyLocalDataChanged(change: LocalDataChange) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<LocalDataChange>(LOCAL_DATA_CHANGED_EVENT, { detail: change }));
  }
}

function uuid() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function now() {
  return new Date().toISOString();
}

function requestResult<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB error"));
  });
}

function transactionDone(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction error"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

type TransactionCallback<T> = (
  transaction: IDBTransaction,
  complete: (result: T) => void,
  fail: (cause: unknown) => void,
) => void;

/**
 * Keep all requests for a write operation in one IndexedDB transaction.
 * `complete` only resolves after the transaction itself commits, so a failed
 * outbox request also rolls back the entity write.
 */
function runWriteTransaction<T>(storeNames: StoreName[], callback: TransactionCallback<T>) {
  return database().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeNames, "readwrite");
        let result: T;
        let callbackCompleted = false;
        let settled = false;

        const rejectOnce = (cause: unknown) => {
          if (settled) return;
          settled = true;
          reject(cause instanceof Error ? cause : new Error("IndexedDB transaction failed"));
        };

        const fail = (cause: unknown) => {
          rejectOnce(cause);
          try {
            transaction.abort();
          } catch {
            // The transaction may already have aborted itself.
          }
        };

        transaction.oncomplete = () => {
          if (settled) return;
          settled = true;
          if (!callbackCompleted) {
            reject(new Error("IndexedDB transaction completed without a result"));
            return;
          }
          resolve(result);
        };
        transaction.onerror = () => rejectOnce(transaction.error ?? new Error("IndexedDB transaction error"));
        transaction.onabort = () => rejectOnce(transaction.error ?? new Error("IndexedDB transaction aborted"));

        try {
          callback(
            transaction,
            (nextResult) => {
              result = nextResult;
              callbackCompleted = true;
            },
            fail,
          );
        } catch (cause) {
          fail(cause);
        }
      }),
  );
}

let databasePromise: Promise<IDBDatabase> | undefined;

function database() {
  if (typeof window === "undefined" || !window.indexedDB) {
    return Promise.reject(new Error("このブラウザではローカル保存を利用できません。"));
  }
  databasePromise ??= new Promise((resolve, reject) => {
    const request = window.indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const storeName of STORE_NAMES) {
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName, { keyPath: "id" });
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
  });
  return databasePromise;
}

async function put<T extends { id: string }>(storeName: StoreName, value: T) {
  const db = await database();
  const transaction = db.transaction(storeName, "readwrite");
  transaction.objectStore(storeName).put(value);
  await transactionDone(transaction);
  return value;
}

async function get<T>(storeName: StoreName, id: string) {
  const db = await database();
  const transaction = db.transaction(storeName, "readonly");
  return requestResult(transaction.objectStore(storeName).get(id)) as Promise<T | undefined>;
}

async function getAll<T>(storeName: StoreName) {
  const db = await database();
  const transaction = db.transaction(storeName, "readonly");
  return requestResult(transaction.objectStore(storeName).getAll()) as Promise<T[]>;
}

function addOutboxOperation(transaction: IDBTransaction, type: OutboxOperationType, entityId: string, payload: unknown) {
  transaction.objectStore("outbox").add({
    id: uuid(),
    type,
    entityId,
    payload,
    createdAt: now(),
  });
}

function saveWithOutbox<T extends { id: string }>(storeName: LocalEntityStoreName, type: OutboxOperationType, value: T) {
  return runWriteTransaction([storeName, "outbox"], (transaction, complete) => {
    transaction.objectStore(storeName).put(value);
    addOutboxOperation(transaction, type, value.id, value);
    complete(value);
  }).then((saved) => {
    notifyOutboxChanged();
    notifyLocalDataChanged({ kind: storeName, entityId: value.id, source: "local" });
    return saved;
  });
}

export type PaymentImportResult = {
  applied: number;
  skipped: number;
};

function isNewerImport<T extends { updatedAt: string }>(incoming: T, current: T | undefined) {
  return !current || new Date(incoming.updatedAt).getTime() > new Date(current.updatedAt).getTime();
}

/**
 * Group backup import uses the same name/status split as the server: names are
 * versioned by `updatedAt`, while `status`/`deletedAt` use `statusUpdatedAt`.
 * Like other imported entities, only strictly newer versions replace local
 * values, so a stale backup cannot revert an archive or an explicit restore.
 */
function mergeImportedGroup(incoming: Group, current: Group | undefined): Group | null {
  if (!current) return incoming;
  const base = normalizeGroup(current);
  const instant = (value: string) => {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const incomingNameAt = instant(incoming.updatedAt);
  const currentNameAt = instant(base.updatedAt);
  const incomingStatusAt = instant(incoming.statusUpdatedAt);
  const currentStatusAt = instant(base.statusUpdatedAt);
  const nameWins = incomingNameAt > currentNameAt;
  const statusWins = incomingStatusAt > currentStatusAt;

  // Keep `updatedAt` at least as new as every known version, including a
  // legacy row whose status version is ahead of its global timestamp.
  const next: Group = {
    id: base.id,
    name: nameWins ? incoming.name : base.name,
    status: statusWins ? incoming.status : base.status,
    statusUpdatedAt: new Date(Math.max(currentStatusAt, incomingStatusAt)).toISOString(),
    // The server never rewrites createdAt on conflict.
    createdAt: base.createdAt,
    updatedAt: new Date(Math.max(currentNameAt, currentStatusAt, incomingNameAt, incomingStatusAt)).toISOString(),
    deletedAt: statusWins ? incoming.deletedAt : base.deletedAt,
  };

  const sameInstant = (left: string | null, right: string | null) => left === right ||
    (left !== null && right !== null && instant(left) === instant(right));
  const changed = next.name !== base.name ||
    next.status !== base.status ||
    !sameInstant(next.statusUpdatedAt, base.statusUpdatedAt) ||
    !sameInstant(next.updatedAt, base.updatedAt) ||
    !sameInstant(next.deletedAt, base.deletedAt);
  return changed ? next : null;
}

/**
 * Preset content (name/items) and archive state have independent versions so a
 * stale backup edit cannot revive an archived or deleted preset.
 */
function mergeImportedPreset(incoming: PaymentPreset, current: PaymentPreset | undefined): PaymentPreset | null {
  if (!current) return incoming;
  const instant = (value: string) => {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const incomingNameAt = instant(incoming.updatedAt);
  const currentNameAt = instant(current.updatedAt);
  const incomingStatusAt = instant(incoming.statusUpdatedAt);
  const currentStatusAt = instant(current.statusUpdatedAt);
  const nameWins = incomingNameAt > currentNameAt;
  const statusWins = incomingStatusAt > currentStatusAt;
  const next: PaymentPreset = {
    id: current.id,
    name: nameWins ? incoming.name : current.name,
    items: nameWins ? incoming.items : current.items,
    isActive: statusWins ? incoming.isActive : current.isActive,
    statusUpdatedAt: new Date(Math.max(currentStatusAt, incomingStatusAt)).toISOString(),
    createdAt: current.createdAt,
    updatedAt: new Date(Math.max(currentNameAt, currentStatusAt, incomingNameAt, incomingStatusAt)).toISOString(),
    deletedAt: statusWins ? incoming.deletedAt : current.deletedAt,
  };
  const sameInstant = (left: string | null, right: string | null) => left === right ||
    (left !== null && right !== null && instant(left) === instant(right));
  const changed = next.name !== current.name ||
    JSON.stringify(next.items) !== JSON.stringify(current.items) ||
    next.isActive !== current.isActive ||
    !sameInstant(next.statusUpdatedAt, current.statusUpdatedAt) ||
    !sameInstant(next.updatedAt, current.updatedAt) ||
    !sameInstant(next.deletedAt, current.deletedAt);
  return changed ? next : null;
}

// Older backups and peers cannot explicitly reset the schedule. Current
// clients send interval 1 to restore start-date based repetition.
function withPreviousSchedule(rule: RecurringPayment, previous?: RecurringPayment): RecurringPayment {
  const withSchedule = !rule.schedule && previous?.schedule && previous.frequency === rule.frequency
    ? { ...rule, schedule: previous.schedule }
    : rule;
  // A legacy backup/peer cannot explicitly unlink a preset. If its old
  // automatic rule wins by timestamp, preserve the preset and confirmation
  // mode, matching the server's compatibility normalization.
  return withSchedule.presetId === undefined && previous?.presetId
    ? { ...withSchedule, presetId: previous.presetId, recordingMode: "confirm" } : withSchedule;
}

function paymentOccurrenceKey(payment: Payment) {
  return payment.recurringPaymentId && payment.recurringOccurrenceDate
    ? recurringOccurrenceSkipId(payment.recurringPaymentId, payment.recurringOccurrenceDate)
    : undefined;
}

/** Choose occurrence ownership before importing any marker or payment. */
function planOccurrenceImport(
  data: PaymentExportData, localMarkers: RecurringOccurrenceSkip[], localPayments: Payment[],
  ignoredPaymentIds: Set<string>,
) {
  const markers = new Map(localMarkers.map((marker) => [marker.id, marker]));
  const incomingMarkers = new Map((data.recurringOccurrenceSkips ?? []).map((marker) => [marker.id, marker]));
  const byOccurrence = (payments: Payment[]) => {
    const grouped = new Map<string, Payment[]>();
    for (const payment of payments) {
      const key = paymentOccurrenceKey(payment);
      if (key) grouped.set(key, [...(grouped.get(key) ?? []), payment]);
    }
    return grouped;
  };
  const current = byOccurrence(localPayments);
  const incoming = byOccurrence(data.payments);
  const localById = new Map(localPayments.map((payment) => [payment.id, payment]));
  const blockedMarkers = new Set<string>();
  const blockedPayments = new Set(ignoredPaymentIds);
  const forcedMarkers = new Set<string>();
  const forcedPayments = new Set<string>();
  const discardLocalPayments = new Set<string>();

  for (const key of new Set([...incomingMarkers.keys(), ...incoming.keys()])) {
    const localMarker = markers.get(key);
    const localIds = localMarker?.recordedPaymentIds;
    const incomingIds = incomingMarkers.get(key)?.recordedPaymentIds;
    const localLines = current.get(key) ?? [];
    const incomingLines = incoming.get(key) ?? [];

    if (localIds?.length) {
      // The first complete local claim owns the occurrence. Deterministic
      // item IDs alone cannot distinguish a competing execution from edits.
      blockedMarkers.add(key);
      const sameRun = incomingIds?.length === localIds.length &&
        localIds.every((id, index) => incomingIds[index] === id) &&
        incomingLines.filter((line) => localIds.includes(line.id)).every((line) => {
          const previous = localById.get(line.id);
          return !previous || (paymentOccurrenceKey(previous) === key &&
            Date.parse(previous.createdAt) === Date.parse(line.createdAt) &&
            previous.presetItemOrder === line.presetItemOrder);
        });
      for (const line of incomingLines) {
        if (!sameRun || !localIds.includes(line.id)) blockedPayments.add(line.id);
      }
      localLines.filter((line) => !localIds.includes(line.id))
        .forEach((line) => discardLocalPayments.add(line.id));
    } else if (incomingIds?.length) {
      const hasSinglePayment = localLines.some((line) => line.presetItemOrder == null &&
        !line.id.startsWith("preset:scheduled-"));
      if (localMarker?.isSkipped || hasSinglePayment) {
        blockedMarkers.add(key);
        incomingLines.forEach((line) => blockedPayments.add(line.id));
      } else {
        // Unskip is not a recorded claim; accept a whole incoming execution.
        forcedMarkers.add(key);
        incomingIds.forEach((id) => {
          const existing = localById.get(id);
          if (existing && paymentOccurrenceKey(existing) !== key) throw new Error("予定回の支払いIDが他の記録と重複しています。");
          forcedPayments.add(id);
        });
      }
      // Remove legacy unclaimed provisional rows, never a genuine single
      // payment or the recorded lines belonging to a retained claim.
      localLines.filter((line) => line.id.startsWith("preset:scheduled-"))
        .forEach((line) => discardLocalPayments.add(line.id));
    }
  }

  return { blockedMarkers, blockedPayments, forcedMarkers, forcedPayments, discardLocalPayments };
}

export function importPaymentBackup(data: PaymentExportData) {
  let ignoredPaymentIds: Set<string>;
  try {
    ignoredPaymentIds = validateRecurringPresetBackup(data);
  } catch (cause) {
    return Promise.reject(cause);
  }
  const changes: LocalDataChange[] = [];
  return runWriteTransaction<PaymentImportResult>(["groups", "categories", "paymentMethods", "recurringPayments", "recurringOccurrenceSkips", "paymentPresets", "payments", "settings", "outbox"], (transaction, complete, fail) => {
    let applied = 0;
    let skipped = 0;
    const requests = [
      ...data.groups.map((group) => ({ storeName: "groups" as const, value: normalizeGroup(group), upsert: "GROUP_UPSERT" as const, deleted: "GROUP_DELETE" as const })),
      ...data.categories.map((category) => ({ storeName: "categories" as const, value: category, upsert: "CATEGORY_UPSERT" as const, deleted: "CATEGORY_DELETE" as const })),
      ...data.paymentMethods.map((method) => ({ storeName: "paymentMethods" as const, value: withoutLocalSeed(method), upsert: "PAYMENT_METHOD_UPSERT" as const, deleted: undefined })),
      ...(data.recurringPayments ?? []).map((rule) => ({ storeName: "recurringPayments" as const, value: rule, upsert: "RECURRING_UPSERT" as const, deleted: "RECURRING_DELETE" as const })),
      ...(data.recurringOccurrenceSkips ?? []).map((skip) => ({ storeName: "recurringOccurrenceSkips" as const, value: skip, upsert: "RECURRING_SKIP_UPSERT" as const, deleted: undefined })),
      ...(data.paymentPresets ?? []).map((preset) => ({ storeName: "paymentPresets" as const, value: preset, upsert: "PRESET_UPSERT" as const, deleted: "PRESET_DELETE" as const })),
      ...data.payments.map((payment) => ({ storeName: "payments" as const, value: normalizePayment(payment), upsert: "PAYMENT_UPSERT" as const, deleted: "PAYMENT_DELETE" as const })),
    ];

    // Resolve settings against the groups that actually won the import's LWW merge.
    const finishSettings = () => {
      const request = transaction.objectStore("settings").get("local");
      request.onsuccess = () => {
        const current = request.result as UserSettings | undefined;
        const incoming = data.settings && isNewerImport(data.settings, current) ? data.settings : null;
        if (data.settings) {
          if (incoming) applied += 1;
          else skipped += 1;
        }
        const settings = incoming ?? current;
        if (!settings) return complete({ applied, skipped });
        resolveCurrentGroup(transaction, settings, (resolved) => {
          if (incoming || resolved !== current) {
            writeSettings(transaction, resolved);
            changes.push({ kind: "settings", entityId: resolved.id, source: "local" });
          }
          complete({ applied, skipped });
        }, fail);
      };
    };

    let pending = requests.length;
    let skipsResolved = false;
    const finishAll = () => {
      if (skipsResolved) return;
      skipsResolved = true;
      const skipsRequest = transaction.objectStore("recurringOccurrenceSkips").getAll();
      const paymentsRequest = transaction.objectStore("payments").getAll();
      let pendingReads = 2;
      let skips: RecurringOccurrenceSkip[] = [];
      let importedPayments: Payment[] = [];
      const finishRead = () => {
        pendingReads -= 1;
        if (pendingReads > 0) return;
        try {
          const paymentIds = new Set(importedPayments.map((payment) => payment.id));
          skips
            .filter((skip) => skip.isSkipped && !skip.recordedPaymentIds?.length && paymentIds.has(`recurring:${skip.recurringPaymentId}:${skip.occurrenceDate}`))
            .forEach((skip) => {
              const updated = { ...skip, isSkipped: false, updatedAt: nextTimestamp([skip]) };
              transaction.objectStore("recurringOccurrenceSkips").put(updated);
              addOutboxOperation(transaction, "RECURRING_SKIP_UPSERT", skip.id, updated);
              changes.push({ kind: "recurringOccurrenceSkips", entityId: skip.id, source: "local" });
            });
          finishSettings();
        } catch (cause) {
          fail(cause);
        }
      };
      skipsRequest.onsuccess = () => { skips = skipsRequest.result as RecurringOccurrenceSkip[]; finishRead(); };
      skipsRequest.onerror = () => fail(skipsRequest.error ?? new Error("Recurring skip lookup failed"));
      paymentsRequest.onsuccess = () => { importedPayments = paymentsRequest.result as Payment[]; finishRead(); };
      paymentsRequest.onerror = () => fail(paymentsRequest.error ?? new Error("Payment lookup failed"));
    };
    const finishRequest = () => {
      pending -= 1;
      if (pending === 0) finishAll();
    };

    const startRequests = () => {
      try {
        const plan = planOccurrenceImport(data, localMarkers, localPayments, ignoredPaymentIds);
        for (const id of plan.discardLocalPayments) {
          transaction.objectStore("payments").delete(id);
          changes.push({ kind: "payments", entityId: id, source: "local" });
        }
        for (const entry of localOutbox) {
          if ((entry.type === "PAYMENT_UPSERT" || entry.type === "PAYMENT_DELETE") &&
              plan.discardLocalPayments.has(entry.entityId)) transaction.objectStore("outbox").delete(entry.id);
        }
        if (requests.length === 0) return finishAll();
        requests.forEach(({ storeName, value, upsert, deleted }) => {
          if ((storeName === "recurringOccurrenceSkips" && plan.blockedMarkers.has(value.id)) ||
              (storeName === "payments" && plan.blockedPayments.has(value.id))) {
            skipped += 1;
            finishRequest();
            return;
          }
          const request = transaction.objectStore(storeName).get(value.id);
          request.onsuccess = () => {
            try {
              const current = request.result as typeof value | undefined;
              if (storeName === "groups") {
                const merged = mergeImportedGroup(value as Group, current as Group | undefined);
                if (!merged) {
                  skipped += 1;
                  finishRequest();
                  return;
                }
                transaction.objectStore(storeName).put(merged);
                addOutboxOperation(transaction, merged.deletedAt ? deleted : upsert, merged.id, merged);
                changes.push({ kind: storeName, entityId: merged.id, source: "local" });
                applied += 1;
                finishRequest();
                return;
              }
              if (storeName === "paymentPresets") {
                const merged = mergeImportedPreset(value as PaymentPreset, current as PaymentPreset | undefined);
                if (!merged) {
                  skipped += 1;
                  finishRequest();
                  return;
                }
                transaction.objectStore(storeName).put(merged);
                addOutboxOperation(transaction, merged.deletedAt ? deleted : upsert, merged.id, merged);
                changes.push({ kind: storeName, entityId: merged.id, source: "local" });
                applied += 1;
                finishRequest();
                return;
              }
              const forcedMarker = storeName === "recurringOccurrenceSkips" && plan.forcedMarkers.has(value.id);
              const forcedPayment = storeName === "payments" && plan.forcedPayments.has(value.id);
              const recordedLine = storeName === "payments" && (value as Payment).id.startsWith("preset:scheduled-");
              const existingPayment = current as Payment | undefined;
              const deletedRecordedLine = recordedLine && Boolean(existingPayment?.deletedAt) && !(value as Payment).deletedAt;
              const genuineDelete = recordedLine && Boolean((value as Payment).deletedAt) && !existingPayment?.deletedAt;
              if (deletedRecordedLine || (!forcedMarker && !forcedPayment && !genuineDelete && !isNewerImport(value, current))) {
                skipped += 1;
                finishRequest();
                return;
              }

              const savedOrder = storeName === "payments" ? (current as Payment | undefined)?.presetItemOrder : null;
              const incoming = storeName === "recurringPayments"
                ? withPreviousSchedule(value, current as RecurringPayment | undefined)
                : forcedMarker && current && !isNewerImport(value, current)
                  ? { ...value, updatedAt: nextTimestamp([current]) }
                  : savedOrder == null ? value : { ...value, presetItemOrder: savedOrder };
              transaction.objectStore(storeName).put(incoming);
              const operation = "deletedAt" in incoming && incoming.deletedAt && deleted ? deleted : upsert;
              addOutboxOperation(transaction, operation, incoming.id, incoming);
              changes.push({ kind: storeName, entityId: value.id, source: "local" });
              applied += 1;
              finishRequest();
            } catch (cause) {
              fail(cause);
            }
          };
          request.onerror = () => fail(request.error ?? new Error("Import lookup failed"));
        });
      } catch (cause) {
        fail(cause);
      }
    };

    let localMarkers: RecurringOccurrenceSkip[] = [];
    let localPayments: Payment[] = [];
    let localOutbox: OutboxEntry[] = [];
    let pendingReads = 3;
    const read = <T>(request: IDBRequest<T>, collect: (value: T) => void) => {
      request.onsuccess = () => {
        collect(request.result);
        if (--pendingReads === 0) startRequests();
      };
      request.onerror = () => fail(request.error ?? new Error("Import occurrence lookup failed"));
    };
    read(transaction.objectStore("recurringOccurrenceSkips").getAll(), (value) => { localMarkers = value as RecurringOccurrenceSkip[]; });
    read(transaction.objectStore("payments").getAll(), (value) => { localPayments = value as Payment[]; });
    read(transaction.objectStore("outbox").getAll(), (value) => { localOutbox = value as OutboxEntry[]; });
  }).then((result) => {
    if (changes.length > 0) {
      notifyOutboxChanged();
      changes.forEach(notifyLocalDataChanged);
    }
    return result;
  });
}

export function seedDefaultData() {
  // Read and insert in one transaction: concurrent initializations or remote
  // applications cannot overwrite rows created between a read and a write.
  return runWriteTransaction<void>(["paymentMethods", "settings", "syncState"], (transaction, complete, fail) => {
    const methods = transaction.objectStore("paymentMethods");
    const settings = transaction.objectStore("settings");
    const syncState = transaction.objectStore("syncState");
    const timestamp = now();
    let remaining = 3;
    const read = <T>(request: IDBRequest<T>, initialize: (value: T) => void) => {
      request.onsuccess = () => {
        try {
          initialize(request.result);
          if (--remaining === 0) complete(undefined);
        } catch (cause) {
          fail(cause);
        }
      };
      request.onerror = () => fail(request.error ?? new Error("Initial data lookup failed"));
    };

    read(methods.count(), (count) => {
      if (count !== 0) return;
      defaultPaymentMethods.forEach((name, index) => {
        methods.add({
          id: `default-method-${index}`,
          name,
          sortOrder: index,
          isActive: true,
          createdAt: timestamp,
          updatedAt: timestamp,
          deletedAt: null,
          localDefaultSeededAt: timestamp,
        } satisfies StoredPaymentMethod);
      });
    });
    read(settings.get("local"), (existing) => {
      if (!existing) settings.add({ id: "local", currentGroupId: null, createdAt: timestamp, updatedAt: timestamp } satisfies UserSettings);
    });
    read(syncState.get("default"), (existing) => {
      if (!existing) syncState.add({
        id: "default",
        cursor: null,
        lastSyncedAt: null,
        migrationConfirmed: false,
        syncOwnerUserId: null,
      } satisfies SyncState);
    });
  });
}

export async function listPayments(includeDeleted = false) {
  const payments = (await getAll<Payment>("payments")).filter((payment) => includeDeleted || !payment.deletedAt).map(normalizePayment);
  return payments.sort(comparePayments);
}

export function getPayment(id: string) {
  return get<Payment>("payments", id).then((payment) => payment ? normalizePayment(payment) : undefined);
}

export function savePayment(payment: Payment) {
  if (!isPaymentAmount(payment.amount)) return Promise.reject(new Error("金額は0円以上の整数で入力してください。"));
  const normalized = normalizePayment(payment);
  if (Boolean(normalized.recurringPaymentId) !== Boolean(normalized.recurringOccurrenceDate)) {
    return Promise.reject(new Error("定期支払いの予定回IDと予定日は両方必要です。"));
  }
  if (normalized.recurringPaymentId && normalized.presetItemOrder == null) {
    try {
      if (normalized.id !== recurringPaymentId(normalized.recurringPaymentId, normalized.recurringOccurrenceDate!)) {
        return Promise.reject(new Error("定期支払いの予定回IDが一致しません。"));
      }
    } catch {
      return Promise.reject(new Error("定期支払いの予定日が正しくありません。"));
    }
  }
  if (!normalized.recurringPaymentId) return saveWithOutbox("payments", "PAYMENT_UPSERT", normalized);

  // A recurring occurrence's deterministic ID may be submitted by multiple
  // tabs. Never overwrite another record or resurrect a logically deleted one.
  let clearedSkipId: string | undefined;
  return runWriteTransaction<Payment>(["payments", "recurringOccurrenceSkips", "outbox"], (transaction, complete, fail) => {
    const request = transaction.objectStore("payments").get(normalized.id);
    request.onsuccess = () => {
      try {
        const previous = request.result as Payment | undefined;
        if (previous && (previous.createdAt !== normalized.createdAt ||
          previous.recurringPaymentId !== normalized.recurringPaymentId ||
          previous.recurringOccurrenceDate !== normalized.recurringOccurrenceDate ||
          (Boolean(previous.deletedAt) && !normalized.deletedAt))) {
          throw new Error("この予定回はすでに記録済みです。履歴を確認してください。");
        }
        const finish = () => {
          transaction.objectStore("payments").put(normalized);
          addOutboxOperation(transaction, normalized.deletedAt ? "PAYMENT_DELETE" : "PAYMENT_UPSERT", normalized.id, normalized);
          complete(normalized);
        };
        const skipId = recurringOccurrenceSkipId(normalized.recurringPaymentId!, normalized.recurringOccurrenceDate!);
        const skipRequest = transaction.objectStore("recurringOccurrenceSkips").get(skipId);
        skipRequest.onsuccess = () => {
          try {
            const skip = skipRequest.result as RecurringOccurrenceSkip | undefined;
            if (skip?.recordedPaymentIds?.length && !skip.recordedPaymentIds.includes(normalized.id)) {
              throw new Error("この予定回はプリセットから記録済みです。");
            }
            if (normalized.presetItemOrder != null && !skip?.recordedPaymentIds?.includes(normalized.id)) {
              throw new Error("予定回のプリセット明細は一括で記録してください。");
            }
            if (skip?.isSkipped && !skip.recordedPaymentIds?.length) {
              const updated = { ...skip, isSkipped: false, updatedAt: nextTimestamp([skip]), deletedAt: null };
              transaction.objectStore("recurringOccurrenceSkips").put(updated);
              addOutboxOperation(transaction, "RECURRING_SKIP_UPSERT", skipId, updated);
              clearedSkipId = skipId;
            }
            finish();
          } catch (cause) {
            fail(cause);
          }
        };
        skipRequest.onerror = () => fail(skipRequest.error ?? new Error("Recurring skip lookup failed"));
      } catch (cause) {
        fail(cause);
      }
    };
    request.onerror = () => fail(request.error ?? new Error("Recurring payment lookup failed"));
  }).then((saved) => {
    notifyOutboxChanged();
    notifyLocalDataChanged({ kind: "payments", entityId: saved.id, source: "local" });
    if (clearedSkipId) notifyLocalDataChanged({ kind: "recurringOccurrenceSkips", entityId: clearedSkipId, source: "local" });
    return saved;
  });
}

export type PaymentBulkUpdate = {
  groupId?: string | null;
  categoryId?: string | null;
  paymentMethodId?: string;
  delete?: boolean;
};

export type PaymentBulkUpdateResult = {
  updated: number;
};

export function bulkUpdatePayments(paymentIds: readonly string[], update: PaymentBulkUpdate) {
  const ids = new Set(paymentIds.filter((id) => id.trim().length > 0));
  const hasGroupUpdate = Object.prototype.hasOwnProperty.call(update, "groupId");
  const hasCategoryUpdate = Object.prototype.hasOwnProperty.call(update, "categoryId");
  const hasMethodUpdate = Object.prototype.hasOwnProperty.call(update, "paymentMethodId");
  const shouldDelete = update.delete === true;

  if (ids.size === 0 || (!hasGroupUpdate && !hasCategoryUpdate && !hasMethodUpdate && !shouldDelete)) return Promise.resolve({ updated: 0 });
  if (hasMethodUpdate && (!update.paymentMethodId || update.paymentMethodId.trim().length === 0)) return Promise.reject(new Error("支払い方法を指定してください。"));
  const changes: LocalDataChange[] = [];

  return runWriteTransaction<LocalDataChange[]>(["payments", "outbox"], (transaction, complete, fail) => {
    const request = transaction.objectStore("payments").getAll();
    request.onsuccess = () => {
      try {
        const timestamp = now();
        const selected = (request.result as Payment[]).filter((payment) => ids.has(payment.id) && !payment.deletedAt);
        selected.forEach((payment) => {
          const nextPayment: Payment = { ...normalizePayment(payment), updatedAt: timestamp };
          if (hasGroupUpdate) nextPayment.groupId = update.groupId ?? null;
          if (hasCategoryUpdate) nextPayment.categoryId = update.categoryId ?? null;
          if (hasMethodUpdate) nextPayment.paymentMethodId = update.paymentMethodId as string;
          if (shouldDelete) nextPayment.deletedAt = timestamp;
          transaction.objectStore("payments").put(nextPayment);
          addOutboxOperation(transaction, shouldDelete ? "PAYMENT_DELETE" : "PAYMENT_UPSERT", nextPayment.id, nextPayment);
          changes.push({ kind: "payments", entityId: nextPayment.id, source: "local" });
        });
        complete(changes);
      } catch (cause) {
        fail(cause);
      }
    };
    request.onerror = () => fail(request.error ?? new Error("Payment lookup failed"));
  }).then((localChanges) => {
    if (localChanges.length > 0) {
      notifyOutboxChanged();
      localChanges.forEach(notifyLocalDataChanged);
    }
    return { updated: localChanges.length };
  });
}

export function removePayment(id: string) {
  return runWriteTransaction(["payments", "outbox"], (transaction, complete, fail) => {
    const request = transaction.objectStore("payments").get(id);
    request.onsuccess = () => {
      try {
        const payment = request.result as Payment | undefined;
        if (!payment) {
          complete(undefined);
          return;
        }
        const deleted = { ...normalizePayment(payment), deletedAt: now(), updatedAt: now() };
        transaction.objectStore("payments").put(deleted);
        addOutboxOperation(transaction, "PAYMENT_DELETE", id, deleted);
        complete(undefined);
      } catch (cause) {
        fail(cause);
      }
    };
    request.onerror = () => fail(request.error ?? new Error("Payment lookup failed"));
  }).then((removed) => {
    notifyOutboxChanged();
    notifyLocalDataChanged({ kind: "payments", entityId: id, source: "local" });
    return removed;
  });
}

/** Archived categories remain in the catalog to label older payments. */
export async function listCategories(includeArchived = false) {
  const categories = await getAll<Category>("categories");
  return categories
    .filter((category) => includeArchived || (category.isActive && !category.deletedAt))
    .sort((a, b) => a.name.localeCompare(b.name, "ja") || a.id.localeCompare(b.id));
}

export function getCategory(id: string) {
  return get<Category>("categories", id);
}

export function saveCategory(category: Category) {
  return saveWithOutbox("categories", category.deletedAt ? "CATEGORY_DELETE" : "CATEGORY_UPSERT", category);
}

/** Archived rules remain synced; previous occurrence links are never erased. */
function normalizeRecurringPayment(rule: RecurringPayment): RecurringPayment {
  const recordingMode = rule.presetId ? "confirm" : rule.recordingMode === "automatic" || rule.recordingMode === "confirm"
    ? rule.recordingMode
    : defaultRecordingMode(rule.amountType);
  return rule.amountType === "variable"
    ? { ...rule, recordingMode: "confirm" }
    : { ...rule, recordingMode };
}

export async function listRecurringPayments(includeArchived = false) {
  const rules = await getAll<RecurringPayment>("recurringPayments");
  return rules
    .map(normalizeRecurringPayment)
    .filter((rule) => includeArchived || (rule.isActive && !rule.deletedAt))
    .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.name.localeCompare(b.name, "ja") || a.id.localeCompare(b.id));
}

export function getRecurringPayment(id: string) {
  return get<RecurringPayment>("recurringPayments", id).then((rule) => rule ? normalizeRecurringPayment(rule) : undefined);
}

export function saveRecurringPayment(rule: RecurringPayment, expectedUpdatedAt?: string) {
  if (rule.amount === null ? rule.amountType === "fixed" : !isPaymentAmount(rule.amount)) {
    return Promise.reject(new Error("金額は0円以上の整数で入力してください。"));
  }
  if (!isRecurringFrequency(rule.frequency) || !isRecurringSchedule(rule.frequency, rule.schedule)) {
    return Promise.reject(new Error("繰り返しの設定が正しくありません。"));
  }
  if (!isCivilDate(rule.startDate) || (rule.endDate !== null && (!isCivilDate(rule.endDate) || rule.endDate < rule.startDate))) {
    return Promise.reject(new Error("開始日・終了日の指定を確認してください。"));
  }
  const normalized = normalizeRecurringPayment(rule);
  return runWriteTransaction<RecurringPayment>(["recurringPayments", "outbox"], (transaction, complete, fail) => {
    const store = transaction.objectStore("recurringPayments");
    const request = store.get(normalized.id);
    request.onsuccess = () => {
      try {
        const current = request.result as RecurringPayment | undefined;
        if (current && expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
          throw new Error("別のタブでこのルールが変更されました。最新の内容を読み込んでから編集し直してください。");
        }
        if (normalized.presetId && normalized.recordingMode !== "confirm") throw new Error("プリセットを使うルールは確認して記録してください。");
        store.put(normalized);
        addOutboxOperation(transaction, normalized.deletedAt ? "RECURRING_DELETE" : "RECURRING_UPSERT", normalized.id, normalized);
        complete(normalized);
      } catch (cause) {
        fail(cause);
      }
    };
    request.onerror = () => fail(request.error ?? new Error("Recurring rule lookup failed"));
  }).then((saved) => {
    notifyOutboxChanged();
    notifyLocalDataChanged({ kind: "recurringPayments", entityId: saved.id, source: "local" });
    return saved;
  });
}

/** Logical removal prevents future scheduling but preserves already posted Payments. */
export function removeRecurringPayment(id: string) {
  return runWriteTransaction(["recurringPayments", "outbox"], (transaction, complete, fail) => {
    const request = transaction.objectStore("recurringPayments").get(id);
    request.onsuccess = () => {
      try {
        const rule = request.result as RecurringPayment | undefined;
        if (!rule || rule.deletedAt) {
          complete(false);
          return;
        }
        const timestamp = now();
        const removed = { ...rule, isActive: false, updatedAt: timestamp, deletedAt: timestamp };
        transaction.objectStore("recurringPayments").put(removed);
        addOutboxOperation(transaction, "RECURRING_DELETE", id, removed);
        complete(true);
      } catch (cause) {
        fail(cause);
      }
    };
    request.onerror = () => fail(request.error ?? new Error("Recurring rule lookup failed"));
  }).then((removed) => {
    if (removed) {
      notifyOutboxChanged();
      notifyLocalDataChanged({ kind: "recurringPayments", entityId: id, source: "local" });
    }
    return removed;
  });
}

export async function listRecurringOccurrenceSkips(includeUnskipped = false) {
  const skips = await getAll<RecurringOccurrenceSkip>("recurringOccurrenceSkips");
  return skips.filter((skip) => includeUnskipped || skip.isSkipped);
}

export function getRecurringOccurrenceSkip(id: string) {
  return get<RecurringOccurrenceSkip>("recurringOccurrenceSkips", id);
}

export function setRecurringOccurrenceSkipped(ruleId: string, occurrenceDate: string, isSkipped: boolean) {
  const id = recurringOccurrenceSkipId(ruleId, occurrenceDate);
  return runWriteTransaction<RecurringOccurrenceSkip | undefined>(["recurringOccurrenceSkips", "payments", "outbox"], (transaction, complete, fail) => {
    const store = transaction.objectStore("recurringOccurrenceSkips");
    const request = store.get(id);
    request.onsuccess = () => {
      const apply = () => {
        try {
          const current = request.result as RecurringOccurrenceSkip | undefined;
          if (current?.recordedPaymentIds?.length) {
            throw new Error("この予定回はプリセットから記録済みです。");
          }
          if (!current && !isSkipped) {
            complete(undefined);
            return;
          }
          if (current?.isSkipped === isSkipped) {
            complete(current);
            return;
          }
          const timestamp = current ? nextTimestamp([current]) : now();
          const saved: RecurringOccurrenceSkip = current
            ? { ...current, isSkipped, updatedAt: timestamp, deletedAt: null }
            : {
              id,
              recurringPaymentId: ruleId,
              occurrenceDate,
              isSkipped: true,
              createdAt: timestamp,
              updatedAt: timestamp,
              deletedAt: null,
            };
          store.put(saved);
          addOutboxOperation(transaction, "RECURRING_SKIP_UPSERT", id, saved);
          complete(saved);
        } catch (cause) {
          fail(cause);
        }
      };
      if (!isSkipped) {
        apply();
        return;
      }
      // A recorded Payment is authoritative; never hide it with a stale skip.
      const paymentRequest = transaction.objectStore("payments").getAll();
      paymentRequest.onsuccess = () => {
        if ((paymentRequest.result as Payment[]).some((payment) => payment.recurringPaymentId === ruleId && payment.recurringOccurrenceDate === occurrenceDate)) {
          complete(undefined);
          return;
        }
        apply();
      };
      paymentRequest.onerror = () => fail(paymentRequest.error ?? new Error("Recurring payment lookup failed"));
    };
    request.onerror = () => fail(request.error ?? new Error("Recurring skip lookup failed"));
  }).then((saved) => {
    if (saved) {
      notifyOutboxChanged();
      notifyLocalDataChanged({ kind: "recurringOccurrenceSkips", entityId: saved.id, source: "local" });
    }
    return saved;
  });
}

/** Archived presets remain available for editing and JSON backup. */
export async function listPaymentPresets(includeArchived = false) {
  const presets = await getAll<PaymentPreset>("paymentPresets");
  return presets
    .filter((preset) => includeArchived || (preset.isActive && !preset.deletedAt))
    .sort((a, b) => a.name.localeCompare(b.name, "ja") || a.id.localeCompare(b.id));
}

export function getPaymentPreset(id: string) {
  return get<PaymentPreset>("paymentPresets", id);
}

/**
 * Save preset content without letting a stale editor resurrect an archive or
 * tombstone. The latest row is re-read in the same transaction and only the
 * name/items are applied; archive state always follows the latest row.
 */
export function savePaymentPreset(preset: PaymentPreset) {
  if (preset.items.some((item) => !isPaymentAmount(item.amount))) {
    return Promise.reject(new Error("金額は0円以上の整数で入力してください。"));
  }
  return runWriteTransaction<PaymentPreset>(["paymentPresets", "outbox"], (transaction, complete, fail) => {
    const store = transaction.objectStore("paymentPresets");
    const request = store.get(preset.id);
    request.onsuccess = () => {
      try {
        const current = request.result as PaymentPreset | undefined;
        if (current?.deletedAt) throw new Error("削除済みのプリセットは編集できません。");
        const saved: PaymentPreset = current
          ? {
            ...current,
            name: preset.name,
            items: preset.items,
            updatedAt: nextTimestamp([current, preset]),
          }
          : {
            ...preset,
            statusUpdatedAt: preset.statusUpdatedAt ?? preset.updatedAt,
          };
        store.put(saved);
        addOutboxOperation(transaction, saved.deletedAt ? "PRESET_DELETE" : "PRESET_UPSERT", saved.id, saved);
        complete(saved);
      } catch (cause) {
        fail(cause);
      }
    };
    request.onerror = () => fail(request.error ?? new Error("Payment preset lookup failed"));
  }).then((saved) => {
    notifyOutboxChanged();
    notifyLocalDataChanged({ kind: "paymentPresets", entityId: saved.id, source: "local" });
    return saved;
  });
}

export function setPaymentPresetActive(id: string, isActive: boolean) {
  return runWriteTransaction<boolean>(["paymentPresets", "outbox"], (transaction, complete, fail) => {
    const request = transaction.objectStore("paymentPresets").get(id);
    request.onsuccess = () => {
      try {
        const preset = request.result as PaymentPreset | undefined;
        if (!preset || preset.deletedAt) {
          complete(false);
          return;
        }
        if (preset.isActive !== isActive) {
          const timestamp = nextTimestamp([preset]);
          const updated = { ...preset, isActive, updatedAt: timestamp, statusUpdatedAt: timestamp };
          transaction.objectStore("paymentPresets").put(updated);
          addOutboxOperation(transaction, "PRESET_UPSERT", id, updated);
        }
        complete(true);
      } catch (cause) {
        fail(cause);
      }
    };
    request.onerror = () => fail(request.error ?? new Error("Payment preset lookup failed"));
  }).then((changed) => {
    if (changed) {
      notifyOutboxChanged();
      notifyLocalDataChanged({ kind: "paymentPresets", entityId: id, source: "local" });
    }
    return changed;
  });
}

/**
 * Record every included line as an independent Payment in one IndexedDB
 * transaction. The stored preset and latest catalogs are re-read inside that
 * transaction, so a stale tab cannot execute an archived/changed definition.
 * `executionId` makes retries deterministic.
 */
export function executePaymentPreset({
  preset,
  items,
  executionId,
  paidAt,
  timestamp,
}: {
  preset: PaymentPreset;
  items: readonly ResolvedPresetItem[];
  executionId: string;
  paidAt: string;
  timestamp: string;
}) {
  return runWriteTransaction<Payment[]>(["payments", "paymentPresets", "paymentMethods", "groups", "categories", "outbox"], (transaction, complete, fail) => {
    let pending = 5;
    let storedPreset: PaymentPreset | undefined;
    let presets: PaymentPreset[] = [];
    let paymentMethods: PaymentMethod[] = [];
    let groups: Group[] = [];
    let categories: Category[] = [];
    let existingPayments: Payment[] = [];
    const finishRead = () => {
      pending -= 1;
      if (pending > 0) return;
      try {
        storedPreset = presets.find((candidate) => candidate.id === preset.id);
        if (!storedPreset || !storedPreset.isActive || storedPreset.deletedAt) {
          throw new Error("アーカイブ済みのプリセットは登録できません。");
        }
        if (storedPreset.updatedAt !== preset.updatedAt || storedPreset.statusUpdatedAt !== preset.statusUpdatedAt) {
          throw new Error("プリセットが変更されました。画面を再読み込みしてください。");
        }
        const overrides = Object.fromEntries(items.map((item) => [item.itemId, {
          included: item.included,
          amount: item.amount,
        }]));
        const resolved = resolvePresetItems(storedPreset, { paymentMethods, groups, categories }, overrides);
        const payments = buildPresetPayments({ items: resolved, executionId, paidAt, timestamp });
        const ids = new Set(payments.map((payment) => payment.id));
        const existing = new Map(existingPayments
          .filter((payment) => ids.has(payment.id))
          .map((payment) => [payment.id, payment]));
        if (existing.size > 0) {
          if (existing.size !== payments.length) throw new Error("プリセットの登録状態が不整合です。画面を再読み込みしてください。");
          complete(payments.map((payment) => existing.get(payment.id)!));
          return;
        }
        const store = transaction.objectStore("payments");
        payments.forEach((payment) => {
          store.put(payment);
          addOutboxOperation(transaction, "PAYMENT_UPSERT", payment.id, payment);
        });
        complete(payments);
      } catch (cause) {
        fail(cause);
      }
    };
    const readAll = <T>(storeName: StoreName, onSuccess: (values: T[]) => void) => {
      const request = transaction.objectStore(storeName).getAll();
      request.onsuccess = () => {
        onSuccess(request.result as T[]);
        finishRead();
      };
      request.onerror = () => fail(request.error ?? new Error(`${storeName} lookup failed`));
    };
    readAll<PaymentPreset>("paymentPresets", (values) => { presets = values; });
    readAll<PaymentMethod>("paymentMethods", (values) => { paymentMethods = values; });
    readAll<Group>("groups", (values) => { groups = values; });
    readAll<Category>("categories", (values) => { categories = values; });
    readAll<Payment>("payments", (values) => { existingPayments = values; });
  }).then((saved) => {
    notifyOutboxChanged();
    saved.forEach((payment) => notifyLocalDataChanged({ kind: "payments", entityId: payment.id, source: "local" }));
    return saved;
  });
}

/**
 * Confirm one scheduled preset occurrence atomically on this device.
 * The marker and every Payment are appended to the Outbox in a single
 * transaction; the server applies that ordered Push in one transaction too.
 */
export function executeRecurringPresetOccurrence({
  rule, preset, items, occurrenceDate, paidAt, timestamp,
}: {
  rule: RecurringPayment;
  preset: PaymentPreset;
  items: ResolvedPresetItem[];
  occurrenceDate: string;
  paidAt: string;
  timestamp: string;
}) {
  if (!isCivilDate(occurrenceDate) || rule.presetId !== preset.id || rule.recordingMode !== "confirm" ||
    !occurrencesThrough(rule, occurrenceDate, occurrenceDate).includes(occurrenceDate)) {
    return Promise.reject(new Error("この予定回にはプリセットを使えません。"));
  }
  return runWriteTransaction<Payment[]>([
    "payments", "recurringPayments", "recurringOccurrenceSkips", "paymentPresets",
    "paymentMethods", "groups", "categories", "outbox",
  ], (transaction, complete, fail) => {
    let remaining = 7;
    let storedRule: RecurringPayment | undefined;
    let storedPreset: PaymentPreset | undefined;
    let marker: RecurringOccurrenceSkip | undefined;
    let allPayments: Payment[] = [];
    let methods: PaymentMethod[] = [];
    let groups: Group[] = [];
    let categories: Category[] = [];
    const markerId = recurringOccurrenceSkipId(rule.id, occurrenceDate);
    const read = <T>(request: IDBRequest<T>, callback: (value: T) => void) => {
      request.onsuccess = () => {
        try {
          callback(request.result);
          if (--remaining !== 0) return;
          if (!storedRule || !storedRule.isActive || storedRule.deletedAt ||
              storedRule.presetId !== preset.id || storedRule.recordingMode !== "confirm" ||
              storedRule.updatedAt !== rule.updatedAt ||
              !occurrencesThrough(storedRule, occurrenceDate, occurrenceDate).includes(occurrenceDate)) {
            throw new Error("定期ルールが変更されました。再読み込みしてください。");
          }
          if (!storedPreset || !storedPreset.isActive || storedPreset.deletedAt ||
              !isSamePresetRevision(storedPreset, preset)) {
            throw new Error("プリセットが変更・停止されました。再読み込みしてください。");
          }
          // Every line must have been shown in the confirmation, including
          // explicitly excluded ones. Never default a missing line to included.
          if (items.length !== preset.items.length ||
              items.some((item, index) => item.itemId !== preset.items[index].id)) {
            throw new Error("プリセットの全明細を確認し直してください。");
          }
          if (marker?.isSkipped || marker?.recordedPaymentIds?.length ||
              allPayments.some((payment) => payment.recurringPaymentId === rule.id && payment.recurringOccurrenceDate === occurrenceDate)) {
            throw new Error("この予定回は記録済み、またはスキップ済みです。");
          }
          const overrides = Object.fromEntries(items.map((item) => [item.itemId, {
            included: item.included, amount: item.amount,
          }]));
          const resolved = resolvePresetItems(storedPreset, { paymentMethods: methods, groups, categories }, overrides);
          const payments = buildPresetPayments({
            items: resolved, executionId: `scheduled-${rule.id}-${occurrenceDate}`,
            paidAt, timestamp,
          }).map((payment) => ({
            ...payment, recurringPaymentId: rule.id, recurringOccurrenceDate: occurrenceDate,
          }));
          if (payments.some((payment) => payment.id.length > 200)) throw new Error("支払いIDが長すぎます。");
          const record: RecurringOccurrenceSkip = {
            id: markerId, recurringPaymentId: rule.id, occurrenceDate,
            isSkipped: true, recordedPaymentIds: payments.map((payment) => payment.id),
            createdAt: marker?.createdAt ?? timestamp,
            updatedAt: marker ? nextTimestamp([marker]) : timestamp,
            deletedAt: null,
          };
          transaction.objectStore("recurringOccurrenceSkips").put(record);
          addOutboxOperation(transaction, "RECURRING_SKIP_UPSERT", markerId, record);
          payments.forEach((payment) => {
            transaction.objectStore("payments").put(payment);
            addOutboxOperation(transaction, "PAYMENT_UPSERT", payment.id, payment);
          });
          complete(payments);
        } catch (cause) {
          fail(cause);
        }
      };
      request.onerror = () => fail(request.error ?? new Error("予定回を読み込めませんでした。"));
    };
    read(transaction.objectStore("recurringPayments").get(rule.id), (value) => { storedRule = value as RecurringPayment | undefined; });
    read(transaction.objectStore("paymentPresets").get(preset.id), (value) => { storedPreset = value as PaymentPreset | undefined; });
    read(transaction.objectStore("recurringOccurrenceSkips").get(markerId), (value) => { marker = value as RecurringOccurrenceSkip | undefined; });
    read(transaction.objectStore("payments").getAll(), (value) => { allPayments = value as Payment[]; });
    read(transaction.objectStore("paymentMethods").getAll(), (value) => { methods = value as PaymentMethod[]; });
    read(transaction.objectStore("groups").getAll(), (value) => { groups = value as Group[]; });
    read(transaction.objectStore("categories").getAll(), (value) => { categories = value as Category[]; });
  }).then((saved) => {
    notifyOutboxChanged();
    notifyLocalDataChanged({ kind: "recurringOccurrenceSkips", entityId: recurringOccurrenceSkipId(rule.id, occurrenceDate), source: "local" });
    saved.forEach((payment) => notifyLocalDataChanged({ kind: "payments", entityId: payment.id, source: "local" }));
    return saved;
  });
}

/** Logical deletion only: references from historical payments are retained. */
export function removeCategory(id: string) {
  return runWriteTransaction(["categories", "outbox"], (transaction, complete, fail) => {
    const request = transaction.objectStore("categories").get(id);
    request.onsuccess = () => {
      try {
        const category = request.result as Category | undefined;
        if (!category || category.deletedAt) {
          complete(false);
          return;
        }
        const timestamp = now();
        const deleted: Category = { ...category, isActive: false, deletedAt: timestamp, updatedAt: timestamp };
        transaction.objectStore("categories").put(deleted);
        addOutboxOperation(transaction, "CATEGORY_DELETE", id, deleted);
        complete(true);
      } catch (cause) {
        fail(cause);
      }
    };
    request.onerror = () => fail(request.error ?? new Error("Category lookup failed"));
  }).then((removed) => {
    if (removed) {
      notifyOutboxChanged();
      notifyLocalDataChanged({ kind: "categories", entityId: id, source: "local" });
    }
    return removed;
  });
}

/** Old IndexedDB rows predate the independent group status version. */
function normalizeGroup(group: Group): Group {
  return typeof group.statusUpdatedAt === "string"
    ? group
    : { ...group, statusUpdatedAt: group.updatedAt };
}

export async function listAllGroups() {
  const groups = (await getAll<Group>("groups"))
    .filter((group) => !group.deletedAt)
    .map(normalizeGroup);
  return groups.sort((a, b) => a.name.localeCompare(b.name, "ja"));
}

export async function listGroups() {
  return (await listAllGroups()).filter((group) => group.status === "active");
}

export function setGroupStatus(id: string, status: Group["status"]) {
  return runWriteTransaction<LocalDataChange[]>(["groups", "settings", "outbox"], (transaction, complete, fail) => {
    const groups = transaction.objectStore("groups");
    const request = groups.get(id);
    const current = transaction.objectStore("settings").get("local");
    current.onsuccess = () => {
      try {
        const group = request.result as Group | undefined;
        if (!group || group.deletedAt) throw new Error("グループが見つかりません。");
        const settings = current.result as UserSettings | undefined;
        const changes: LocalDataChange[] = [];
        if (group.status !== status) {
          const timestamp = nextTimestamp([group]);
          // Move the name version and status version together so remote
          // clients see the transition, while keeping the status itself
          // independently orderable against concurrent renames.
          const updated = { ...normalizeGroup(group), status, updatedAt: timestamp, statusUpdatedAt: timestamp };
          groups.put(updated);
          addOutboxOperation(transaction, "GROUP_UPSERT", id, updated);
          changes.push({ kind: "groups", entityId: id, source: "local" });
        }
        if (status === "archived" && settings?.currentGroupId === id) {
          writeSettings(transaction, clearCurrentGroup(settings));
          changes.push({ kind: "settings", entityId: settings.id, source: "local" });
        }
        complete(changes);
      } catch (cause) {
        fail(cause);
      }
    };
  }).then((changes) => {
    if (changes.length) notifyOutboxChanged();
    changes.forEach(notifyLocalDataChanged);
  });
}

export function getGroup(id: string) {
  return get<Group>("groups", id).then((group) => group ? normalizeGroup(group) : undefined);
}

export function saveGroup(group: Group) {
  return saveWithOutbox("groups", "GROUP_UPSERT", group);
}

export function removeGroup(id: string) {
  return runWriteTransaction<LocalDataChange[]>(["groups", "payments", "recurringPayments", "paymentPresets", "settings", "outbox"], (transaction, complete, fail) => {
    const groupRequest = transaction.objectStore("groups").get(id);
    const paymentsRequest = transaction.objectStore("payments").getAll();
    const recurringRequest = transaction.objectStore("recurringPayments").getAll();
    const presetsRequest = transaction.objectStore("paymentPresets").getAll();
    const settingsRequest = transaction.objectStore("settings").get("local");
    let group: Group | undefined;
    let payments: Payment[] = [];
    let recurringRules: RecurringPayment[] = [];
    let paymentPresets: PaymentPreset[] = [];
    let settings: UserSettings | undefined;
    const changes: LocalDataChange[] = [];
    let pendingRequests = 5;

    const finishRead = () => {
      pendingRequests -= 1;
      if (pendingRequests > 0) return;

      try {
        if (!group) {
          complete([]);
          return;
        }

        const timestamp = now();
        const groupTimestamp = nextTimestamp([normalizeGroup(group)]);
        payments
          .filter((payment) => payment.groupId === id && !payment.deletedAt)
          .forEach((payment) => {
            const ungrouped = { ...normalizePayment(payment), groupId: null, updatedAt: timestamp };
            transaction.objectStore("payments").put(ungrouped);
            addOutboxOperation(transaction, "PAYMENT_UPSERT", payment.id, ungrouped);
            changes.push({ kind: "payments", entityId: payment.id, source: "local" });
          });

        recurringRules
          .filter((rule) => rule.groupId === id && !rule.deletedAt)
          .forEach((rule) => {
            const ungrouped = { ...rule, groupId: null, updatedAt: timestamp };
            transaction.objectStore("recurringPayments").put(ungrouped);
            addOutboxOperation(transaction, "RECURRING_UPSERT", rule.id, ungrouped);
            changes.push({ kind: "recurringPayments", entityId: rule.id, source: "local" });
          });

        paymentPresets
          .filter((preset) => !preset.deletedAt && preset.items.some((item) => item.groupId === id))
          .forEach((preset) => {
            const ungrouped = {
              ...preset,
              items: preset.items.map((item) => item.groupId === id ? { ...item, groupId: null } : item),
              updatedAt: nextTimestamp([preset]),
            };
            transaction.objectStore("paymentPresets").put(ungrouped);
            addOutboxOperation(transaction, "PRESET_UPSERT", preset.id, ungrouped);
            changes.push({ kind: "paymentPresets", entityId: preset.id, source: "local" });
          });

        const deleted = { ...normalizeGroup(group), status: "archived" as const, deletedAt: groupTimestamp, updatedAt: groupTimestamp, statusUpdatedAt: groupTimestamp };
        transaction.objectStore("groups").put(deleted);
        addOutboxOperation(transaction, "GROUP_DELETE", id, deleted);
        changes.push({ kind: "groups", entityId: id, source: "local" });

        if (settings?.currentGroupId === id) {
          writeSettings(transaction, clearCurrentGroup(settings));
          changes.push({ kind: "settings", entityId: settings.id, source: "local" });
        }
        complete(changes);
      } catch (cause) {
        fail(cause);
      }
    };

    groupRequest.onsuccess = () => {
      group = groupRequest.result as Group | undefined;
      finishRead();
    };
    groupRequest.onerror = () => fail(groupRequest.error ?? new Error("Group lookup failed"));
    paymentsRequest.onsuccess = () => {
      payments = paymentsRequest.result as Payment[];
      finishRead();
    };
    paymentsRequest.onerror = () => fail(paymentsRequest.error ?? new Error("Payment lookup failed"));
    recurringRequest.onsuccess = () => {
      recurringRules = recurringRequest.result as RecurringPayment[];
      finishRead();
    };
    recurringRequest.onerror = () => fail(recurringRequest.error ?? new Error("Recurring rule lookup failed"));
    presetsRequest.onsuccess = () => {
      paymentPresets = presetsRequest.result as PaymentPreset[];
      finishRead();
    };
    presetsRequest.onerror = () => fail(presetsRequest.error ?? new Error("Payment preset lookup failed"));
    settingsRequest.onsuccess = () => {
      settings = settingsRequest.result as UserSettings | undefined;
      finishRead();
    };
    settingsRequest.onerror = () => fail(settingsRequest.error ?? new Error("Settings lookup failed"));
  }).then((changes) => {
    notifyOutboxChanged();
    changes.forEach(notifyLocalDataChanged);
    return undefined;
  });
}

export async function listPaymentMethods(includeArchived = false) {
  const methods = await getAll<StoredPaymentMethod>("paymentMethods");
  return methods.map(withoutLocalSeed)
    .filter((method) => includeArchived || (method.isActive && !method.deletedAt))
    .sort(comparePaymentMethods);
}

function comparePaymentMethods(a: PaymentMethod, b: PaymentMethod) {
  return a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

function nextTimestamp(records: { updatedAt: string; statusUpdatedAt?: string }[]) {
  const latest = Math.max(0, ...records.flatMap((record) => [
    Date.parse(record.updatedAt) || 0,
    record.statusUpdatedAt ? Date.parse(record.statusUpdatedAt) || 0 : 0,
  ]));
  return new Date(Math.max(Date.now(), latest + 1)).toISOString();
}

function notifyPaymentMethodUpdates(methods: PaymentMethod[]) {
  if (methods.length === 0) return;
  notifyOutboxChanged();
  methods.forEach((method) => notifyLocalDataChanged({ kind: "paymentMethods", entityId: method.id, source: "local" }));
}

/**
 * Commit the complete editor draft atomically with its outbox entries. The
 * snapshot is the version the user started editing, not a cache of current DB
 * values. Unedited fields retain their latest versions; edited stale records
 * are rejected instead of silently overwriting a remote sync.
 */
export function commitPaymentMethodChanges(snapshot: PaymentMethod[], draft: PaymentMethodDraft[]) {
  const baseline = paymentMethodDrafts(snapshot);
  const baselineById = new Map(snapshot.map((method) => [method.id, method]));
  const baselinePositions = new Map(baseline.map((method, index) => [method.id, index]));
  const existingDraft = draft.filter((method) => baselineById.has(method.id));
  const existingDraftPositions = new Map(existingDraft.map((method, index) => [method.id, index]));
  const draftPositions = new Map(draft.map((method, index) => [method.id, index]));
  if (baselineById.size !== snapshot.length || draftPositions.size !== draft.length ||
    snapshot.some((method) => !draftPositions.has(method.id))) {
    return Promise.reject(new Error("下書きが不正です。画面を再読み込みしてください。"));
  }
  if (draft.some((method) => !method.name.trim() || method.name.trim().length > 40)) {
    return Promise.reject(new Error("支払い方法名は1〜40文字で入力してください。"));
  }
  if (draft.some((method) => !baselineById.has(method.id) && !method.id.startsWith("draft:"))) {
    return Promise.reject(new Error("追加された支払い方法の識別子が不正です。"));
  }
  const locallyModified = new Set(draft.filter((method) => {
    const previous = baselineById.get(method.id);
    return previous && (previous.name !== method.name.trim() || previous.isActive !== method.isActive ||
      baselinePositions.get(method.id) !== existingDraftPositions.get(method.id));
  }).map((method) => method.id));
  const orderingChanged = draft.some((method, index) => {
    const previous = baselineById.get(method.id);
    return !previous || previous.isActive !== method.isActive || baselinePositions.get(method.id) !== index;
  });

  return runWriteTransaction<{ changed: PaymentMethod[]; all: PaymentMethod[] }>(["paymentMethods", "outbox"], (transaction, complete, fail) => {
    const store = transaction.objectStore("paymentMethods");
    const request = store.getAll();
    request.onsuccess = () => {
      try {
        const current = (request.result as StoredPaymentMethod[]).map(withoutLocalSeed);
        const currentById = new Map(current.map((method) => [method.id, method]));
        if (orderingChanged && current.some((method) => !baselineById.has(method.id))) {
          throw new Error("編集中に別の支払い方法が追加されました。下書きは保持されています。必要な内容を控え、『変更を破棄』で最新状態を読み込んで編集し直してください。");
        }
        for (const previous of snapshot) {
          const latest = currentById.get(previous.id);
          if (!latest || (latest.deletedAt !== previous.deletedAt && locallyModified.has(previous.id)) ||
            (locallyModified.has(previous.id) && latest.updatedAt !== previous.updatedAt) ||
            (orderingChanged && (latest.sortOrder !== previous.sortOrder || latest.isActive !== previous.isActive))) {
            throw new Error("編集中に別の変更が反映されました。下書きは保持されています。必要な内容を控え、『変更を破棄』で最新状態を読み込んで編集し直してください。");
          }
          const deletedDraft = draft.find((method) => method.id === previous.id);
          if (previous.deletedAt && (deletedDraft?.isActive || deletedDraft?.name !== previous.name)) {
            throw new Error("削除済みの支払い方法は編集・再表示できません。");
          }
        }

        const nextById = new Map(currentById);
        const resolvedIds = new Map<string, string>();
        let nextTime = Math.max(Date.now(), ...current.map((method) => (Date.parse(method.updatedAt) || 0) + 1));
        for (const method of draft) {
          const previous = baselineById.get(method.id);
          if (!previous) {
            const id = uuid();
            resolvedIds.set(method.id, id);
            const timestamp = new Date(nextTime++).toISOString();
            nextById.set(id, { id, name: method.name.trim(), isActive: method.isActive, sortOrder: 0,
              createdAt: timestamp, updatedAt: timestamp, deletedAt: null });
          } else if (locallyModified.has(method.id)) {
            const latest = currentById.get(method.id)!;
            nextById.set(method.id, { ...latest, name: method.name.trim(), isActive: method.isActive });
          }
        }

        if (orderingChanged) {
          const desiredIds = draft.map((method) => resolvedIds.get(method.id) ?? method.id);
          const draftIdSet = new Set(desiredIds);
          const desired = desiredIds.map((id) => nextById.get(id)!);
          const newFromSync = current.filter((method) => !draftIdSet.has(method.id)).sort(comparePaymentMethods);
          const isActive = (method: PaymentMethod) => method.isActive && !method.deletedAt;
          const ordered = [
            ...desired.filter(isActive), ...newFromSync.filter(isActive),
            ...desired.filter((method) => !isActive(method)), ...newFromSync.filter((method) => !isActive(method)),
          ];
          ordered.forEach((method, sortOrder) => nextById.set(method.id, { ...method, sortOrder }));
        }

        const changed: PaymentMethod[] = [];
        for (const [id, method] of nextById) {
          const previous = currentById.get(id);
          if (previous && previous.name === method.name && previous.isActive === method.isActive && previous.sortOrder === method.sortOrder) continue;
          const updated = previous ? { ...method, updatedAt: new Date(nextTime++).toISOString() } : method;
          store.put(updated);
          addOutboxOperation(transaction, "PAYMENT_METHOD_UPSERT", id, updated);
          changed.push(updated);
          nextById.set(id, updated);
        }
        complete({ changed, all: [...nextById.values()].sort(comparePaymentMethods) });
      } catch (error) {
        fail(error);
      }
    };
    request.onerror = () => fail(request.error ?? new Error("支払い方法の取得に失敗しました。"));
  }).then(({ changed, all }) => {
    notifyPaymentMethodUpdates(changed);
    return all;
  });
}

/** Read the newest version inside the write transaction, never a stale UI snapshot. */
function updateStoredPaymentMethod(id: string, update: (current: PaymentMethod, all: PaymentMethod[]) => PaymentMethod) {
  return runWriteTransaction<{ saved: PaymentMethod; changed: boolean }>(["paymentMethods", "outbox"], (transaction, complete, fail) => {
    const store = transaction.objectStore("paymentMethods");
    const request = store.getAll();
    request.onsuccess = () => {
      try {
        const all = (request.result as StoredPaymentMethod[]).map(withoutLocalSeed);
        const current = all.find((method) => method.id === id);
        if (!current || current.deletedAt) throw new Error("支払い方法が見つかりません。再読み込みしてください。");
        const saved = update(current, all);
        if (saved !== current) {
          store.put(saved);
          addOutboxOperation(transaction, "PAYMENT_METHOD_UPSERT", id, saved);
        }
        complete({ saved, changed: saved !== current });
      } catch (error) {
        fail(error);
      }
    };
    request.onerror = () => fail(request.error ?? new Error("支払い方法の取得に失敗しました。"));
  }).then(({ saved, changed }) => {
    if (changed) notifyPaymentMethodUpdates([saved]);
    return saved;
  });
}

export function addPaymentMethod(name: string) {
  const cleanName = name.trim();
  if (!cleanName || cleanName.length > 40) return Promise.reject(new Error("支払い方法名は1〜40文字で入力してください。"));
  return runWriteTransaction<PaymentMethod>(["paymentMethods", "outbox"], (transaction, complete, fail) => {
    const store = transaction.objectStore("paymentMethods");
    const request = store.getAll();
    request.onsuccess = () => {
      try {
        const methods = request.result as PaymentMethod[];
        const timestamp = nextTimestamp(methods);
        const saved: PaymentMethod = {
          id: uuid(), name: cleanName, sortOrder: Math.max(-1, ...methods.map((method) => method.sortOrder)) + 1,
          isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
        };
        store.put(saved);
        addOutboxOperation(transaction, "PAYMENT_METHOD_UPSERT", saved.id, saved);
        complete(saved);
      } catch (error) {
        fail(error);
      }
    };
    request.onerror = () => fail(request.error ?? new Error("支払い方法の取得に失敗しました。"));
  }).then((saved) => {
    notifyPaymentMethodUpdates([saved]);
    return saved;
  });
}

export function renamePaymentMethod(id: string, name: string) {
  const cleanName = name.trim();
  if (!cleanName || cleanName.length > 40) return Promise.reject(new Error("支払い方法名は1〜40文字で入力してください。"));
  return updateStoredPaymentMethod(id, (current, all) => current.name === cleanName
    ? current
    : { ...current, name: cleanName, updatedAt: nextTimestamp(all) });
}

export function setPaymentMethodActive(id: string, isActive: boolean) {
  return updateStoredPaymentMethod(id, (current, all) => current.isActive === isActive
    ? current
    : {
      ...current, isActive, deletedAt: null,
      sortOrder: isActive ? Math.max(-1, ...all.map((method) => method.sortOrder)) + 1 : current.sortOrder,
      updatedAt: nextTimestamp(all),
    });
}

/** Reorder and normalize every method and its outbox entry in a single commit. */
export function movePaymentMethod(id: string, direction: -1 | 1) {
  return runWriteTransaction<PaymentMethod[]>(["paymentMethods", "outbox"], (transaction, complete, fail) => {
    const store = transaction.objectStore("paymentMethods");
    const request = store.getAll();
    request.onsuccess = () => {
      try {
        const all = (request.result as StoredPaymentMethod[]).map(withoutLocalSeed).sort(comparePaymentMethods);
        const active = all.filter((method) => method.isActive && !method.deletedAt);
        const index = active.findIndex((method) => method.id === id);
        if (index < 0) throw new Error("移動する支払い方法が見つかりません。再読み込みしてください。");
        const targetIndex = index + direction;
        if (targetIndex < 0 || targetIndex >= active.length) {
          complete([]);
          return;
        }
        [active[index], active[targetIndex]] = [active[targetIndex], active[index]];
        const ordered = [...active, ...all.filter((method) => !method.isActive || method.deletedAt)];
        const timestamp = nextTimestamp(all);
        const changed = ordered.flatMap((method, sortOrder) => method.sortOrder === sortOrder
          ? []
          : [{ ...method, sortOrder, updatedAt: timestamp }]);
        changed.forEach((method) => {
          store.put(method);
          addOutboxOperation(transaction, "PAYMENT_METHOD_UPSERT", method.id, method);
        });
        complete(changed);
      } catch (error) {
        fail(error);
      }
    };
    request.onerror = () => fail(request.error ?? new Error("支払い方法の取得に失敗しました。"));
  }).then((changed) => {
    notifyPaymentMethodUpdates(changed);
    return changed;
  });
}

export function getPaymentMethod(id: string) {
  return get<StoredPaymentMethod>("paymentMethods", id).then((method) => method ? withoutLocalSeed(method) : undefined);
}

export function savePaymentMethod(method: PaymentMethod) {
  return saveWithOutbox("paymentMethods", "PAYMENT_METHOD_UPSERT", withoutLocalSeed(method));
}

export async function getSettings() {
  return get<UserSettings>("settings", "local");
}

function clearCurrentGroup(settings: UserSettings): UserSettings {
  return { ...settings, currentGroupId: null, updatedAt: nextTimestamp([settings]) };
}

function writeSettings(transaction: IDBTransaction, settings: UserSettings) {
  transaction.objectStore("settings").put(settings);
  addOutboxOperation(transaction, "SETTINGS_UPSERT", settings.id, settings);
}

function resolveCurrentGroup(transaction: IDBTransaction, settings: UserSettings, done: (value: UserSettings) => void, fail: (cause: unknown) => void) {
  const request = transaction.objectStore("groups").get(settings.currentGroupId ?? "");
  request.onsuccess = () => {
    try {
      const group = request.result as Group | undefined;
      done(settings.currentGroupId && (!group || group.deletedAt || group.status !== "active") ? clearCurrentGroup(settings) : settings);
    } catch (cause) {
      fail(cause);
    }
  };
}

export function saveSettings(settings: UserSettings) {
  return runWriteTransaction<UserSettings>(["groups", "settings", "outbox"], (transaction, complete, fail) => {
    resolveCurrentGroup(transaction, settings, (resolved) => {
      writeSettings(transaction, resolved);
      complete(resolved);
    }, fail);
  }).then((saved) => {
    notifyOutboxChanged();
    notifyLocalDataChanged({ kind: "settings", entityId: saved.id, source: "local" });
    return saved;
  });
}

export function listOutbox() {
  return getAll<OutboxEntry>("outbox");
}

export async function getSyncState() {
  const stored = await get<SyncState>("syncState", "default");
  return {
    id: "default" as const,
    cursor: stored?.cursor ?? null,
    lastSyncedAt: stored?.lastSyncedAt ?? null,
    migrationConfirmed: stored?.migrationConfirmed ?? false,
    syncOwnerUserId: stored?.syncOwnerUserId ?? null,
  };
}

type LocalSyncEntity = Group | Category | RecurringPayment | RecurringOccurrenceSkip | PaymentPreset | PaymentMethod | Payment | UserSettings;

function changeEntityKey(change: SyncChange) {
  switch (change.type) {
    case "GROUP_UPSERT":
    case "GROUP_DELETE":
      return `group:${change.entityId}`;
    case "CATEGORY_UPSERT":
    case "CATEGORY_DELETE":
      return `category:${change.entityId}`;
    case "RECURRING_UPSERT":
    case "RECURRING_DELETE":
      return `recurring:${change.entityId}`;
    case "RECURRING_SKIP_UPSERT":
      return `recurring-skip:${change.entityId}`;
    case "PRESET_UPSERT":
    case "PRESET_DELETE":
      return `preset:${change.entityId}`;
    case "PAYMENT_METHOD_UPSERT":
      return `payment-method:${change.entityId}`;
    case "PAYMENT_UPSERT":
    case "PAYMENT_DELETE":
      return `payment:${change.entityId}`;
    case "SETTINGS_UPSERT":
      return "settings:local";
  }
}

function outboxEntityKey(entry: OutboxEntry) {
  switch (entry.type) {
    case "GROUP_UPSERT":
    case "GROUP_DELETE":
      return `group:${entry.entityId}`;
    case "CATEGORY_UPSERT":
    case "CATEGORY_DELETE":
      return `category:${entry.entityId}`;
    case "RECURRING_UPSERT":
    case "RECURRING_DELETE":
      return `recurring:${entry.entityId}`;
    case "RECURRING_SKIP_UPSERT":
      return `recurring-skip:${entry.entityId}`;
    case "PRESET_UPSERT":
    case "PRESET_DELETE":
      return `preset:${entry.entityId}`;
    case "PAYMENT_METHOD_UPSERT":
      return `payment-method:${entry.entityId}`;
    case "PAYMENT_UPSERT":
    case "PAYMENT_DELETE":
      return `payment:${entry.entityId}`;
    case "SETTINGS_UPSERT":
      return "settings:local";
  }
}

function remoteEntity(change: SyncChange): { storeName: LocalEntityStoreName; value: LocalSyncEntity } {
  switch (change.type) {
    case "GROUP_UPSERT":
    case "GROUP_DELETE":
      return { storeName: "groups", value: change.payload };
    case "CATEGORY_UPSERT":
    case "CATEGORY_DELETE":
      return { storeName: "categories", value: change.payload };
    case "RECURRING_UPSERT":
    case "RECURRING_DELETE":
      return { storeName: "recurringPayments", value: change.payload };
    case "RECURRING_SKIP_UPSERT":
      return { storeName: "recurringOccurrenceSkips", value: change.payload };
    case "PRESET_UPSERT":
    case "PRESET_DELETE":
      return { storeName: "paymentPresets", value: change.payload };
    case "PAYMENT_METHOD_UPSERT":
      return { storeName: "paymentMethods", value: withoutLocalSeed(change.payload) };
    case "PAYMENT_UPSERT":
    case "PAYMENT_DELETE":
      return { storeName: "payments", value: normalizePayment(change.payload) };
    case "SETTINGS_UPSERT":
      return { storeName: "settings", value: change.payload };
  }
}

function shouldApplyRemote(local: LocalSyncEntity | undefined, remote: LocalSyncEntity, hasPendingLocalChange: boolean) {
  if (!local) return true;

  const localUpdatedAt = Date.parse(local.updatedAt);
  const remoteUpdatedAt = Date.parse(remote.updatedAt);
  if (remoteUpdatedAt > localUpdatedAt) return true;
  if (remoteUpdatedAt < localUpdatedAt) return false;
  return !hasPendingLocalChange;
}

export function applyRemoteChanges(
  changes: SyncChange[], nextCursor: string | null, baseSyncState: SyncState,
  settlement?: { acceptedIds: ReadonlySet<string>; rejectedPaymentIds: ReadonlySet<string> },
) {
  return runWriteTransaction<LocalDataChange[]>(
    ["payments", "groups", "categories", "recurringPayments", "recurringOccurrenceSkips", "paymentPresets", "paymentMethods", "settings", "outbox", "syncState"],
    (transaction, complete, fail) => {
      let pendingReads = 10;
      let groups: Group[] = [];
      let categories: Category[] = [];
      let recurringRules: RecurringPayment[] = [];
      let recurringSkips: RecurringOccurrenceSkip[] = [];
      let paymentPresets: PaymentPreset[] = [];
      let paymentMethods: StoredPaymentMethod[] = [];
      let payments: Payment[] = [];
      let settings: UserSettings[] = [];
      let outbox: OutboxEntry[] = [];
      let storedSyncState: SyncState | undefined;

      const finishRead = () => {
        pendingReads -= 1;
        if (pendingReads > 0) return;

        try {
          const localByKey = new Map<string, LocalSyncEntity>();
          groups.forEach((value) => localByKey.set(`group:${value.id}`, value));
          categories.forEach((value) => localByKey.set(`category:${value.id}`, value));
          recurringRules.forEach((value) => localByKey.set(`recurring:${value.id}`, value));
          recurringSkips.forEach((value) => localByKey.set(`recurring-skip:${value.id}`, value));
          paymentPresets.forEach((value) => localByKey.set(`preset:${value.id}`, value));
          paymentMethods.forEach((value) => localByKey.set(`payment-method:${value.id}`, value));
          payments.forEach((value) => localByKey.set(`payment:${value.id}`, value));
          settings.forEach((value) => localByKey.set("settings:local", value));
          // Acknowledgement, rejection cleanup and cursor advancement all
          // belong to the same commit as the incoming ledger changes.
          const pending = outbox.filter((entry) => !settlement?.acceptedIds.has(entry.id));
          const outboxStore = transaction.objectStore("outbox");
          outbox.filter((entry) => settlement?.acceptedIds.has(entry.id)).forEach((entry) => outboxStore.delete(entry.id));
          const pendingKeys = new Set(pending.map(outboxEntityKey));
          const applied: LocalDataChange[] = [];
          const appliedKeys = new Set<string>();
          const discardProvisional = (id: string) => {
            const key = `payment:${id}`;
            transaction.objectStore("payments").delete(id);
            localByKey.delete(key);
            // Edits to a losing provisional line cannot become a new recording.
            pending.filter((entry) => outboxEntityKey(entry) === key).forEach((entry) => outboxStore.delete(entry.id));
            pendingKeys.delete(key);
            if (!appliedKeys.has(key)) {
              applied.push({ kind: "payments", entityId: id, source: "remote" });
              appliedKeys.add(key);
            }
          };
          settlement?.rejectedPaymentIds.forEach(discardProvisional);
          // Different line sets identify different runs, even if the recording
          // timestamps coincide. Remove every provisional line (including
          // shared deterministic IDs) before applying the canonical line set.
          // The server returns the entire winning occurrence on conflicts.
          for (const change of changes) {
            if (change.type !== "RECURRING_SKIP_UPSERT") continue;
            const key = changeEntityKey(change);
            const previous = localByKey.get(key) as RecurringOccurrenceSkip | undefined;
            if (pendingKeys.has(key) || !previous?.recordedPaymentIds?.length) continue;
            const ids = change.payload.recordedPaymentIds ?? [];
            if (ids.length !== previous.recordedPaymentIds.length ||
                ids.some((id, index) => id !== previous.recordedPaymentIds?.[index])) {
              previous.recordedPaymentIds.forEach(discardProvisional);
            }
          }

          for (const change of changes) {
            const remote = remoteEntity(change);
            const key = changeEntityKey(change);
            const previousEntity = localByKey.get(key);
            if (change.type === "RECURRING_UPSERT" || change.type === "RECURRING_DELETE") {
              remote.value = withPreviousSchedule(change.payload, previousEntity as RecurringPayment | undefined);
            }
            if (change.type === "PAYMENT_UPSERT" || change.type === "PAYMENT_DELETE") {
              const previous = previousEntity as Payment | undefined;
              remote.value = {
                ...(remote.value as Payment),
                ...(change.payload.presetItemOrder == null && previous?.presetItemOrder != null
                  ? { presetItemOrder: previous.presetItemOrder } : {}),
                // Missing fields in older servers are not an instruction to
                // clear the values created by a newer client.
                isSecret: change.payload.isSecret === undefined ? previous?.isSecret === true : change.payload.isSecret,
                categoryId: change.payload.categoryId === undefined ? previous?.categoryId ?? null : change.payload.categoryId,
                ...(change.payload.recurringPaymentId === undefined
                  ? (previous?.recurringPaymentId === undefined ? {} : { recurringPaymentId: previous.recurringPaymentId })
                  : { recurringPaymentId: change.payload.recurringPaymentId }),
                ...(change.payload.recurringOccurrenceDate === undefined
                  ? (previous?.recurringOccurrenceDate === undefined ? {} : { recurringOccurrenceDate: previous.recurringOccurrenceDate })
                  : { recurringOccurrenceDate: change.payload.recurringOccurrenceDate }),
              };
              const payment = remote.value as Payment;
              const occurrenceKey = payment.recurringPaymentId && payment.recurringOccurrenceDate
                ? `recurring-skip:${recurringOccurrenceSkipId(payment.recurringPaymentId, payment.recurringOccurrenceDate)}` : null;
              // An occurrence modified during this round-trip is submitted
              // next time. Its authoritative marker and lines are returned
              // together by that Push if it loses.
              if (occurrenceKey && pendingKeys.has(occurrenceKey)) {
                const localMarker = localByKey.get(occurrenceKey) as RecurringOccurrenceSkip | undefined;
                if (payment.presetItemOrder != null || localMarker?.recordedPaymentIds?.length) continue;
              }
              // Deletion is final within the winning run, not across two
              // different offline executions sharing a deterministic ID.
              const differentRun = previous?.presetItemOrder != null && payment.presetItemOrder != null &&
                Date.parse(previous.createdAt) !== Date.parse(payment.createdAt);
              if (differentRun) discardProvisional(payment.id);
              if (previous?.recurringPaymentId && previous.deletedAt && !payment.deletedAt && !differentRun) continue;
            }
            const recurringTombstone = (change.type === "PAYMENT_DELETE") &&
              Boolean((remote.value as Payment).recurringPaymentId && (remote.value as Payment).deletedAt);
            const hasPendingLocalChange = pendingKeys.has(key);
            if (change.type === "RECURRING_SKIP_UPSERT") {
              const previous = previousEntity as RecurringOccurrenceSkip | undefined;
              const marker = remote.value as RecurringOccurrenceSkip;
              if (hasPendingLocalChange && (previous?.recordedPaymentIds?.length || marker.recordedPaymentIds?.length)) continue;
              // Discard a losing local run, not logical deletion tombstones.
              if (!hasPendingLocalChange && previous?.recordedPaymentIds?.length) {
                const accepted = new Set(marker.recordedPaymentIds ?? []);
                previous.recordedPaymentIds.filter((id) => !accepted.has(id)).forEach(discardProvisional);
              }
            }
            // A locally seeded default is a placeholder, not a real edit. Once
            // a server row replaces it (or the user edits it), provenance is gone
            // and subsequent merges use ordinary LWW. Never infer this for legacy rows.
            const replaceDefaultSeed = change.type === "PAYMENT_METHOD_UPSERT" &&
              !hasPendingLocalChange && isUntouchedDefaultSeed(previousEntity as StoredPaymentMethod | undefined);
            const authoritativeOccurrence = change.type === "RECURRING_SKIP_UPSERT" && !hasPendingLocalChange &&
              Boolean((previousEntity as RecurringOccurrenceSkip | undefined)?.recordedPaymentIds?.length ||
                (remote.value as RecurringOccurrenceSkip).recordedPaymentIds?.length);
            const authoritativePresetPayment = (change.type === "PAYMENT_UPSERT" || change.type === "PAYMENT_DELETE") &&
              !hasPendingLocalChange && Boolean((remote.value as Payment).presetItemOrder != null &&
                remote.value.id.startsWith("preset:scheduled-") && previousEntity &&
                (previousEntity as Payment).createdAt !== (remote.value as Payment).createdAt);
            if (!recurringTombstone && !replaceDefaultSeed && !authoritativeOccurrence && !authoritativePresetPayment &&
              !shouldApplyRemote(previousEntity, remote.value, hasPendingLocalChange)) {
              continue;
            }
            transaction.objectStore(remote.storeName).put(remote.value);
            localByKey.set(key, remote.value);
            if (!appliedKeys.has(key)) {
              applied.push({ kind: remote.storeName, entityId: change.entityId, source: "remote" });
              appliedKeys.add(key);
            }
          }

          // Never publish or advance the cursor for an incomplete claim.
          // Deleted recorded payments still belong to their winning line set.
          for (const [key, value] of localByKey) {
            if (!key.startsWith("recurring-skip:")) continue;
            const marker = value as RecurringOccurrenceSkip;
            if (!marker.recordedPaymentIds?.length) continue;
            let previousOrder = -1;
            let recordedAt: number | undefined;
            for (const id of marker.recordedPaymentIds) {
              const payment = localByKey.get(`payment:${id}`) as Payment | undefined;
              if (!payment || payment.recurringPaymentId !== marker.recurringPaymentId ||
                  payment.recurringOccurrenceDate !== marker.occurrenceDate ||
                  !id.startsWith(`preset:scheduled-${marker.recurringPaymentId}-${marker.occurrenceDate}:`) ||
                  payment.presetItemOrder == null || payment.presetItemOrder <= previousOrder ||
                  (recordedAt !== undefined && Date.parse(payment.createdAt) !== recordedAt)) {
                throw new Error("予定回の同期明細が揃っていません。");
              }
              previousOrder = payment.presetItemOrder;
              recordedAt = Date.parse(payment.createdAt);
            }
          }
          for (const [key, value] of localByKey) {
            if (!key.startsWith("payment:")) continue;
            const payment = value as Payment;
            if (!payment.recurringPaymentId || !payment.recurringOccurrenceDate) continue;
            const marker = localByKey.get(`recurring-skip:${recurringOccurrenceSkipId(payment.recurringPaymentId, payment.recurringOccurrenceDate)}`) as RecurringOccurrenceSkip | undefined;
            const unclaimed = marker?.recordedPaymentIds?.length
              ? !marker.recordedPaymentIds.includes(payment.id)
              : payment.id.startsWith("preset:scheduled-");
            if (!unclaimed) continue;
            // Compatibility with pre-release conflict tombstones: they never
            // belonged to a winning claim and must not block later execution.
            if (payment.deletedAt) discardProvisional(payment.id);
            else throw new Error("予定回に属さない同期明細があります。");
          }

          // A group and its settings can arrive in different sync pages.
          const selected = localByKey.get("settings:local") as UserSettings | undefined;
          if (selected?.currentGroupId) {
            const group = localByKey.get(`group:${selected.currentGroupId}`) as Group | undefined;
            if (group && (group.deletedAt || group.status === "archived")) {
              transaction.objectStore("settings").put({ ...selected, currentGroupId: null });
              if (!appliedKeys.has("settings:local")) {
                applied.push({ kind: "settings", entityId: selected.id, source: "remote" });
              }
            }
          }
          transaction.objectStore("syncState").put({
            ...(storedSyncState ?? baseSyncState),
            id: "default",
            cursor: nextCursor,
            lastSyncedAt: now(),
          } satisfies SyncState);
          complete(applied);
        } catch (cause) {
          fail(cause);
        }
      };

      const readAll = <T>(storeName: StoreName, onSuccess: (values: T[]) => void) => {
        const request = transaction.objectStore(storeName).getAll();
        request.onsuccess = () => {
          onSuccess(request.result as T[]);
          finishRead();
        };
        request.onerror = () => fail(request.error ?? new Error(`${storeName} lookup failed`));
      };

      readAll<Group>("groups", (values) => { groups = values; });
      readAll<Category>("categories", (values) => { categories = values; });
      readAll<RecurringPayment>("recurringPayments", (values) => { recurringRules = values; });
      readAll<RecurringOccurrenceSkip>("recurringOccurrenceSkips", (values) => { recurringSkips = values; });
      readAll<PaymentPreset>("paymentPresets", (values) => { paymentPresets = values; });
      readAll<StoredPaymentMethod>("paymentMethods", (values) => { paymentMethods = values; });
      readAll<Payment>("payments", (values) => { payments = values; });
      readAll<UserSettings>("settings", (values) => { settings = values; });
      readAll<OutboxEntry>("outbox", (values) => { outbox = values; });

      const syncStateRequest = transaction.objectStore("syncState").get("default");
      syncStateRequest.onsuccess = () => {
        storedSyncState = syncStateRequest.result as SyncState | undefined;
        finishRead();
      };
      syncStateRequest.onerror = () => fail(syncStateRequest.error ?? new Error("Sync state lookup failed"));
    },
  ).then((applied) => {
    applied.forEach(notifyLocalDataChanged);
    if (settlement && (settlement.acceptedIds.size || settlement.rejectedPaymentIds.size)) notifyOutboxChanged("sync");
    notifySyncStateChanged();
    return applied.length;
  });
}

export async function confirmSyncMigration(userId: string) {
  if (!userId) throw new Error("同期ユーザーIDがありません。");

  const current = await getSyncState();
  if (current.syncOwnerUserId !== null && current.syncOwnerUserId !== userId) {
    throw new Error("この端末は別のアカウントに紐付いています。");
  }

  const next = {
    ...current,
    migrationConfirmed: true,
    syncOwnerUserId: userId,
  } satisfies SyncState;
  await put<SyncState>("syncState", next);
  notifySyncStateChanged();
  return next;
}

async function performSync(syncUserId: string): Promise<SyncResult> {
  const outbox = await listOutbox();
  const syncState = await getSyncState();
  if (!syncState.migrationConfirmed || syncState.syncOwnerUserId !== syncUserId) return "pending";

  const response = await fetch("/api/sync/push", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Payment-Manager-Expected-User": syncUserId },
    body: JSON.stringify({ operations: outbox, cursor: syncState.cursor }),
  });
  if (!response.ok) return "pending";

  const result = parseSyncPushResponse(await response.json());
  const accepted = new Set(result.accepted);
  const acceptedOutbox = outbox.filter((entry) => accepted.has(entry.id));
  const acceptedIds = new Set(acceptedOutbox.map((entry) => entry.id));
  const acceptedPaymentIds = new Set(acceptedOutbox.filter((entry) =>
    entry.type === "PAYMENT_UPSERT" || entry.type === "PAYMENT_DELETE").map((entry) => entry.entityId));
  const rejectedPaymentIds = new Set(result.rejectedPaymentIds ?? []);
  if ([...rejectedPaymentIds].some((id) => !acceptedPaymentIds.has(id))) {
    throw new Error("同期サーバーが未送信の支払いを拒否しました。");
  }

  // A recorded marker and its lines may arrive on different Pull pages.
  // Keep the previous snapshot visible until all pages have arrived.
  // An interruption leaves the cursor and Outbox unchanged for retry.
  const changes = [...result.changes];
  let cursor = syncState.cursor;
  let hasMore = true;
  while (hasMore) {
    const endpoint = cursor ? `/api/sync/pull?cursor=${encodeURIComponent(cursor)}` : "/api/sync/pull";
    const pullResponse = await fetch(endpoint, { headers: { "X-Payment-Manager-Expected-User": syncUserId } });
    if (!pullResponse.ok) return "pending";

    const pullResult = parseSyncPullResponse(await pullResponse.json());
    if (pullResult.hasMore && pullResult.nextCursor === cursor) {
      throw new Error("同期カーソルが進みませんでした。");
    }
    changes.push(...pullResult.changes);
    cursor = pullResult.nextCursor;
    hasMore = pullResult.hasMore;
  }
  // Apply only the last marker so an intermediate skip cannot discard lines
  // belonging to the final winning run.
  const finalMarkers = new Map<string, number>();
  changes.forEach((change, index) => {
    if (change.type === "RECURRING_SKIP_UPSERT") finalMarkers.set(change.entityId, index);
  });
  const finalChanges = changes.filter((change, index) =>
    change.type !== "RECURRING_SKIP_UPSERT" || finalMarkers.get(change.entityId) === index);
  await applyRemoteChanges(finalChanges, cursor, syncState, { acceptedIds, rejectedPaymentIds });

  return acceptedOutbox.length === outbox.length ? "synced" : "pending";
}

export function trySync(syncUserId?: string | null, options?: SyncOptions): Promise<SyncResult> {
  if (typeof window === "undefined" || !navigator.onLine) return Promise.resolve("offline");
  if (!syncUserId) return Promise.resolve("pending");
  if (syncInFlight) {
    if (syncInFlight.userId === syncUserId) {
      if (options?.retryInFlight) syncInFlight.rerunRequested = true;
      return syncInFlight.promise;
    }
    return Promise.resolve("pending");
  }

  const flight = {
    userId: syncUserId,
    promise: Promise.resolve("pending" as SyncResult),
    rerunRequested: false,
  };
  syncInFlight = flight;
  flight.promise = (async () => {
    let result: SyncResult = "pending";
    do {
      flight.rerunRequested = false;
      result = await performSync(syncUserId).catch(() => "pending" as const);
    } while (flight.rerunRequested && navigator.onLine);
    return result;
  })().finally(() => {
    if (syncInFlight === flight) syncInFlight = undefined;
  });
  return flight.promise;
}

export { uuid, now };
