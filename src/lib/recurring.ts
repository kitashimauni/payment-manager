import type { RecurringPayment, RecurringSchedule } from "./types";

const DAY_MS = 86_400_000;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

type CivilDate = { year: number; month: number; day: number };

function parseDate(value: string): CivilDate {
  const match = DATE_PATTERN.exec(value);
  if (!match) throw new Error(`Invalid recurring date: ${value}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new Error(`Invalid recurring date: ${value}`);
  }
  return { year, month, day };
}

function daysInMonth(year: number, month: number) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function dayIndex(date: CivilDate) {
  return Math.floor(Date.UTC(date.year, date.month - 1, date.day) / DAY_MS);
}

function renderDate(date: CivilDate) {
  return `${String(date.year).padStart(4, "0")}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;
}

export function isCivilDate(value: string): boolean {
  try {
    parseDate(value);
    return true;
  } catch {
    return false;
  }
}

/** Calendar arithmetic on civil dates avoids ambiguous browser/server time zones. */
export function addCalendarDays(date: string, days: number): string {
  if (!Number.isSafeInteger(days)) throw new Error("Day offset must be an integer");
  const timestamp = (dayIndex(parseDate(date)) + days) * DAY_MS;
  return new Date(timestamp).toISOString().slice(0, 10);
}

export function todayInJapan(now: Date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const find = (part: string) => parts.find((value) => value.type === part)?.value ?? "";
  return `${find("year")}-${find("month")}-${find("day")}`;
}

/** Same occurrence gets the same Payment ID on every device and in the scheduler. */
export function recurringPaymentId(ruleId: string, occurrenceDate: string) {
  if (!ruleId || ruleId.length > 150 || !isCivilDate(occurrenceDate)) throw new Error("Invalid recurring occurrence identity");
  return `recurring:${ruleId}:${occurrenceDate}`;
}

/** Deterministic skip-state identity for one occurrence. */
export function recurringOccurrenceSkipId(ruleId: string, occurrenceDate: string) {
  if (!ruleId || ruleId.length > 150 || !isCivilDate(occurrenceDate)) throw new Error("Invalid recurring skip identity");
  return `recurring-skip:${ruleId}:${occurrenceDate}`;
}

/** Existing backups/rules keep their pre-recording-mode behavior. */
export function defaultRecordingMode(amountType: RecurringPayment["amountType"]): RecurringPayment["recordingMode"] {
  return amountType === "variable" ? "confirm" : "automatic";
}

type RuleDates = Pick<RecurringPayment, "startDate" | "endDate" | "frequency" | "schedule">;

export function isRecurringFrequency(value: unknown): value is RecurringPayment["frequency"] {
  return value === "daily" || value === "weekly" || value === "monthly" || value === "yearly";
}

export function isRecurringSchedule(
  frequency: RecurringPayment["frequency"], value: unknown,
): value is RecurringSchedule | undefined {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).some((key) => !["interval", "weekdays", "monthDay"].includes(key))) return false;
  const { interval, weekdays, monthDay } = value as Partial<RecurringSchedule>;
  if (typeof interval !== "number" || !Number.isInteger(interval) || interval < 1 || interval > 9999) return false;
  if (weekdays !== undefined) {
    if (frequency !== "weekly" || !Array.isArray(weekdays) || !weekdays.length || weekdays.length > 7) return false;
    if (new Set(weekdays).size !== weekdays.length || !weekdays.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)) return false;
  }
  return monthDay === undefined || (frequency === "monthly" &&
    (monthDay === "last" || (Number.isInteger(monthDay) && monthDay >= 1 && monthDay <= 31)));
}

function monthIndex(date: CivilDate) {
  return date.year * 12 + date.month - 1;
}

/**
 * Jump to the period containing the cutoff, always counting from the original
 * anchor. Using the same iterator for previews and catch-up avoids date drift.
 */
function* scheduledDates(rule: RuleDates, cutoff: string, through: string): Generator<string> {
  const { frequency, schedule } = rule;
  if (!isRecurringFrequency(frequency) || !isRecurringSchedule(frequency, schedule)) {
    throw new Error("Invalid recurring schedule");
  }
  const anchor = parseDate(rule.startDate);
  const lower = parseDate(cutoff);
  const upper = parseDate(through);
  const endDate = rule.endDate === null ? null : parseDate(rule.endDate);
  const first = dayIndex(lower) < dayIndex(anchor) ? anchor : lower;
  const last = endDate && dayIndex(endDate) < dayIndex(upper) ? endDate : upper;
  const from = dayIndex(first);
  const to = dayIndex(last);
  if (from > to) return;
  const interval = schedule?.interval ?? 1;

  if (frequency === "daily" || frequency === "weekly") {
    const start = dayIndex(anchor);
    const weekly = frequency === "weekly";
    const stride = interval * (weekly ? 7 : 1);
    // Day zero (1970-01-01) was Thursday, three days after Monday.
    const anchorOffset = weekly ? (start + 3) % 7 : 0;
    const base = start - anchorOffset;
    const offsets = schedule?.weekdays?.map((day) => (day + 6) % 7).sort((a, b) => a - b) ?? [anchorOffset];
    const initial = base + Math.floor((from - base) / stride) * stride;
    for (let period = initial; period <= to; period += stride) {
      for (const offset of offsets) {
        const day = period + offset;
        if (day > to) return;
        if (day >= from) yield new Date(day * DAY_MS).toISOString().slice(0, 10);
      }
    }
    return;
  }

  const stride = interval * (frequency === "yearly" ? 12 : 1);
  const base = monthIndex(anchor);
  const initial = base + Math.floor((monthIndex(first) - base) / stride) * stride;
  const target = schedule?.monthDay ?? anchor.day;
  for (let index = initial; index <= monthIndex(last); index += stride) {
    const year = Math.floor(index / 12);
    const month = index % 12 + 1;
    const end = daysInMonth(year, month);
    const date = { year, month, day: target === "last" ? end : Math.min(target, end) };
    const day = dayIndex(date);
    if (day >= from && day <= to) yield renderDate(date);
  }
}

/** Inclusive JST calendar dates. Historical enumeration also works for stopped rules. */
export function occurrencesThrough(rule: RuleDates, startCutoffDate: string, throughDate: string): string[] {
  return Array.from(scheduledDates(rule, startCutoffDate, throughDate));
}

/** Next date strictly after afterDate, or null for inactive or ended rules. */
export function nextOccurrenceDate(
  rule: RuleDates & Pick<RecurringPayment, "isActive" | "deletedAt">, afterDate: string,
): string | null {
  if (!rule.isActive || rule.deletedAt || afterDate === "9999-12-31") return null;
  const next = scheduledDates(rule, addCalendarDays(afterDate, 1), "9999-12-31").next();
  return next.done ? null : next.value;
}
