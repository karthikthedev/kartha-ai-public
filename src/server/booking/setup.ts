/**
 * A clinic's booking setup (doctors, their weekly sessions, closures, numbers and limits) from one
 * JSON document, used by `npm run clinic:setup` and the call simulator. The dashboard's booking
 * settings (step A7) can reuse applyClinicSetup.
 *
 *   {
 *     "exophone": "+918047000000", "receptionPhone": "+919800000000",
 *     "doctors": [
 *       { "key": 1, "name": "Dr. Ramesh Kumar", "specialty": "General physician", "slotMinutes": 15,
 *         "sessions": { "mon-sat": ["10:00-13:00", "17:00-20:00"] } }
 *     ],
 *     "closures": [{ "date": "2026-10-20", "reason": "Diwali" }]
 *   }
 */
import { z } from 'zod';
import { limits } from '../../shared/domain.ts';
import type { Database, Queryable } from '../db/client.ts';
import { normalisePhone } from '../phone.ts';
import { APPOINTMENT_COLUMNS, getBookingBusiness, listDoctors, lockDoctor, type AppointmentRow } from './book.ts';
import { toAppointmentDto, type AppointmentDto } from './calendar.ts';
import { scheduleImpact, type ScheduleConflict } from './manage.ts';
import { daySlots, localDate, minutesOf, type SessionTimes } from './slots.ts';

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

/** "mon-sat" → [1…6]; "sat-mon" wraps; "daily" is every day; "sun" → [0]. */
export function parseDays(spec: string): number[] | null {
  const s = spec.trim().toLowerCase();
  if (s === 'daily' || s === 'all') return [0, 1, 2, 3, 4, 5, 6];
  const days = new Set<number>();
  for (const part of s.split(',')) {
    const [from, to] = part.trim().split('-').map((d) => DAY_NAMES.indexOf(d.trim().slice(0, 3) as (typeof DAY_NAMES)[number]));
    if (from < 0 || (to !== undefined && to < 0)) return null;
    for (let d = from; ; d = (d + 1) % 7) {
      days.add(d);
      if (to === undefined || d === to) break;
    }
  }
  return [...days].sort();
}

const TIME_RANGE = /^([01]\d|2[0-3]):([0-5]\d)\s*-\s*([01]\d|2[0-3]):([0-5]\d)$/;

const phone = (label: string) =>
  z
    .string()
    .trim()
    .transform((value, ctx) => {
      const normalised = normalisePhone(value);
      if (!normalised || !/^\+91\d{10}$/.test(normalised)) {
        ctx.addIssue({ code: 'custom', message: `${label} must be an Indian number, e.g. +918047000000.` });
        return z.NEVER;
      }
      return normalised;
    });

const doctorSchema = z.object({
  key: z.int().min(1, 'Doctor keys are 1 to 8 (9 is reception).').max(8, 'Doctor keys are 1 to 8 (9 is reception).'),
  name: z.string().trim().min(1).max(limits.doctorNameChars),
  specialty: z.string().trim().max(limits.doctorSpecialtyChars).optional(),
  slotMinutes: z.int().min(5).max(120).default(15),
  active: z.boolean().default(true),
  sessions: z.record(z.string(), z.array(z.string().regex(TIME_RANGE, 'Write sessions like "10:00-13:00" (24-hour clock).'))),
});

export const clinicSetupSchema = z
  .object({
    exophone: phone('exophone'),
    receptionPhone: phone('receptionPhone'),
    bookingEnabled: z.boolean().default(true),
    bookingDays: z.int().min(1).max(14).default(2),
    minNoticeMinutes: z.int().min(0).max(240).default(10),
    maxBookingsPerPhonePerDay: z.int().min(1).max(10).default(2),
    doctors: z.array(doctorSchema).min(1, 'Add at least one doctor.').max(limits.doctorsPerBusiness),
    closures: z
      .array(
        z.object({
          date: z.iso.date(),
          doctorKey: z.int().min(1).max(8).optional(),
          reason: z.string().trim().max(200).optional(),
        }),
      )
      .default([]),
  })
  .superRefine((setup, ctx) => {
    const keys = new Set<number>();
    const names = new Set<string>();
    setup.doctors.forEach((doctor, i) => {
      if (keys.has(doctor.key)) ctx.addIssue({ code: 'custom', path: ['doctors', i, 'key'], message: `Key ${doctor.key} is used by two doctors.` });
      if (names.has(doctor.name.toLowerCase())) ctx.addIssue({ code: 'custom', path: ['doctors', i, 'name'], message: `Two doctors are called ${doctor.name}.` });
      keys.add(doctor.key);
      names.add(doctor.name.toLowerCase());
      const byDay = new Map<number, [number, number][]>();
      for (const [spec, ranges] of Object.entries(doctor.sessions)) {
        const days = parseDays(spec);
        if (!days) {
          ctx.addIssue({ code: 'custom', path: ['doctors', i, 'sessions', spec], message: `"${spec}" isn't a day: use mon, tue … sun, a range like mon-sat, or daily.` });
          continue;
        }
        for (const range of ranges) {
          const m = TIME_RANGE.exec(range.trim());
          if (!m) continue;
          const start = Number(m[1]) * 60 + Number(m[2]);
          const end = Number(m[3]) * 60 + Number(m[4]);
          if (end <= start) ctx.addIssue({ code: 'custom', path: ['doctors', i, 'sessions', spec], message: `${range} ends before it starts.` });
          for (const day of days) byDay.set(day, [...(byDay.get(day) ?? []), [start, end]]);
        }
      }
      for (const [day, ranges] of byDay) {
        const sorted = ranges.sort((a, b) => a[0] - b[0]);
        for (let j = 1; j < sorted.length; j++) {
          if (sorted[j][0] < sorted[j - 1][1]) {
            ctx.addIssue({ code: 'custom', path: ['doctors', i, 'sessions'], message: `${doctor.name} has overlapping sessions on ${DAY_NAMES[day]}.` });
          }
        }
      }
    });
    setup.closures.forEach((closure, i) => {
      if (closure.doctorKey !== undefined && !keys.has(closure.doctorKey)) {
        ctx.addIssue({ code: 'custom', path: ['closures', i, 'doctorKey'], message: `No doctor has key ${closure.doctorKey}.` });
      }
    });
  });

export type ClinicSetup = z.infer<typeof clinicSetupSchema>;

/** A doctor's sessions as rows (weekday, start, end). */
export function sessionRows(doctor: ClinicSetup['doctors'][number]): SessionTimes[] {
  const rows: SessionTimes[] = [];
  for (const [spec, ranges] of Object.entries(doctor.sessions)) {
    for (const day of parseDays(spec) ?? []) {
      for (const range of ranges) {
        const [startsAt, endsAt] = range.split('-').map((t) => t.trim());
        rows.push({ weekday: day, startsAt, endsAt });
      }
    }
  }
  return rows.sort((a, b) => a.weekday - b.weekday || minutesOf(a.startsAt) - minutesOf(b.startsAt));
}

/** "Mon-Sat 10:00-13:00, 17:00-20:00 (24 tokens a day)" for one doctor: what the scripts print. */
export function describeDoctor(doctor: ClinicSetup['doctors'][number]): string {
  const rows = sessionRows(doctor);
  const timesByDay = new Map<number, string>();
  for (const r of rows) timesByDay.set(r.weekday, [timesByDay.get(r.weekday), `${r.startsAt}-${r.endsAt}`].filter(Boolean).join(', '));
  // Days with the same hours together, Monday first.
  const groups = new Map<string, number[]>();
  for (const day of [1, 2, 3, 4, 5, 6, 0]) {
    const times = timesByDay.get(day);
    if (times) groups.set(times, [...(groups.get(times) ?? []), day]);
  }
  const name = (d: number) => DAY_NAMES[d][0].toUpperCase() + DAY_NAMES[d].slice(1);
  const dayList = (days: number[]) => {
    const runs: number[][] = [];
    for (const day of days) {
      const run = runs.at(-1);
      if (run && (run.at(-1)! + 1) % 7 === day) run.push(day);
      else runs.push([day]);
    }
    return runs.map((run) => (run.length > 2 ? `${name(run[0])}-${name(run.at(-1)!)}` : run.map(name).join(', '))).join(', ');
  };
  return [...groups]
    .map(([times, days]) => {
      // Count on a date with that weekday: 2026-10-11 was a Sunday.
      const tokens = daySlots(rows, `2026-10-${String(11 + days[0]).padStart(2, '0')}`, doctor.slotMinutes, 'UTC').length;
      return `${dayList(days)} ${times} (${tokens} tokens a day)`;
    })
    .join('; ');
}

/** An upcoming closure that applying a setup would delete without putting it back. */
export type RemovedClosure = { date: string; doctor: string | null; period: string | null; reason: string | null; addedInDashboard: boolean };

/**
 * The closures from `today` on that applying `setup` would delete and not put back: whole days the file
 * doesn't list for the same doctor (or the whole clinic), and every blocked period (a file has whole days
 * only). Closures a clinic added in its dashboard are the usual case: the file doesn't know them.
 */
export async function closuresRemovedBy(q: Queryable, businessId: string, setup: ClinicSetup, today: string): Promise<RemovedClosure[]> {
  const rows = await q.query<{ closed_on: string; doctor: string | null; starts_at: string | null; ends_at: string | null; reason: string | null; created_by: string | null }>(
    `SELECT c.closed_on::text AS closed_on, d.name AS doctor, c.starts_at::text AS starts_at, c.ends_at::text AS ends_at, c.reason, c.created_by
       FROM booking_closures c LEFT JOIN doctors d ON d.business_id = c.business_id AND d.id = c.doctor_id
      WHERE c.business_id = $1 AND c.closed_on >= $2
      ORDER BY c.closed_on, c.starts_at NULLS FIRST, d.name NULLS FIRST`,
    [businessId, today],
  );
  // Doctors are matched by name (applyClinicSetup), so a file's closure for key N is the closure of the doctor it names.
  const putBack = new Set(
    setup.closures.map((closure) => `${closure.date}|${(setup.doctors.find((d) => d.key === closure.doctorKey)?.name ?? '').toLowerCase()}`),
  );
  return rows.rows
    .filter((row) => row.starts_at !== null || !putBack.has(`${row.closed_on}|${(row.doctor ?? '').toLowerCase()}`))
    .map((row) => ({
      date: row.closed_on,
      doctor: row.doctor,
      period: row.starts_at && row.ends_at ? `${row.starts_at.slice(0, 5)}-${row.ends_at.slice(0, 5)}` : null,
      reason: row.reason,
      addedInDashboard: row.created_by !== null,
    }));
}

/** "2026-12-25, whole clinic: Christmas (added in a dashboard)", for the setup script's messages. */
export function describeRemovedClosure(closure: RemovedClosure): string {
  const what = `${closure.date}${closure.period ? ` ${closure.period}` : ''}, ${closure.doctor ?? 'whole clinic'}`;
  return `${what}${closure.reason ? `: ${closure.reason}` : ''}${closure.addedInDashboard ? ' (added in a dashboard)' : ''}`;
}

/** Applying a setup would remove upcoming closures the file doesn't list, and replaceClosures wasn't given. Nothing was saved. */
export class ClosuresWouldBeRemoved extends Error {
  readonly closures: RemovedClosure[];
  constructor(closures: RemovedClosure[]) {
    super(`${closures.length} upcoming ${closures.length === 1 ? 'closure' : 'closures'} not in the file would be removed`);
    this.name = 'ClosuresWouldBeRemoved';
    this.closures = closures;
  }
}

/** Bookings or closures changed between a setup's check and its apply. Nothing was saved. */
export class SetupChangedSinceCheck extends Error {
  constructor() {
    super('Bookings or closures changed since the check');
    this.name = 'SetupChangedSinceCheck';
  }
}

/**
 * Applies a setup that was checked first (`npm run clinic:setup`). Under every doctor's lock it checks the
 * upcoming bookings and closures again and saves only if they still pass as checked: no booking would move,
 * kept bookings only with `keepBookings`, and exactly the closures the check listed (`removing`) are removed,
 * never one added since. Otherwise it throws SetupChangedSinceCheck and saves nothing.
 */
export async function applyCheckedSetup(
  db: Database,
  businessId: string,
  setup: ClinicSetup,
  checked: { removing: RemovedClosure[]; keepBookings: boolean },
  timezone: string,
  now: Date,
): Promise<{ doctorIds: Record<number, string> }> {
  return db.transaction(async (tx) => {
    await lockClinicDoctors(tx, businessId);
    const impact = await setupImpact(tx, businessId, setup, now);
    if (impact.moved.length || (impact.kept.length && !checked.keepBookings)) throw new SetupChangedSinceCheck();
    const today = localDate(now, timezone);
    if (JSON.stringify(await closuresRemovedBy(tx, businessId, setup, today)) !== JSON.stringify(checked.removing)) throw new SetupChangedSinceCheck();
    return applyClinicSetup(tx, businessId, setup, today, now, { replaceClosures: checked.removing.length > 0 });
  });
}

/**
 * Takes every doctor's booking lock exclusively, as the dashboards do before they change hours or closures
 * (booking/manage.ts): a phone booking waits until the setup is saved, so it can't take a token the new
 * hours or closures don't allow. In id order, as there, so two changes can't deadlock.
 */
export async function lockClinicDoctors(tx: Queryable, businessId: string): Promise<void> {
  const ids = (await listDoctors(tx, businessId, { includeInactive: true })).map((d) => d.id).sort();
  for (const id of ids) await lockDoctor(tx, id, 'exclusive');
}

/**
 * Applies a setup to a clinic, in the caller's transaction, under every doctor's lock. Doctors are
 * matched by name, so an existing doctor keeps their appointments when their key, hours or slot length
 * change; doctors left out are switched off, not deleted. Sessions are replaced, and closures from `today`
 * on are replaced (past ones stay as a record). Closures the file doesn't put back, such as ones a clinic
 * added in its dashboard, are removed only with `replaceClosures`; otherwise it throws
 * ClosuresWouldBeRemoved and saves nothing.
 */
export async function applyClinicSetup(
  tx: Queryable,
  businessId: string,
  setup: ClinicSetup,
  today: string,
  now: Date,
  options: { replaceClosures?: boolean } = {},
): Promise<{ doctorIds: Record<number, string> }> {
  await lockClinicDoctors(tx, businessId);
  const removed = await closuresRemovedBy(tx, businessId, setup, today);
  if (removed.length && !options.replaceClosures) throw new ClosuresWouldBeRemoved(removed);
  await tx.query(
    `UPDATE businesses SET exophone = $2, reception_phone = $3, booking_days = $4, min_notice_minutes = $5,
            max_bookings_per_phone_per_day = $6, booking_enabled = $7, updated_at = $8
      WHERE id = $1`,
    [businessId, setup.exophone, setup.receptionPhone, setup.bookingDays, setup.minNoticeMinutes, setup.maxBookingsPerPhonePerDay, setup.bookingEnabled, now],
  );
  // Switch everyone off first, so keys can move between doctors without clashing.
  await tx.query(`UPDATE doctors SET active = false, updated_at = $2 WHERE business_id = $1 AND active`, [businessId, now]);
  const existing = await tx.query<{ id: string; name: string }>(`SELECT id, name FROM doctors WHERE business_id = $1 ORDER BY created_at DESC`, [businessId]);
  const doctorIds: Record<number, string> = {};
  for (const doctor of setup.doctors) {
    const match = existing.rows.find((row) => row.name.toLowerCase() === doctor.name.toLowerCase());
    const values = [businessId, doctor.name, doctor.specialty ?? null, doctor.key, doctor.slotMinutes, doctor.active, now];
    const id = match
      ? (
          await tx.query<{ id: string }>(
            `UPDATE doctors SET name = $2, specialty = $3, menu_key = $4, slot_minutes = $5, active = $6, updated_at = $7
              WHERE business_id = $1 AND id = $8 RETURNING id`,
            [...values, match.id],
          )
        ).rows[0].id
      : (
          await tx.query<{ id: string }>(
            `INSERT INTO doctors (business_id, name, specialty, menu_key, slot_minutes, active, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING id`,
            values,
          )
        ).rows[0].id;
    doctorIds[doctor.key] = id;
    await tx.query(`DELETE FROM booking_sessions WHERE business_id = $1 AND doctor_id = $2`, [businessId, id]);
    for (const row of sessionRows(doctor)) {
      await tx.query(`INSERT INTO booking_sessions (business_id, doctor_id, weekday, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5)`, [
        businessId,
        id,
        row.weekday,
        row.startsAt,
        row.endsAt,
      ]);
    }
  }
  await tx.query(`DELETE FROM booking_closures WHERE business_id = $1 AND closed_on >= $2`, [businessId, today]);
  for (const closure of setup.closures) {
    if (closure.date < today) continue;
    await tx.query(`INSERT INTO booking_closures (business_id, doctor_id, closed_on, reason) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [
      businessId,
      closure.doctorKey ? doctorIds[closure.doctorKey] : null,
      closure.date,
      closure.reason ?? null,
    ]);
  }
  return { doctorIds };
}

/**
 * What applying a setup would do to the clinic's upcoming bookings, by the dashboards' rules:
 * `moved` bookings would get another time (new hours or slot length), so the setup must not be applied;
 * `kept` bookings stay as they are but fall on a newly closed day or belong to a doctor being switched
 * off, so the operator must acknowledge them (and the clinic should tell those patients).
 */
export async function setupImpact(q: Queryable, businessId: string, setup: ClinicSetup, now: Date): Promise<{ moved: ScheduleConflict[]; kept: { appointment: AppointmentDto; why: string }[] }> {
  const business = await getBookingBusiness(q, businessId);
  if (!business) return { moved: [], kept: [] };
  const today = localDate(now, business.timezone);
  const existing = await listDoctors(q, businessId, { includeInactive: true });
  const upcoming = await q.query<AppointmentRow>(
    `SELECT ${APPOINTMENT_COLUMNS} FROM appointments
      WHERE business_id = $1 AND status IN ('prebooked', 'booked', 'arrived') AND ends_at > $2 ORDER BY starts_at`,
    [businessId, now],
  );
  const moved: ScheduleConflict[] = [];
  const kept: { appointment: AppointmentDto; why: string }[] = [];
  for (const doctor of existing) {
    const planned = setup.doctors.find((d) => d.name.toLowerCase() === doctor.name.toLowerCase());
    if (planned?.active) {
      moved.push(...(await scheduleImpact(q, business, doctor, { sessions: sessionRows(planned), slotMinutes: planned.slotMinutes }, now)).conflicts);
    } else if (doctor.active) {
      for (const a of upcoming.rows.filter((r) => r.doctor_id === doctor.id)) kept.push({ appointment: toAppointmentDto(a), why: `${doctor.name} would be switched off` });
    }
  }
  for (const closure of setup.closures.filter((c) => c.date >= today)) {
    const planned = closure.doctorKey === undefined ? null : setup.doctors.find((d) => d.key === closure.doctorKey);
    const doctor = planned && existing.find((d) => d.name.toLowerCase() === planned.name.toLowerCase());
    for (const a of upcoming.rows.filter((r) => r.appt_date === closure.date && (!planned || r.doctor_id === doctor?.id))) {
      kept.push({ appointment: toAppointmentDto(a), why: `${closure.date} would be closed${planned ? ` for ${planned.name}` : ''}` });
    }
  }
  return { moved, kept };
}

/** Error messages for a setup file that doesn't validate, one line each. */
export function setupProblems(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.join('.') || 'file'}: ${issue.message}`);
}
