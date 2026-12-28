import { occurrencesThrough, recurringPaymentId } from "../../lib/recurring.ts";
import { isPaymentAmount } from "../../lib/payment-amount.ts";

/**
 * Recurring rules store calendar dates without times. All due-date checks use
 * Japan's civil calendar, regardless of the host/container timezone.
 */
const japanDateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export const RECURRING_CATCHUP_DAYS = 366;

/** Mirror the app's effective server-sync modes without exposing credentials. */
export function recurringSchedulerAccess(env = process.env) {
  const mode = env.AUTH_MODE || "auto";
  if (mode === "local-only") return { enabled: false, reason: "local-only", onlyUserId: null };
  if (mode === "trusted-proxy-single-user") {
    const onlyUserId = env.SINGLE_USER_ID;
    if (!onlyUserId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(onlyUserId)) {
      throw new Error("Recurring scheduler requires a fixed valid SINGLE_USER_ID in trusted-proxy-single-user mode");
    }
    return { enabled: true, reason: null, onlyUserId };
  }
  if (mode !== "google" && mode !== "auto") throw new Error("Invalid scheduler AUTH_MODE");

  const configured = ["SCHEDULER_AUTH_SECRET_PRESENT", "SCHEDULER_GOOGLE_ID_PRESENT", "SCHEDULER_GOOGLE_SECRET_PRESENT"]
    .every((name) => env[name] === "yes");
  if (configured) return { enabled: true, reason: null, onlyUserId: null };
  if (mode === "google") throw new Error("Recurring scheduler requires configured OAuth in AUTH_MODE=google");
  return { enabled: false, reason: "oauth-not-configured", onlyUserId: null };
}

export function japanDate(value = new Date()) {
  const parts = Object.fromEntries(japanDateFormatter.formatToParts(value).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function subtractCalendarDays(date, count) {
  const midnight = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(midnight.getTime()) || !Number.isSafeInteger(count) || count < 0) {
    throw new Error("Invalid recurring-payment date or day count");
  }
  midnight.setUTCDate(midnight.getUTCDate() - count);
  return midnight.toISOString().slice(0, 10);
}

/** An occurrence at 00:00 JST belongs to its scheduled civil date, not retry time. */
export function occurrencePaidAt(date) {
  return new Date(`${date}T00:00:00.000+09:00`).toISOString();
}

/**
 * Create fixed-amount payments directly in PostgreSQL. Every transaction uses
 * the same per-user advisory lock as Sync Push. A unique occurrence constraint
 * and ON CONFLICT DO NOTHING preserve edits and logical-deletion tombstones.
 *
 * The function is exported so integration tests and one-shot recovery jobs can
 * exercise the same logic as the long-running scheduler process.
 */
export async function recordDueFixedPayments(sqlClient, clock = new Date(), onEvent = () => {}, onlyUserId = null) {
  const today = japanDate(clock);
  const cutoff = subtractCalendarDays(today, RECURRING_CATCHUP_DAYS - 1);
  const owners = onlyUserId
    ? await sqlClient`
      SELECT DISTINCT user_id
      FROM recurring_payments
      WHERE amount_type = 'fixed' AND recording_mode = 'automatic' AND is_active = true AND deleted_at IS NULL
        AND user_id = ${onlyUserId}
      ORDER BY user_id
    `
    : await sqlClient`
      SELECT DISTINCT user_id
      FROM recurring_payments
      WHERE amount_type = 'fixed' AND recording_mode = 'automatic' AND is_active = true AND deleted_at IS NULL
      ORDER BY user_id
    `;
  let created = 0;
  let scanned = 0;
  let skipped = 0;

  for (const owner of owners) {
    // A transaction per user prevents a problem in one account from blocking
    // all other users, while keeping each account's scheduler run atomic.
    const result = await sqlClient.begin(async (transaction) => {
      await transaction`SELECT pg_advisory_xact_lock(hashtextextended(${owner.user_id}, 0))`;
      const rules = await transaction`
        SELECT r.id, r.user_id, r.name, r.amount, r.amount_type, r.recording_mode,
               r.payment_method_id, r.category_id, r.start_date::text AS start_date,
               r.end_date::text AS end_date, r.frequency, r.schedule,
               CASE WHEN g.status = 'active' AND g.deleted_at IS NULL
                    THEN r.group_id ELSE NULL END AS group_id,
               m.id AS existing_method_id, m.deleted_at AS method_deleted_at
        FROM recurring_payments r
        LEFT JOIN groups g ON g.user_id = r.user_id AND g.id = r.group_id
        LEFT JOIN payment_methods m ON m.user_id = r.user_id AND m.id = r.payment_method_id
        WHERE r.user_id = ${owner.user_id}
          AND r.amount_type = 'fixed' AND r.recording_mode = 'automatic'
          AND r.is_active = true AND r.deleted_at IS NULL
        ORDER BY r.id
      `;
      const previouslyRecorded = await transaction`
        SELECT recurring_payment_id, recurring_occurrence_date::text AS occurrence_date
        FROM payments
        WHERE user_id = ${owner.user_id}
          AND recurring_payment_id IS NOT NULL
          AND recurring_occurrence_date >= ${cutoff}::date
          AND recurring_occurrence_date <= ${today}::date
      `;
      const skippedOccurrences = await transaction`
        SELECT recurring_payment_id, occurrence_date::text AS occurrence_date
        FROM recurring_occurrence_skips
        WHERE user_id = ${owner.user_id}
          AND is_skipped = true
          AND occurrence_date >= ${cutoff}::date
          AND occurrence_date <= ${today}::date
      `;
      const processed = new Set(previouslyRecorded.map((item) => `${item.recurring_payment_id}:${item.occurrence_date}`));
      skippedOccurrences.forEach((item) => processed.add(`${item.recurring_payment_id}:${item.occurrence_date}`));
      let recordedForUser = 0;
      let scannedForUser = 0;
      let skippedForUser = 0;

      for (const row of rules) {
        // postgres.js represents int8 as strings by default. Normalize only
        // actual integer values: null/blank must not become zero implicitly.
        const amount = typeof row.amount === "bigint" ||
          (typeof row.amount === "string" && /^[0-9]+$/.test(row.amount))
          ? Number(row.amount) : row.amount;
        if (!isPaymentAmount(amount) || !row.existing_method_id || row.method_deleted_at) {
          onEvent({ type: "invalid-rule", userId: owner.user_id, ruleId: row.id });
          skippedForUser += 1;
          continue;
        }

        let occurrences;
        try {
          const rule = {
            id: row.id,
            startDate: row.start_date,
            endDate: row.end_date,
            frequency: row.frequency,
            schedule: row.schedule ?? undefined,
          };
          occurrences = occurrencesThrough(rule, cutoff, today).map((date) => ({
            date,
            paymentId: recurringPaymentId(row.id, date),
            paidAt: occurrencePaidAt(date),
          }));
        } catch {
          // A malformed rule must not prevent other rules for this user from
          // being processed. Server push validates regular user input.
          onEvent({ type: "invalid-rule", userId: owner.user_id, ruleId: row.id });
          skippedForUser += 1;
          continue;
        }
        for (const { date, paymentId, paidAt } of occurrences) {
          scannedForUser += 1;
          const occurrenceKey = `${row.id}:${date}`;
          // Still rely on the database uniqueness constraint: the in-memory
          // set only avoids hourly no-op INSERT attempts on known tombstones.
          if (processed.has(occurrenceKey)) continue;
          // No UPSERT: even a stale logical-deletion tombstone wins. No server
          // outbox is needed because the inserted row has a sync_version.
          const inserted = await transaction`
            INSERT INTO payments (
              id, user_id, amount, payment_method_id, title, is_secret,
              group_id, category_id, paid_at, recurring_payment_id, recurring_occurrence_date
            ) VALUES (
              ${paymentId}, ${owner.user_id}, ${amount}, ${row.payment_method_id}, ${row.name}, false,
              ${row.group_id}, ${row.category_id}, ${paidAt}::timestamptz,
              ${row.id}, ${date}::date
            )
            ON CONFLICT DO NOTHING
            RETURNING id
          `;
          recordedForUser += inserted.length;
          if (inserted.length > 0) processed.add(occurrenceKey);
        }
      }
      return { recordedForUser, scannedForUser, skippedForUser };
    });
    created += result.recordedForUser;
    scanned += result.scannedForUser;
    skipped += result.skippedForUser;
  }

  return { today, cutoff, created, scanned, skipped, owners: owners.length };
}
