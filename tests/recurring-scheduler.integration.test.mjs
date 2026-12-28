import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recurringPaymentId } from "../src/lib/recurring.ts";
import {
  japanDate,
  occurrencePaidAt,
  recordDueFixedPayments,
  recurringSchedulerAccess,
  subtractCalendarDays,
} from "../src/server/recurring/scheduler.mjs";

const databaseUrl = process.env.SYNC_TEST_DATABASE_URL;
const integrationDescribe = databaseUrl ? describe : describe.skip;
const userId = "recurring-scheduler-integration-user";
const methodId = "recurring-scheduler-method";
const clock = new Date("2026-03-31T09:00:00+09:00");

describe("recurring scheduler Japan civil-day helpers", () => {
  it("uses JST midnight and an inclusive 366-day recovery window", () => {
    expect(japanDate(new Date("2026-03-30T14:59:59.000Z"))).toBe("2026-03-30");
    expect(japanDate(new Date("2026-03-30T15:00:00.000Z"))).toBe("2026-03-31");
    expect(occurrencePaidAt("2026-03-31")).toBe("2026-03-30T15:00:00.000Z");
    expect(subtractCalendarDays("2026-03-31", 365)).toBe("2025-03-31");
  });

  it("does not run in local-only or unconfigured auto mode, and scopes trusted mode", () => {
    expect(recurringSchedulerAccess({ AUTH_MODE: "local-only" })).toMatchObject({ enabled: false });
    expect(recurringSchedulerAccess({ AUTH_MODE: "auto" })).toMatchObject({ enabled: false, reason: "oauth-not-configured" });
    const ownerId = "8ed64442-9980-43c3-9289-e509032b6d1c";
    expect(recurringSchedulerAccess({ AUTH_MODE: "trusted-proxy-single-user", SINGLE_USER_ID: ownerId }))
      .toMatchObject({ enabled: true, onlyUserId: ownerId });
    expect(() => recurringSchedulerAccess({ AUTH_MODE: "trusted-proxy-single-user", SINGLE_USER_ID: "invalid" }))
      .toThrow(/SINGLE_USER_ID/);
    expect(recurringSchedulerAccess({ AUTH_MODE: "google", SCHEDULER_AUTH_SECRET_PRESENT: "yes", SCHEDULER_GOOGLE_ID_PRESENT: "yes", SCHEDULER_GOOGLE_SECRET_PRESENT: "yes" }))
      .toMatchObject({ enabled: true, onlyUserId: null });
    expect(() => recurringSchedulerAccess({ AUTH_MODE: "google" })).toThrow(/OAuth/);
  });
});

integrationDescribe("recurring fixed-amount scheduler with PostgreSQL", () => {
  let sql;

  beforeAll(() => {
    sql = postgres(databaseUrl, { max: 4 });
  });

  beforeEach(async () => {
    await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql`INSERT INTO users (id, name) VALUES (${userId}, 'Recurring scheduler test')`;
    await sql`
      INSERT INTO payment_methods (id, user_id, name, sort_order, is_active)
      VALUES (${methodId}, ${userId}, 'テストカード', 0, true)
    `;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql.end({ timeout: 3 });
  });

  async function createRule(id, options = {}) {
    const amountType = options.amountType ?? "fixed";
    const amount = options.amount ?? (amountType === "fixed" ? 1200 : null);
    const startDate = options.startDate ?? "2026-01-31";
    const endDate = options.endDate ?? null;
    const frequency = options.frequency ?? "monthly";
    const active = options.active ?? true;
    const recordingMode = options.recordingMode ?? (amountType === "variable" ? "confirm" : "automatic");
    await sql`
      INSERT INTO recurring_payments (
        id, user_id, name, amount, amount_type, recording_mode, payment_method_id,
        start_date, end_date, frequency, schedule, is_active
      ) VALUES (
        ${id}, ${userId}, ${id}, ${amount}, ${amountType}, ${recordingMode}, ${methodId},
        ${startDate}::date, ${endDate}::date, ${frequency}, ${options.schedule ? sql.json(options.schedule) : null}, ${active}
      )
    `;
  }

  it("backfills month-end dates once and never overwrites an edited/deleted occurrence", async () => {
    await createRule("monthly-fixed");

    const first = await recordDueFixedPayments(sql, clock, () => {}, userId);
    expect(first).toMatchObject({ today: "2026-03-31", created: 3, scanned: 3, skipped: 0 });
    const rows = await sql`
      SELECT id, amount, recurring_occurrence_date::text AS occurrence,
             paid_at, deleted_at, sync_version
      FROM payments WHERE user_id = ${userId}
      ORDER BY recurring_occurrence_date
    `;
    expect(rows.map((row) => row.occurrence)).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
    expect(rows[0].id).toBe(recurringPaymentId("monthly-fixed", "2026-01-31"));
    expect(rows.every((row) => BigInt(row.sync_version) > 0n)).toBe(true);
    expect(new Date(rows[0].paid_at).toISOString()).toBe("2026-01-30T15:00:00.000Z");

    await sql`
      UPDATE payments SET amount = 2500, updated_at = now()
      WHERE user_id = ${userId} AND recurring_occurrence_date = '2026-02-28'
    `;
    await sql`
      UPDATE payments SET deleted_at = now(), updated_at = now()
      WHERE user_id = ${userId} AND recurring_occurrence_date = '2026-01-31'
    `;

    const repeated = await recordDueFixedPayments(sql, clock, () => {}, userId);
    expect(repeated).toMatchObject({ created: 0, scanned: 3 });
    const after = await sql`
      SELECT amount, deleted_at, recurring_occurrence_date::text AS occurrence
      FROM payments WHERE user_id = ${userId} ORDER BY recurring_occurrence_date
    `;
    expect(after).toHaveLength(3);
    expect(after[0].deleted_at).not.toBeNull();
    expect(Number(after[1].amount)).toBe(2500);
  });

  it("keeps records and skips across weekday edits and repeated ticks", async () => {
    await createRule("biweekly", {
      startDate: "2026-03-04", frequency: "weekly", schedule: { interval: 2, weekdays: [1, 4] },
    });
    await sql`
      INSERT INTO recurring_occurrence_skips (id, user_id, recurring_payment_id, occurrence_date)
      VALUES ('recurring-skip:biweekly:2026-03-19', ${userId}, 'biweekly', '2026-03-19')
    `;
    const tick = () => recordDueFixedPayments(sql, clock, () => {}, userId);
    expect(await tick()).toMatchObject({ created: 3, scanned: 4 });
    await sql`
      UPDATE recurring_payments SET schedule = ${sql.json({ interval: 2, weekdays: [1, 4, 5] })}
      WHERE user_id = ${userId} AND id = 'biweekly'
    `;
    expect(await tick()).toMatchObject({ created: 2, scanned: 6 });
    expect(await tick()).toMatchObject({ created: 0, scanned: 6 });
    const rows = await sql`
      SELECT id FROM payments WHERE user_id = ${userId} ORDER BY recurring_occurrence_date
    `;
    expect(rows.map((row) => row.id)).toEqual(
      ["05", "06", "16", "20", "30"].map((day) => recurringPaymentId("biweekly", `2026-03-${day}`)),
    );
  });

  it("distinguishes the 30th from month end and records daily intervals at JST midnight", async () => {
    await createRule("last", { startDate: "2026-02-01", schedule: { interval: 1, monthDay: "last" } });
    await createRule("thirty", { startDate: "2026-02-01", schedule: { interval: 1, monthDay: 30 } });
    await createRule("daily", { startDate: "2026-03-28", frequency: "daily", schedule: { interval: 3 } });
    const tick = (at) => recordDueFixedPayments(sql, new Date(at), () => {}, userId);
    expect((await tick("2026-03-30T14:59:59Z")).created).toBe(4);
    expect((await tick("2026-03-30T15:00:00Z")).created).toBe(2);
    const rows = await sql`SELECT id FROM payments WHERE user_id = ${userId} ORDER BY id`;
    expect(rows.map((row) => row.id)).toEqual([
      "recurring:daily:2026-03-28", "recurring:daily:2026-03-31",
      "recurring:last:2026-02-28", "recurring:last:2026-03-31",
      "recurring:thirty:2026-02-28", "recurring:thirty:2026-03-30",
    ]);
  });

  it("omits an archived group only for newly recorded occurrences", async () => {
    await sql`INSERT INTO groups (user_id, id, name) VALUES (${userId}, 'trip', '旅行')`;
    await createRule("trip-rule");
    await sql`UPDATE recurring_payments SET group_id = 'trip' WHERE user_id = ${userId} AND id = 'trip-rule'`;
    await recordDueFixedPayments(sql, new Date("2026-01-31T09:00:00+09:00"), () => {}, userId);
    await sql`UPDATE groups SET status = 'archived' WHERE user_id = ${userId} AND id = 'trip'`;
    await recordDueFixedPayments(sql, new Date("2026-02-28T09:00:00+09:00"), () => {}, userId);
    await sql`UPDATE groups SET status = 'active' WHERE user_id = ${userId} AND id = 'trip'`;
    await recordDueFixedPayments(sql, clock, () => {}, userId);
    const rows = await sql`
      SELECT group_id FROM payments WHERE user_id = ${userId} ORDER BY recurring_occurrence_date
    `;
    expect(rows.map((row) => row.group_id)).toEqual(["trip", null, "trip"]);
  });

  it("never auto-records variable/paused rules and honors end-date bounds", async () => {
    await createRule("short-fixed", { endDate: "2026-02-28" });
    await createRule("variable", { amountType: "variable", amount: null });
    await createRule("fixed-confirm", { recordingMode: "confirm" });
    await createRule("paused", { active: false });

    const result = await recordDueFixedPayments(sql, clock, () => {}, userId);
    expect(result.created).toBe(2);
    const rows = await sql`
      SELECT recurring_payment_id AS rule_id, recurring_occurrence_date::text AS occurrence
      FROM payments WHERE user_id = ${userId} ORDER BY recurring_occurrence_date
    `;
    expect(rows.map((row) => [row.rule_id, row.occurrence])).toEqual([
      ["short-fixed", "2026-01-31"],
      ["short-fixed", "2026-02-28"],
    ]);
  });

  it("does not record a skipped occurrence and still records the others", async () => {
    await createRule("skip-fixed");
    await sql`
      INSERT INTO recurring_occurrence_skips (
        id, user_id, recurring_payment_id, occurrence_date, is_skipped
      ) VALUES (
        ${`recurring-skip:skip-fixed:2026-02-28`}, ${userId}, 'skip-fixed', '2026-02-28'::date, true
      )
    `;
    const result = await recordDueFixedPayments(sql, clock, () => {}, userId);
    expect(result.created).toBe(2);
    const rows = await sql`
      SELECT recurring_occurrence_date::text AS occurrence
      FROM payments WHERE user_id = ${userId} ORDER BY recurring_occurrence_date
    `;
    expect(rows.map((row) => row.occurrence)).toEqual(["2026-01-31", "2026-03-31"]);
  });

  it("records zero once, distinguishes skipped occurrences, and supports the largest safe integer", async () => {
    await createRule("zero-fixed", { amount: 0 });
    await createRule("large-fixed", {
      amount: Number.MAX_SAFE_INTEGER, startDate: "2026-03-31", endDate: "2026-03-31",
    });
    await createRule("zero-confirm", { amount: 0, recordingMode: "confirm" });
    await sql`
      INSERT INTO recurring_occurrence_skips (
        id, user_id, recurring_payment_id, occurrence_date, is_skipped
      ) VALUES (
        'recurring-skip:zero-fixed:2026-02-28', ${userId}, 'zero-fixed', '2026-02-28'::date, true
      )
    `;
    const result = await recordDueFixedPayments(sql, clock, () => {}, userId);
    expect(result).toMatchObject({ created: 3, scanned: 4, skipped: 0 });
    const rows = await sql`
      SELECT id, amount::text AS amount, deleted_at FROM payments
      WHERE user_id = ${userId} ORDER BY id
    `;
    expect(rows.map((row) => [row.id, row.amount])).toEqual([
      [recurringPaymentId("large-fixed", "2026-03-31"), String(Number.MAX_SAFE_INTEGER)],
      [recurringPaymentId("zero-fixed", "2026-01-31"), "0"],
      [recurringPaymentId("zero-fixed", "2026-03-31"), "0"],
    ]);

    // A real zero-yen Payment still consumes an occurrence after deletion.
    await sql`UPDATE payments SET deleted_at = now() WHERE user_id = ${userId} AND id = 'recurring:zero-fixed:2026-01-31'`;
    expect(await recordDueFixedPayments(sql, clock, () => {}, userId)).toMatchObject({ created: 0, scanned: 4 });
    const [deleted] = await sql`SELECT amount::text AS amount, deleted_at FROM payments
      WHERE user_id = ${userId} AND id = 'recurring:zero-fixed:2026-01-31'`;
    expect(deleted.amount).toBe("0");
    expect(deleted.deleted_at).not.toBeNull();
    const [count] = await sql`SELECT count(*)::int AS count FROM payments WHERE user_id = ${userId}`;
    expect(count.count).toBe(3);
  });

  it("serializes concurrent invocations and keeps one Payment per occurrence", async () => {
    await createRule("one-week", { startDate: "2026-03-31", frequency: "weekly" });
    const results = await Promise.all([
      recordDueFixedPayments(sql, clock, () => {}, userId),
      recordDueFixedPayments(sql, clock, () => {}, userId),
    ]);
    expect(results[0].created + results[1].created).toBe(1);
    const [count] = await sql`SELECT count(*)::int AS count FROM payments WHERE user_id = ${userId}`;
    expect(count.count).toBe(1);
  });
});
