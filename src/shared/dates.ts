/**
 * Calendar-date arithmetic on "YYYY-MM-DD" strings, shared by the booking engine and the dashboards'
 * calendars. A clinic day is a date in the business's time zone, so nothing here looks at a clock or
 * a time zone: the dates are worked out as UTC calendar days, which never shift.
 */

const ymd = (date: string) => date.split('-').map(Number) as [number, number, number];

/** The date `days` after `date` (negative goes back). */
export function addDays(date: string, days: number): string {
  const [y, m, d] = ymd(date);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (both "YYYY-MM-DD"). */
export function daysBetween(from: string, to: string): number {
  const [y1, m1, d1] = ymd(from);
  const [y2, m2, d2] = ymd(to);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000);
}

/** 0 = Sunday … 6 = Saturday, like Postgres extract(dow) and booking_sessions.weekday. */
export function weekdayOf(date: string): number {
  const [y, m, d] = ymd(date);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** The first day of the month `date` is in. */
export function monthStart(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

/** The first day of the month `months` after the one `date` is in (negative goes back). */
export function addMonths(date: string, months: number): string {
  const [y, m] = ymd(date);
  return new Date(Date.UTC(y, m - 1 + months, 1)).toISOString().slice(0, 10);
}

/** The Monday on or before `date`: weeks in the calendars start on Monday. */
export function weekStart(date: string): string {
  return addDays(date, -((weekdayOf(date) + 6) % 7));
}

export const DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

/** Whether `value` is a real calendar date written as "YYYY-MM-DD". */
export function isDate(value: string): boolean {
  if (!DATE_FORMAT.test(value)) return false;
  const [y, m, d] = ymd(value);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}
