/**
 * Slot maths for token booking. Pure functions: no database and no clock (the caller passes `now`).
 *
 * A clinic day is a calendar date ("2026-10-15") in the business's time zone (Asia/Kolkata for every
 * clinic today). Netlify's servers run in UTC, so nothing here uses the server's local date: every
 * conversion goes through the time zone explicitly.
 */

import { addDays, daysBetween, weekdayOf } from '../../shared/dates.ts';

// The date arithmetic is shared with the dashboards' calendars.
export { addDays, daysBetween, weekdayOf };

/** A doctor's consulting session on one weekday. Times are wall-clock "HH:MM" or "HH:MM:SS". */
export type SessionTimes = { weekday: number; startsAt: string; endsAt: string };
export type Slot = { token: number; startsAt: Date; endsAt: Date };
/** A blocked part of one day, in minutes after midnight (from `start` up to `end`). */
export type Period = { start: number; end: number };

/** The highest token the database accepts (appointments.token). */
export const MAX_TOKEN = 500;

const ymd = (date: string) => date.split('-').map(Number) as [number, number, number];

/** The calendar date in `timeZone` at the instant `now`, as "YYYY-MM-DD". */
export function localDate(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** Minutes after midnight for "HH:MM" or "HH:MM:SS". */
export function minutesOf(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

/** How far `timeZone`'s wall clock is ahead of UTC at the instant `at`, in minutes (+330 for India). */
function offsetMinutes(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const wall = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'));
  return Math.round((wall - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}

/** The instant at which the wall clock in `timeZone` shows `date`, `minutes` after midnight. */
export function zonedInstant(date: string, minutes: number, timeZone: string): Date {
  const [y, m, d] = ymd(date);
  const wall = Date.UTC(y, m - 1, d, 0, minutes);
  const first = wall - offsetMinutes(new Date(wall), timeZone) * 60_000;
  // A second pass corrects for an offset change between the guess and the answer (summer time;
  // India has none, but the business time zone is a setting).
  return new Date(wall - offsetMinutes(new Date(first), timeZone) * 60_000);
}

/**
 * Every slot of one doctor's day, numbered 1, 2, 3… in time order across the day's sessions. A slot
 * that would run past the end of its session is not offered. Example: sessions 10:00-13:00 and
 * 17:00-20:00 with 15-minute slots give tokens 1-12 in the morning and 13-24 in the evening.
 */
export function daySlots(sessions: SessionTimes[], date: string, slotMinutes: number, timeZone: string): Slot[] {
  const weekday = weekdayOf(date);
  const today = sessions
    .filter((s) => s.weekday === weekday)
    .map((s) => ({ start: minutesOf(s.startsAt), end: minutesOf(s.endsAt) }))
    .sort((a, b) => a.start - b.start);
  const slots: Slot[] = [];
  let earliest = 0; // overlapping sessions never produce two slots for the same minutes
  for (const session of today) {
    for (let start = Math.max(session.start, earliest); start + slotMinutes <= session.end; start += slotMinutes) {
      if (slots.length === MAX_TOKEN) return slots;
      slots.push({
        token: slots.length + 1,
        startsAt: zonedInstant(date, start, timeZone),
        endsAt: zonedInstant(date, start + slotMinutes, timeZone),
      });
      earliest = start + slotMinutes;
    }
  }
  return slots;
}

/**
 * Whether a slot overlaps one of its day's blocked periods. Blocking a period never renumbers the
 * day's tokens: the slots inside it are just not offered or bookable.
 */
export function isBlocked(slot: Slot, date: string, periods: Period[], timeZone: string): boolean {
  return periods.some(
    (p) => slot.startsAt.getTime() < zonedInstant(date, p.end, timeZone).getTime() && slot.endsAt.getTime() > zonedInstant(date, p.start, timeZone).getTime(),
  );
}

/**
 * The first free slot after token `afterToken` that starts at least `minNoticeMinutes` from now,
 * or null when none is left that day.
 */
export function nextFreeSlot(options: {
  slots: Slot[];
  takenTokens: Iterable<number>;
  afterToken?: number;
  now: Date;
  minNoticeMinutes: number;
}): Slot | null {
  const taken = new Set(options.takenTokens);
  const earliest = options.now.getTime() + options.minNoticeMinutes * 60_000;
  return (
    options.slots.find((slot) => slot.token > (options.afterToken ?? 0) && !taken.has(slot.token) && slot.startsAt.getTime() >= earliest) ?? null
  );
}
