import type { RecurringPayment } from "./types";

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

function occurrenceAt(anchor: CivilDate, frequency: RecurringPayment["frequency"], index: number): string {
  if (frequency === "weekly") {
    return addCalendarDays(renderDate(anchor), 7 * index);
  }
  if (frequency === "monthly") {
    const monthIndex = anchor.year * 12 + anchor.month - 1 + index;
    const year = Math.floor(monthIndex / 12);
    const month = (monthIndex % 12) + 1;
    return renderDate({ year, month, day: Math.min(anchor.day, daysInMonth(year, month)) });
  }
  const year = anchor.year + index;
  return renderDate({ year, month: anchor.month, day: Math.min(anchor.day, daysInMonth(year, anchor.month)) });
}

function initialIndex(anchor: CivilDate, frequency: RecurringPayment["frequency"], cutoff: CivilDate) {
  if (frequency === "weekly") return Math.max(0, Math.floor((dayIndex(cutoff) - dayIndex(anchor)) / 7) - 1);
  if (frequency === "monthly") return Math.max(0, (cutoff.year - anchor.year) * 12 + cutoff.month - anchor.month - 1);
  return Math.max(0, cutoff.year - anchor.year - 1);
}

/**
 * Scheduled Japan-local dates in an inclusive interval. Monthly/yearly dates
 * clamp to the *anchor* day, so 31st -> Feb 28/29 -> Mar 31 (no drift).
 * This does not inspect isActive: history can be explained after a rule stops.
 */
export function occurrencesThrough(rule: Pick<RecurringPayment, "startDate" | "endDate" | "frequency">, startCutoffDate: string, throughDate: string): string[] {
  const anchor = parseDate(rule.startDate);
  const cutoff = parseDate(startCutoffDate);
  parseDate(throughDate);
  if (rule.endDate !== null) parseDate(rule.endDate);
  if (throughDate < startCutoffDate || throughDate < rule.startDate) return [];
  const end = rule.endDate && rule.endDate < throughDate ? rule.endDate : throughDate;
  if (end < rule.startDate || end < startCutoffDate) return [];

  const result: string[] = [];
  const start = initialIndex(anchor, rule.frequency, cutoff);
  for (let index = start; index < start + 50_000; index += 1) {
    const date = occurrenceAt(anchor, rule.frequency, index);
    if (date > end) break;
    if (date >= startCutoffDate && date >= rule.startDate) result.push(date);
  }
  return result;
}

/** Next due date strictly after `afterDate`, or null for inactive/ended rules. */
export function nextOccurrenceDate(rule: RecurringPayment, afterDate: string): string | null {
  if (!rule.isActive || rule.deletedAt) return null;
  parseDate(afterDate);
  const cutoff = addCalendarDays(afterDate, 1);
  const anchor = parseDate(rule.startDate);
  const start = initialIndex(anchor, rule.frequency, parseDate(cutoff));
  for (let index = start; index < start + 4; index += 1) {
    const date = occurrenceAt(anchor, rule.frequency, index);
    if (date < cutoff || date < rule.startDate) continue;
    return rule.endDate && date > rule.endDate ? null : date;
  }
  return null;
}
