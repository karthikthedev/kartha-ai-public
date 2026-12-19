/**
 * The booking engine. Every way in (the phone keypad menu, and the clinic's and Kartha's dashboards)
 * offers tokens with findNextOffer() and books them with bookSlot(). Tokens and times come only from the
 * database, and the unique index on appointments is the final guard against double booking.
 */
import type { AppointmentActor, AppointmentStatus, BookingChannel, BookingLanguage, ConfirmationStatus } from '../../shared/domain.ts';
import { maybeOne, type Queryable } from '../db/client.ts';
import { addDays, daySlots, isBlocked, localDate, minutesOf, nextFreeSlot, type Period, type SessionTimes, type Slot } from './slots.ts';

/** The booking settings of a clinic (columns of businesses). */
export type BookingBusiness = {
  id: string;
  name: string;
  timezone: string;
  public_key: string;
  booking_enabled: boolean;
  booking_days: number;
  min_notice_minutes: number;
  max_bookings_per_phone_per_day: number;
  exophone: string | null;
  reception_phone: string | null;
  /** Set while a Kartha admin has paused the clinic: no calls are served. */
  deactivated_at: Date | null;
};

export const BOOKING_BUSINESS_COLUMNS =
  'id, name, timezone, public_key, booking_enabled, booking_days, min_notice_minutes, max_bookings_per_phone_per_day, exophone, reception_phone, deactivated_at';

export type Doctor = {
  id: string;
  name: string;
  specialty: string | null;
  menuKey: number;
  slotMinutes: number;
  active: boolean;
};

type DoctorRow = { id: string; name: string; specialty: string | null; menu_key: number; slot_minutes: number; active: boolean };
const toDoctor = (r: DoctorRow): Doctor => ({ id: r.id, name: r.name, specialty: r.specialty, menuKey: r.menu_key, slotMinutes: r.slot_minutes, active: r.active });

export type AppointmentRow = {
  id: string;
  business_id: string;
  doctor_id: string;
  /** "YYYY-MM-DD" (selected as text: node-postgres would turn a date into a Date at server midnight). */
  appt_date: string;
  token: number;
  starts_at: Date;
  ends_at: Date;
  /** The patient's number. Only a booking made from a dashboard can be without one. */
  phone: string | null;
  patient_name: string | null;
  channel: BookingChannel;
  language: BookingLanguage;
  status: AppointmentStatus;
  notes: string | null;
  call_sid: string | null;
  confirmation_started_at: Date | null;
  sms_status: ConfirmationStatus | null;
  created_by: string | null;
  cancelled_at: Date | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  created_at: Date;
  updated_at: Date;
};

export const APPOINTMENT_COLUMNS =
  'id, business_id, doctor_id, appt_date::text AS appt_date, token, starts_at, ends_at, phone, patient_name, channel, language, status, notes, call_sid, ' +
  'confirmation_started_at, sms_status, created_by, cancelled_at, cancelled_by, cancel_reason, created_at, updated_at';

export async function getBookingBusiness(q: Queryable, businessId: string): Promise<BookingBusiness | undefined> {
  return maybeOne(await q.query<BookingBusiness>(`SELECT ${BOOKING_BUSINESS_COLUMNS} FROM businesses WHERE id = $1`, [businessId]));
}

/** A clinic's doctors in keypad order (active ones only unless asked). */
export async function listDoctors(q: Queryable, businessId: string, options: { includeInactive?: boolean } = {}): Promise<Doctor[]> {
  const result = await q.query<DoctorRow>(
    `SELECT id, name, specialty, menu_key, slot_minutes, active FROM doctors
      WHERE business_id = $1 AND ($2 OR active)
      ORDER BY active DESC, menu_key, name`,
    [businessId, options.includeInactive ?? false],
  );
  return result.rows.map(toDoctor);
}

export async function getDoctor(q: Queryable, businessId: string, doctorId: string): Promise<Doctor | undefined> {
  const row = maybeOne(
    await q.query<DoctorRow>(`SELECT id, name, specialty, menu_key, slot_minutes, active FROM doctors WHERE business_id = $1 AND id = $2`, [businessId, doctorId]),
  );
  return row && toDoctor(row);
}

/** A number naming one doctor for Postgres advisory locks: the first 60 bits of their id. */
export function doctorLockKey(doctorId: string): string {
  return BigInt(`0x${doctorId.replace(/-/g, '').slice(0, 15)}`).toString();
}

/**
 * Keeps bookings and changes to a doctor's availability (hours, slot length, closures, switching them
 * off) from overlapping, so a change can't slip past a booking it would invalidate. Bookings take the
 * lock shared, so they never wait for each other; changes take it exclusively. It is held until the
 * transaction ends, so callers that book or change availability do it inside db.transaction().
 */
export async function lockDoctor(q: Queryable, doctorId: string, mode: 'shared' | 'exclusive'): Promise<void> {
  await q.query(mode === 'shared' ? 'SELECT pg_advisory_xact_lock_shared($1::bigint)' : 'SELECT pg_advisory_xact_lock($1::bigint)', [doctorLockKey(doctorId)]);
}

export type Offer = { doctorId: string; date: string; token: number; startsAt: Date; endsAt: Date };

export async function doctorSessions(q: Queryable, businessId: string, doctorId: string): Promise<SessionTimes[]> {
  const result = await q.query<{ weekday: number; starts_at: string; ends_at: string }>(
    `SELECT weekday, starts_at::text, ends_at::text FROM booking_sessions WHERE business_id = $1 AND doctor_id = $2`,
    [businessId, doctorId],
  );
  return result.rows.map((r) => ({ weekday: r.weekday, startsAt: r.starts_at, endsAt: r.ends_at }));
}

/** A closure: the whole day (no times), or a blocked period. doctor_id NULL means the whole clinic. */
export type ClosureRow = {
  id: string;
  doctor_id: string | null;
  closed_on: string;
  /** "HH:MM:SS", or null for the whole day. */
  starts_at: string | null;
  ends_at: string | null;
  reason: string | null;
};

/** The clinic's closures and the doctor's leave and blocked periods in [from, to], by date and time. */
export async function closuresBetween(q: Queryable, businessId: string, doctorId: string, from: string, to: string): Promise<ClosureRow[]> {
  const result = await q.query<ClosureRow>(
    `SELECT id, doctor_id, closed_on::text AS closed_on, starts_at::text AS starts_at, ends_at::text AS ends_at, reason FROM booking_closures
      WHERE business_id = $1 AND closed_on BETWEEN $2 AND $3 AND (doctor_id IS NULL OR doctor_id = $4)
      ORDER BY closed_on, starts_at NULLS FIRST`,
    [businessId, from, to, doctorId],
  );
  return result.rows;
}

/** A blocked period's minutes after midnight. */
export const periodOf = (c: ClosureRow): Period => ({ start: minutesOf(c.starts_at!), end: minutesOf(c.ends_at!) });

async function closuresFor(q: Queryable, businessId: string, doctorId: string, from: string, to: string): Promise<{ closedDays: Set<string>; periods: Map<string, Period[]> }> {
  const closedDays = new Set<string>();
  const periods = new Map<string, Period[]>();
  for (const row of await closuresBetween(q, businessId, doctorId, from, to)) {
    if (row.starts_at === null) closedDays.add(row.closed_on);
    else periods.set(row.closed_on, [...(periods.get(row.closed_on) ?? []), periodOf(row)]);
  }
  return { closedDays, periods };
}

/**
 * The next token a caller can book with this doctor: the first free slot after `after` (or from now
 * when there is no current offer), walking today, then the following days up to the clinic's
 * booking window. Skips closures, days without sessions, blocked periods, booked or pre-booked tokens
 * and slots starting within the clinic's minimum notice. Null when nothing is free in the window.
 * Four queries, whatever the window.
 */
export async function findNextOffer(
  q: Queryable,
  options: { business: BookingBusiness; doctor: Doctor; now: Date; after?: { date: string; token: number } | null },
): Promise<Offer | null> {
  const { business, doctor, now, after } = options;
  const today = localDate(now, business.timezone);
  const lastDay = addDays(today, business.booking_days - 1);
  const firstDay = after && after.date > today ? after.date : today;
  if (firstDay > lastDay) return null;

  const sessions = await doctorSessions(q, business.id, doctor.id);
  if (!sessions.length) return null;
  const closures = await closuresFor(q, business.id, doctor.id, firstDay, lastDay);
  const taken = await q.query<{ appt_date: string; token: number }>(
    `SELECT appt_date::text AS appt_date, token FROM appointments
      WHERE business_id = $1 AND doctor_id = $2 AND appt_date BETWEEN $3 AND $4 AND status <> 'cancelled'`,
    [business.id, doctor.id, firstDay, lastDay],
  );
  const takenByDay = new Map<string, number[]>();
  for (const row of taken.rows) takenByDay.set(row.appt_date, [...(takenByDay.get(row.appt_date) ?? []), row.token]);

  for (let date = firstDay; date <= lastDay; date = addDays(date, 1)) {
    if (closures.closedDays.has(date)) continue;
    const slots = daySlots(sessions, date, doctor.slotMinutes, business.timezone);
    const periods = closures.periods.get(date) ?? [];
    const blocked = periods.length ? slots.filter((s) => isBlocked(s, date, periods, business.timezone)).map((s) => s.token) : [];
    const slot = nextFreeSlot({
      slots,
      takenTokens: [...(takenByDay.get(date) ?? []), ...blocked],
      afterToken: after && date === after.date ? after.token : 0,
      now,
      minNoticeMinutes: business.min_notice_minutes,
    });
    if (slot) return { doctorId: doctor.id, date, token: slot.token, startsAt: slot.startsAt, endsAt: slot.endsAt };
  }
  return null;
}

/** The slot a token stands for on a date, if that date is open for the doctor and the slot isn't blocked. */
export async function slotFor(q: Queryable, business: BookingBusiness, doctor: Doctor, date: string, token: number): Promise<Slot | null> {
  const closures = await closuresFor(q, business.id, doctor.id, date, date);
  if (closures.closedDays.has(date)) return null;
  const slot = daySlots(await doctorSessions(q, business.id, doctor.id), date, doctor.slotMinutes, business.timezone).find((s) => s.token === token);
  if (!slot || isBlocked(slot, date, closures.periods.get(date) ?? [], business.timezone)) return null;
  return slot;
}

export type BookResult =
  | { ok: true; appointment: AppointmentRow; repeated: boolean }
  | {
      ok: false;
      /**
       * taken: someone else booked or pre-booked the token a moment earlier; phone_limit: this number
       * already has the clinic's maximum bookings for that day; unavailable: the slot no longer exists,
       * has started, is blocked, the day is closed or the doctor is switched off.
       */
      reason: 'taken' | 'phone_limit' | 'unavailable';
    };

/** The first key of the per-number advisory lock that makes the daily-limit count and the booking one step. */
export const PHONE_LIMIT_LOCK = 4_820_918;

/** Who is booking: a phone caller, or a signed-in user of a dashboard. */
export type BookingActor = { type: AppointmentActor; userId: string | null };
const CALLER: BookingActor = { type: 'caller', userId: null };

async function appointmentForCall(q: Queryable, businessId: string, callSid: string): Promise<AppointmentRow | undefined> {
  return maybeOne(await q.query<AppointmentRow>(`SELECT ${APPOINTMENT_COLUMNS} FROM appointments WHERE business_id = $1 AND call_sid = $2`, [businessId, callSid]));
}

/**
 * Books (or pre-books) a token. Every channel books through here. Safe to repeat for a phone call: a
 * second request for the same call returns the booking the first one made. When two people take the
 * same token at once, the database's unique index lets exactly one of them have it; the other gets
 * `taken` and should be offered another. The booking and the first entry of its history are written
 * in one statement. Call it inside a transaction, so the doctor's lock holds off a change to their
 * hours or closures until the booking is saved (lockDoctor).
 */
export async function bookSlot(
  q: Queryable,
  input: {
    business: BookingBusiness;
    doctor: Doctor;
    date: string;
    token: number;
    /** The patient's number in E.164 form. Only staff booking from a dashboard may leave it out. */
    phone: string | null;
    channel: BookingChannel;
    language: BookingLanguage;
    callSid?: string | null;
    now: Date;
    /** `booked` (the default), or `prebooked`: the clinic holds the token until it confirms or cancels it. */
    status?: 'booked' | 'prebooked';
    patientName?: string | null;
    notes?: string | null;
    /** A phone caller unless said otherwise. */
    actor?: BookingActor;
    /** Callers are held to the clinic's daily limit per number (the default); staff on a dashboard aren't. */
    checkPhoneLimit?: boolean;
  },
): Promise<BookResult> {
  const { business, date, token, phone, now } = input;
  const callSid = input.callSid ?? null;
  const actor = input.actor ?? CALLER;
  if (callSid) {
    const existing = await appointmentForCall(q, business.id, callSid);
    if (existing) return { ok: true, appointment: existing, repeated: true };
  }
  await lockDoctor(q, input.doctor.id, 'shared');
  // Read again under the lock: the doctor may have been switched off, or their slot length changed.
  const doctor = await getDoctor(q, business.id, input.doctor.id);
  if (!doctor?.active) return { ok: false, reason: 'unavailable' };
  const slot = await slotFor(q, business, doctor, date, token);
  if (!slot || slot.startsAt.getTime() <= now.getTime()) return { ok: false, reason: 'unavailable' };

  if (phone && (input.checkPhoneLimit ?? true)) {
    // Two calls from one number at once would otherwise both count below the limit and both book (P2-3).
    // The two-key form can't collide with the doctor locks' single keys; it is held until the transaction ends.
    await q.query(`SELECT pg_advisory_xact_lock(${PHONE_LIMIT_LOCK}, hashtext($1 || ':' || $2))`, [business.id, phone]);
    const count = await q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM appointments WHERE business_id = $1 AND phone = $2 AND appt_date = $3 AND status <> 'cancelled'`,
      [business.id, phone, date],
    );
    if (count.rows[0].n >= business.max_bookings_per_phone_per_day) return { ok: false, reason: 'phone_limit' };
  }

  // Stamped with `now`, the clock its history and its SMS times use: a phone booking's confirmation SMS may
  // go only within 25 minutes of created_at (booking/confirm.ts).
  const inserted = maybeOne(
    await q.query<AppointmentRow>(
      `WITH booked AS (
         INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel, language, call_sid, status, patient_name, notes, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $16, $16)
         ON CONFLICT DO NOTHING
         RETURNING *
       ), history AS (
         INSERT INTO appointment_events (business_id, appointment_id, event, actor, actor_user_id, details, created_at)
         SELECT business_id, id, 'created', $15, $14, jsonb_build_object('status', status, 'channel', channel), $16 FROM booked
       )
       SELECT ${APPOINTMENT_COLUMNS} FROM booked`,
      [
        business.id,
        doctor.id,
        date,
        token,
        slot.startsAt,
        slot.endsAt,
        phone,
        input.channel,
        input.language,
        callSid,
        input.status ?? 'booked',
        input.patientName ?? null,
        input.notes ?? null,
        actor.userId,
        actor.type,
        now,
      ],
    ),
  );
  if (inserted) return { ok: true, appointment: inserted, repeated: false };
  // Nothing inserted: either the token was taken, or a retry of this same call won the race.
  if (callSid) {
    const existing = await appointmentForCall(q, business.id, callSid);
    if (existing) return { ok: true, appointment: existing, repeated: true };
  }
  return { ok: false, reason: 'taken' };
}
