/**
 * How the dashboards write dates, times and hours. Times are shown in the clinic's time zone (from the
 * API), never the browser's, so a receptionist and an admin abroad see the same times.
 */
import { addDays, weekdayOf } from '../../../shared/dates';
import { WEEKDAY_NAMES } from '../../../shared/domain';
import type { WeeklyHours } from '../api';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const parts = (date: string) => date.split('-').map(Number) as [number, number, number];

/** "6:15 PM" in the clinic's time zone. */
export function timeLabel(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit', hour12: true })
    .format(new Date(iso))
    .replace(/[  ]/g, ' ');
}

/** "6:15–6:30 PM", or "11:45 AM–12:00 PM" across noon. */
export function slotRange(startsAt: string, endsAt: string, timeZone: string): string {
  const from = timeLabel(startsAt, timeZone);
  const to = timeLabel(endsAt, timeZone);
  const [fromTime, fromHalf] = from.split(' ');
  return fromHalf === to.split(' ')[1] ? `${fromTime}–${to}` : `${from}–${to}`;
}

/** "Thu 15 Oct". */
export function shortDate(date: string): string {
  const [, m, d] = parts(date);
  return `${WEEKDAY_NAMES[weekdayOf(date)].slice(0, 3)} ${d} ${MONTHS[m - 1].slice(0, 3)}`;
}

/** "Thursday, 15 October 2026". */
export function longDate(date: string): string {
  const [y, m, d] = parts(date);
  return `${WEEKDAY_NAMES[weekdayOf(date)]}, ${d} ${MONTHS[m - 1]} ${y}`;
}

/** "October 2026". */
export function monthTitle(date: string): string {
  const [y, m] = parts(date);
  return `${MONTHS[m - 1]} ${y}`;
}

/** "Today", "Tomorrow" or "Yesterday", else null. */
export function relativeDay(date: string, today: string): string | null {
  if (date === today) return 'Today';
  if (date === addDays(today, 1)) return 'Tomorrow';
  if (date === addDays(today, -1)) return 'Yesterday';
  return null;
}

/** "10:00" → "10:00 AM"; hours are written as the clinic enters them. */
export function clock(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** "Mon–Sat 10:00 AM–1:00 PM, 5:00–8:00 PM; Sun day off"-style summary of a week of hours. */
export function hoursSummary(hours: WeeklyHours): string {
  if (!hours.length) return 'No working hours set';
  const byDay = new Map<number, string>();
  for (const h of [...hours].sort((a, b) => a.weekday - b.weekday || a.start.localeCompare(b.start))) {
    byDay.set(h.weekday, [byDay.get(h.weekday), `${clock(h.start)}–${clock(h.end)}`].filter(Boolean).join(', '));
  }
  const groups: { days: number[]; times: string }[] = [];
  for (const day of [1, 2, 3, 4, 5, 6, 0]) {
    const times = byDay.get(day);
    if (!times) continue;
    const last = groups.at(-1);
    if (last && last.times === times && (last.days.at(-1)! + 1) % 7 === day) last.days.push(day);
    else groups.push({ days: [day], times });
  }
  const name = (d: number) => WEEKDAY_NAMES[d].slice(0, 3);
  return groups.map((g) => `${g.days.length > 1 ? `${name(g.days[0])}–${name(g.days.at(-1)!)}` : name(g.days[0])} ${g.times}`).join('; ');
}
