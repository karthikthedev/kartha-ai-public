/**
 * Changes made from the dashboards (the clinic's own, and Kartha's admin dashboard acting on a clinic),
 * with the rules that keep bookings safe:
 * - bookings go through bookSlot(), exactly like the phone menu's;
 * - a booking is confirmed, changed or cancelled, never deleted, and each change goes in its history;
 * - working hours and slot lengths can't change while that would move or remove an upcoming booking;
 *   closures, blocked times and switching a doctor off go ahead only once the bookings they affect have
 *   been acknowledged (those bookings stay as they are);
 * - every change to a doctor's availability holds the doctor's lock (lockDoctor), so a booking can't
 *   slip in between the check and the change.
 * Call these inside db.transaction(). Expected refusals are thrown as HttpError.
 */
import { limits, WEEKDAY_NAMES } from '../../shared/domain.ts';
import { recordAudit } from '../audit.ts';
import { isPgError, maybeOne, one, pgErrorCodes, type Queryable } from '../db/client.ts';
import { HttpError } from '../http.ts';
import type { Scope } from '../scope.ts';
import {
  APPOINTMENT_COLUMNS,
  bookSlot,
  doctorSessions,
  getDoctor,
  listDoctors,
  lockDoctor,
  type AppointmentRow,
  type BookingBusiness,
  type ClosureRow,
  type Doctor,
} from './book.ts';
import { toAppointmentDto, type AppointmentDto } from './calendar.ts';
import { addDays, daySlots, localDate, minutesOf, zonedInstant, type SessionTimes } from './slots.ts';

const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found.`);
const alreadyCancelled = () => new HttpError(409, 'already_cancelled', 'This booking has already been cancelled.');

// ---------- Bookings ----------

/** Live bookings that haven't ended yet (pre-booked, booked or arrived). */
const UPCOMING = `status IN ('prebooked', 'booked', 'arrived')`;

/**
 * Books or pre-books a slot from a dashboard: same engine and rules as a phone booking, except that
 * staff may book without a phone number, aren't held to the per-number daily limit, and may book up to
 * limits.dashboardBookingDays ahead.
 */
export async function bookFromDashboard(
  tx: Queryable,
  scope: Scope,
  business: BookingBusiness,
  input: { doctorId: string; date: string; token: number; status: 'booked' | 'prebooked'; patientName: string | null; phone: string | null; notes: string | null },
  now: Date,
): Promise<AppointmentRow> {
  const doctor = await getDoctor(tx, scope.businessId, input.doctorId);
  if (!doctor) throw notFound('Doctor');
  const today = localDate(now, business.timezone);
  const unavailable = new HttpError(409, 'slot_unavailable', 'This slot can’t be booked: it has started, the doctor isn’t working then, or it is too far ahead.');
  if (input.date < today || input.date > addDays(today, limits.dashboardBookingDays - 1)) throw unavailable;
  const result = await bookSlot(tx, {
    business,
    doctor,
    date: input.date,
    token: input.token,
    phone: input.phone,
    channel: scope.actor === 'admin' ? 'admin' : 'dashboard',
    language: 'en',
    now,
    status: input.status,
    patientName: input.patientName,
    notes: input.notes,
    actor: { type: scope.actor, userId: scope.userId },
    checkPhoneLimit: false,
  });
  if (result.ok) return result.appointment;
  if (result.reason === 'taken') throw new HttpError(409, 'slot_taken', 'Someone has just booked this slot. Please choose another one.');
  throw unavailable;
}

async function lockedAppointment(tx: Queryable, businessId: string, appointmentId: string): Promise<AppointmentRow> {
  const row = maybeOne(await tx.query<AppointmentRow>(`SELECT ${APPOINTMENT_COLUMNS} FROM appointments WHERE business_id = $1 AND id = $2 FOR UPDATE`, [businessId, appointmentId]));
  if (!row) throw notFound('Booking');
  return row;
}

async function addHistory(tx: Queryable, scope: Scope, appointmentId: string, event: 'confirmed' | 'updated' | 'cancelled', now: Date, details: Record<string, unknown>) {
  await tx.query(
    `INSERT INTO appointment_events (business_id, appointment_id, event, actor, actor_user_id, details, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [scope.businessId, appointmentId, event, scope.actor, scope.userId, JSON.stringify(details), now],
  );
}

/** Turns a pre-booking into a confirmed booking. The row and its history stay. */
export async function confirmPrebooking(tx: Queryable, scope: Scope, appointmentId: string, now: Date): Promise<AppointmentRow> {
  const current = await lockedAppointment(tx, scope.businessId, appointmentId);
  if (current.status === 'cancelled') throw alreadyCancelled();
  if (current.status !== 'prebooked') throw new HttpError(409, 'already_confirmed', 'This booking is already confirmed.');
  const row = one(
    await tx.query<AppointmentRow>(`UPDATE appointments SET status = 'booked', updated_at = $3 WHERE business_id = $1 AND id = $2 RETURNING ${APPOINTMENT_COLUMNS}`, [
      scope.businessId,
      appointmentId,
      now,
    ]),
  );
  await addHistory(tx, scope, appointmentId, 'confirmed', now, { from: 'prebooked', to: 'booked' });
  return row;
}

/** Changes the patient's name, number or the notes of a booking that isn't cancelled. */
export async function updateBookingDetails(
  tx: Queryable,
  scope: Scope,
  appointmentId: string,
  changes: { patientName?: string | null; phone?: string | null; notes?: string | null },
  now: Date,
): Promise<AppointmentRow> {
  const current = await lockedAppointment(tx, scope.businessId, appointmentId);
  if (current.status === 'cancelled') throw new HttpError(409, 'already_cancelled', 'A cancelled booking can’t be changed.');
  if (changes.phone === null && (current.channel === 'phone' || current.channel === 'whatsapp')) {
    throw new HttpError(400, 'invalid_request', 'Please check the highlighted fields.', { fields: { phone: 'A booking made by phone keeps a phone number.' } });
  }
  const next = {
    patientName: changes.patientName === undefined ? current.patient_name : changes.patientName,
    phone: changes.phone === undefined ? current.phone : changes.phone,
    notes: changes.notes === undefined ? current.notes : changes.notes,
  };
  const changed = [next.patientName !== current.patient_name && 'patientName', next.phone !== current.phone && 'phone', next.notes !== current.notes && 'notes'].filter(Boolean);
  if (!changed.length) return current;
  const row = one(
    await tx.query<AppointmentRow>(
      `UPDATE appointments SET patient_name = $3, phone = $4, notes = $5, updated_at = $6 WHERE business_id = $1 AND id = $2 RETURNING ${APPOINTMENT_COLUMNS}`,
      [scope.businessId, appointmentId, next.patientName, next.phone, next.notes, now],
    ),
  );
  await addHistory(tx, scope, appointmentId, 'updated', now, { fields: changed });
  return row;
}

/**
 * Cancels a booking or pre-booking: its status becomes cancelled, with when, by whom and why. The row
 * is kept for its history, and the token is free again at once (the unique index ignores cancelled
 * rows), for both dashboards and the phone menu.
 */
export async function cancelBooking(tx: Queryable, scope: Scope, appointmentId: string, reason: string | null, now: Date): Promise<AppointmentRow> {
  const current = await lockedAppointment(tx, scope.businessId, appointmentId);
  if (current.status === 'cancelled') throw alreadyCancelled();
  const row = one(
    await tx.query<AppointmentRow>(
      `UPDATE appointments SET status = 'cancelled', cancelled_at = $3, cancelled_by = $4, cancel_reason = $5, updated_at = $3
        WHERE business_id = $1 AND id = $2 RETURNING ${APPOINTMENT_COLUMNS}`,
      [scope.businessId, appointmentId, now, scope.userId, reason],
    ),
  );
  await addHistory(tx, scope, appointmentId, 'cancelled', now, { from: current.status });
  return row;
}

async function upcomingBookings(q: Queryable, businessId: string, doctorIds: string[], now: Date, period?: { from: Date; to: Date }): Promise<AppointmentRow[]> {
  const result = await q.query<AppointmentRow>(
    `SELECT ${APPOINTMENT_COLUMNS} FROM appointments
      WHERE business_id = $1 AND doctor_id = ANY($2::uuid[]) AND ${UPCOMING} AND ends_at > $3
        AND ($4::timestamptz IS NULL OR (starts_at < $5 AND ends_at > $4))
      ORDER BY starts_at`,
    [businessId, doctorIds, now, period?.from ?? null, period?.to ?? null],
  );
  return result.rows;
}

/** Refuses a change that would leave upcoming bookings in a time the clinic is closing, unless acknowledged. */
function requireAcknowledgement(bookings: AppointmentRow[], acknowledged: boolean, code: string, message: string) {
  if (bookings.length && !acknowledged) throw new HttpError(409, code, message, { details: { bookings: bookings.map(toAppointmentDto) } });
}

// ---------- Doctors ----------

async function nameTaken(q: Queryable, businessId: string, name: string, exceptId: string | null): Promise<boolean> {
  const row = maybeOne(
    await q.query(`SELECT 1 FROM doctors WHERE business_id = $1 AND lower(name) = lower($2) AND ($3::uuid IS NULL OR id <> $3)`, [businessId, name, exceptId]),
  );
  return Boolean(row);
}

const keyTaken = (key: number) => new HttpError(409, 'key_taken', `Another active doctor already uses key ${key}.`, { fields: { menuKey: `Key ${key} is taken.` } });
const nameExists = () => new HttpError(409, 'doctor_exists', 'This clinic already has a doctor with that name.', { fields: { name: 'This name is already used.' } });

/** Adds a doctor. Without a key, they get the lowest free one (callers press 1 to 8; 9 is reception). */
export async function addDoctor(
  tx: Queryable,
  scope: Scope,
  input: { name: string; specialty: string | null; menuKey: number | null; slotMinutes: number },
  now: Date,
): Promise<Doctor> {
  if (await nameTaken(tx, scope.businessId, input.name, null)) throw nameExists();
  const used = new Set((await listDoctors(tx, scope.businessId)).map((d) => d.menuKey));
  const key = input.menuKey ?? [1, 2, 3, 4, 5, 6, 7, 8].find((k) => !used.has(k));
  if (!key) throw new HttpError(409, 'no_free_key', 'A clinic can have at most 8 active doctors: callers choose them with keys 1 to 8.');
  if (used.has(key)) throw keyTaken(key);
  let id: string;
  try {
    id = one(
      await tx.query<{ id: string }>(
        `INSERT INTO doctors (business_id, name, specialty, menu_key, slot_minutes, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
        [scope.businessId, input.name, input.specialty, key, input.slotMinutes, now],
      ),
    ).id;
  } catch (error) {
    if (isPgError(error, pgErrorCodes.uniqueViolation)) throw keyTaken(key);
    throw error;
  }
  await recordAudit(tx, scope, 'doctor_added', now, { doctorId: id, name: input.name, menuKey: key });
  return (await getDoctor(tx, scope.businessId, id))!;
}

/**
 * Changes a doctor's details, key, slot length or whether they take bookings. A new slot length is
 * refused while it would move an upcoming booking; switching a doctor off with upcoming bookings needs
 * `acknowledgeBookings` (the bookings stay, and the phone menu stops offering the doctor).
 */
export async function updateDoctor(
  tx: Queryable,
  scope: Scope,
  business: BookingBusiness,
  doctorId: string,
  changes: { name?: string; specialty?: string | null; menuKey?: number; slotMinutes?: number; active?: boolean },
  options: { acknowledgeBookings: boolean },
  now: Date,
): Promise<Doctor> {
  await lockDoctor(tx, doctorId, 'exclusive');
  const current = await getDoctor(tx, scope.businessId, doctorId);
  if (!current) throw notFound('Doctor');
  if (changes.name !== undefined && changes.name.toLowerCase() !== current.name.toLowerCase() && (await nameTaken(tx, scope.businessId, changes.name, doctorId))) throw nameExists();
  if (changes.active === false && current.active) {
    const bookings = await upcomingBookings(tx, scope.businessId, [doctorId], now);
    requireAcknowledgement(
      bookings,
      options.acknowledgeBookings,
      'doctor_has_bookings',
      `${current.name} has ${bookings.length} upcoming booking${bookings.length === 1 ? '' : 's'}. They will stay booked; switch the doctor off only once those patients have been told.`,
    );
  }
  if (changes.slotMinutes !== undefined && changes.slotMinutes !== current.slotMinutes) {
    const sessions = await doctorSessions(tx, scope.businessId, doctorId);
    const impact = await scheduleImpact(tx, business, current, { sessions, slotMinutes: changes.slotMinutes }, now);
    if (impact.conflicts.length) throw scheduleConflict(impact.conflicts);
  }
  const key = changes.menuKey ?? current.menuKey;
  try {
    await tx.query(
      `UPDATE doctors SET name = $3, specialty = $4, menu_key = $5, slot_minutes = $6, active = $7, updated_at = $8 WHERE business_id = $1 AND id = $2`,
      [
        scope.businessId,
        doctorId,
        changes.name ?? current.name,
        changes.specialty === undefined ? current.specialty : changes.specialty,
        key,
        changes.slotMinutes ?? current.slotMinutes,
        changes.active ?? current.active,
        now,
      ],
    );
  } catch (error) {
    if (isPgError(error, pgErrorCodes.uniqueViolation)) throw keyTaken(key);
    throw error;
  }
  const fields = Object.entries(changes)
    .filter(([field, value]) => value !== undefined && value !== (current as Record<string, unknown>)[field])
    .map(([field]) => field);
  if (fields.length) await recordAudit(tx, scope, 'doctor_updated', now, { doctorId, fields });
  return (await getDoctor(tx, scope.businessId, doctorId))!;
}

// ---------- Working hours ----------

export type WeeklyHours = { weekday: number; start: string; end: string }[];

/** What is wrong with a week of hours (a session ending before it starts, or two overlapping), if anything. */
export function hoursProblems(hours: WeeklyHours): string[] {
  const problems: string[] = [];
  const days = WEEKDAY_NAMES;
  for (let weekday = 0; weekday < 7; weekday++) {
    const sessions = hours
      .filter((h) => h.weekday === weekday)
      .map((h) => ({ ...h, from: minutesOf(h.start), to: minutesOf(h.end) }))
      .sort((a, b) => a.from - b.from);
    for (const s of sessions) if (s.to <= s.from) problems.push(`${days[weekday]}: ${s.start}-${s.end} ends before it starts.`);
    for (let i = 1; i < sessions.length; i++) {
      if (sessions[i].from < sessions[i - 1].to) problems.push(`${days[weekday]}: ${sessions[i - 1].start}-${sessions[i - 1].end} and ${sessions[i].start}-${sessions[i].end} overlap.`);
    }
  }
  return problems;
}

export type ScheduleConflict = { appointment: AppointmentDto; newTime: { startsAt: Date; endsAt: Date } | null };

function scheduleConflict(conflicts: ScheduleConflict[]) {
  return new HttpError(
    409,
    'schedule_conflict',
    `This change would move or remove ${conflicts.length} upcoming booking${conflicts.length === 1 ? '' : 's'}. Cancel or rebook ${conflicts.length === 1 ? 'it' : 'them'} first, or keep the times they are booked for.`,
    { details: { conflicts } },
  );
}

/** Tokens a day of these sessions gives, for each weekday (counted on a week starting Sunday 11 October 2026). */
function tokensPerWeekday(sessions: SessionTimes[], slotMinutes: number): number[] {
  return [0, 1, 2, 3, 4, 5, 6].map((weekday) => daySlots(sessions, `2026-10-${String(11 + weekday).padStart(2, '0')}`, slotMinutes, 'UTC').length);
}

/**
 * What new hours (or a new slot length) would do: how many tokens each weekday would have, and which
 * live bookings from today on would no longer keep their token's time. Tokens are numbered through the
 * day, so changing a session's start or the slot length moves every later token.
 */
export async function scheduleImpact(
  q: Queryable,
  business: BookingBusiness,
  doctor: Doctor,
  proposed: { sessions: SessionTimes[]; slotMinutes: number },
  now: Date,
) {
  const live = await q.query<AppointmentRow>(
    `SELECT ${APPOINTMENT_COLUMNS} FROM appointments
      WHERE business_id = $1 AND doctor_id = $2 AND appt_date >= $3 AND status <> 'cancelled'
      ORDER BY starts_at`,
    [business.id, doctor.id, localDate(now, business.timezone)],
  );
  const conflicts: ScheduleConflict[] = [];
  const slotsByDate = new Map<string, ReturnType<typeof daySlots>>();
  for (const appointment of live.rows) {
    let slots = slotsByDate.get(appointment.appt_date);
    if (!slots) slotsByDate.set(appointment.appt_date, (slots = daySlots(proposed.sessions, appointment.appt_date, proposed.slotMinutes, business.timezone)));
    const slot = slots.find((s) => s.token === appointment.token);
    if (!slot || slot.startsAt.getTime() !== appointment.starts_at.getTime() || slot.endsAt.getTime() !== appointment.ends_at.getTime()) {
      conflicts.push({ appointment: toAppointmentDto(appointment), newTime: slot ? { startsAt: slot.startsAt, endsAt: slot.endsAt } : null });
    }
  }
  const before = tokensPerWeekday(await doctorSessions(q, business.id, doctor.id), doctor.slotMinutes);
  const after = tokensPerWeekday(proposed.sessions, proposed.slotMinutes);
  return { conflicts, days: before.map((tokens, weekday) => ({ weekday, tokensBefore: tokens, tokensAfter: after[weekday] })) };
}

/**
 * Replaces a doctor's weekly hours and slot length, unless that would move or remove an upcoming
 * booking (409 schedule_conflict, listing them). With `preview`, only reports what would happen.
 */
export async function replaceSchedule(
  tx: Queryable,
  scope: Scope,
  business: BookingBusiness,
  doctorId: string,
  input: { hours: WeeklyHours; slotMinutes: number },
  options: { preview: boolean },
  now: Date,
) {
  if (!options.preview) await lockDoctor(tx, doctorId, 'exclusive');
  const doctor = await getDoctor(tx, scope.businessId, doctorId);
  if (!doctor) throw notFound('Doctor');
  const sessions = input.hours.map((h) => ({ weekday: h.weekday, startsAt: h.start, endsAt: h.end }));
  const impact = await scheduleImpact(tx, business, doctor, { sessions, slotMinutes: input.slotMinutes }, now);
  if (options.preview) return impact;
  if (impact.conflicts.length) throw scheduleConflict(impact.conflicts);
  await tx.query(`DELETE FROM booking_sessions WHERE business_id = $1 AND doctor_id = $2`, [scope.businessId, doctorId]);
  for (const s of sessions) {
    await tx.query(`INSERT INTO booking_sessions (business_id, doctor_id, weekday, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5)`, [
      scope.businessId,
      doctorId,
      s.weekday,
      s.startsAt,
      s.endsAt,
    ]);
  }
  await tx.query(`UPDATE doctors SET slot_minutes = $3, updated_at = $4 WHERE business_id = $1 AND id = $2`, [scope.businessId, doctorId, input.slotMinutes, now]);
  await recordAudit(tx, scope, 'schedule_changed', now, { doctorId, slotMinutes: input.slotMinutes, sessions: sessions.length });
  return impact;
}

/** Each doctor's weekly hours, "HH:MM", in weekday and time order. */
export async function weeklyHours(q: Queryable, businessId: string): Promise<Map<string, WeeklyHours>> {
  const result = await q.query<{ doctor_id: string; weekday: number; starts_at: string; ends_at: string }>(
    `SELECT doctor_id, weekday, starts_at::text, ends_at::text FROM booking_sessions WHERE business_id = $1 ORDER BY weekday, starts_at`,
    [businessId],
  );
  const byDoctor = new Map<string, WeeklyHours>();
  for (const r of result.rows) byDoctor.set(r.doctor_id, [...(byDoctor.get(r.doctor_id) ?? []), { weekday: r.weekday, start: r.starts_at.slice(0, 5), end: r.ends_at.slice(0, 5) }]);
  return byDoctor;
}

// ---------- Closures and blocked times ----------

export function toClosureDto(c: ClosureRow & { doctor_name?: string | null }) {
  return {
    id: c.id,
    doctorId: c.doctor_id,
    doctorName: c.doctor_name ?? null,
    date: c.closed_on,
    start: c.starts_at?.slice(0, 5) ?? null,
    end: c.ends_at?.slice(0, 5) ?? null,
    reason: c.reason,
  };
}

/** The clinic's closures, leave and blocked times from `from` on. */
export async function listClosures(q: Queryable, businessId: string, from: string) {
  const result = await q.query<ClosureRow & { doctor_name: string | null }>(
    `SELECT c.id, c.doctor_id, c.closed_on::text AS closed_on, c.starts_at::text AS starts_at, c.ends_at::text AS ends_at, c.reason, d.name AS doctor_name
       FROM booking_closures c LEFT JOIN doctors d ON d.business_id = c.business_id AND d.id = c.doctor_id
      WHERE c.business_id = $1 AND c.closed_on >= $2
      ORDER BY c.closed_on, c.starts_at NULLS FIRST
      LIMIT 500`,
    [businessId, from],
  );
  return result.rows.map(toClosureDto);
}

/**
 * Closes a day (for the whole clinic, or one doctor's leave) or blocks a period of it. Bookings already
 * in that time are kept, so the change needs `acknowledgeBookings` when there are any (409
 * closure_has_bookings lists them): the clinic should tell those patients.
 */
export async function addClosure(
  tx: Queryable,
  scope: Scope,
  business: BookingBusiness,
  input: { doctorId: string | null; date: string; start: string | null; end: string | null; reason: string | null; acknowledgeBookings: boolean },
  now: Date,
) {
  if (input.date < localDate(now, business.timezone)) {
    throw new HttpError(400, 'invalid_request', 'Please check the highlighted fields.', { fields: { date: 'Choose today or a later date.' } });
  }
  const doctorIds = input.doctorId ? [input.doctorId] : (await listDoctors(tx, scope.businessId, { includeInactive: true })).map((d) => d.id).sort();
  if (input.doctorId && !(await getDoctor(tx, scope.businessId, input.doctorId))) throw notFound('Doctor');
  for (const id of doctorIds) await lockDoctor(tx, id, 'exclusive');
  const period =
    input.start && input.end
      ? { from: zonedInstant(input.date, minutesOf(input.start), business.timezone), to: zonedInstant(input.date, minutesOf(input.end), business.timezone) }
      : { from: zonedInstant(input.date, 0, business.timezone), to: zonedInstant(addDays(input.date, 1), 0, business.timezone) };
  const affected = doctorIds.length ? await upcomingBookings(tx, scope.businessId, doctorIds, now, period) : [];
  requireAcknowledgement(
    affected,
    input.acknowledgeBookings,
    'closure_has_bookings',
    `${affected.length} booking${affected.length === 1 ? ' is' : 's are'} already in this time. They will stay booked: tell ${affected.length === 1 ? 'that patient' : 'those patients'}, or cancel ${affected.length === 1 ? 'it' : 'them'} first.`,
  );
  let row: ClosureRow;
  try {
    row = one(
      await tx.query<ClosureRow>(
        `INSERT INTO booking_closures (business_id, doctor_id, closed_on, starts_at, ends_at, reason, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, doctor_id, closed_on::text AS closed_on, starts_at::text AS starts_at, ends_at::text AS ends_at, reason`,
        [scope.businessId, input.doctorId, input.date, input.start, input.end, input.reason, scope.userId, now],
      ),
    );
  } catch (error) {
    if (isPgError(error, pgErrorCodes.uniqueViolation)) throw new HttpError(409, 'already_closed', input.doctorId ? 'The doctor is already on leave that day.' : 'The clinic is already closed that day.');
    throw error;
  }
  await recordAudit(tx, scope, 'closure_added', now, { closureId: row.id, doctorId: input.doctorId, date: input.date, start: input.start, end: input.end, bookingsKept: affected.length });
  return { closure: toClosureDto(row), bookingsKept: affected.length };
}

/** Reopens a closed day or blocked time. Past ones are kept as a record. */
export async function removeClosure(tx: Queryable, scope: Scope, business: BookingBusiness, closureId: string, now: Date): Promise<void> {
  const row = maybeOne(
    await tx.query<ClosureRow>(
      `SELECT id, doctor_id, closed_on::text AS closed_on, starts_at::text AS starts_at, ends_at::text AS ends_at, reason FROM booking_closures WHERE business_id = $1 AND id = $2`,
      [scope.businessId, closureId],
    ),
  );
  if (!row) throw notFound('Closure');
  if (row.closed_on < localDate(now, business.timezone)) throw new HttpError(409, 'closure_in_past', 'Past closures are kept as a record.');
  await tx.query(`DELETE FROM booking_closures WHERE business_id = $1 AND id = $2`, [scope.businessId, closureId]);
  await recordAudit(tx, scope, 'closure_removed', now, { closureId, doctorId: row.doctor_id, date: row.closed_on, start: row.starts_at?.slice(0, 5) ?? null, end: row.ends_at?.slice(0, 5) ?? null });
}

/** A clinic's time zone can't change while it has upcoming bookings: their tokens would move to other times. */
export async function assertNoUpcomingBookings(q: Queryable, businessId: string, now: Date): Promise<void> {
  const row = one(await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM appointments WHERE business_id = $1 AND ${UPCOMING} AND ends_at > $2`, [businessId, now]));
  if (row.n) throw new HttpError(409, 'timezone_in_use', 'The time zone can’t change while the clinic has upcoming bookings: their times would move.', { fields: { timezone: 'Not while there are upcoming bookings.' } });
}
