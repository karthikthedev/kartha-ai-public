/**
 * What the dashboards show: each doctor's days with every token slot and its status, today's summary,
 * and bookings with their history. Everything is worked out here, on the server, from the database
 * (sessions, closures, blocked periods and appointments) with the same slot maths the phone menu uses,
 * so a refreshed page, another browser tab and the phone menu all see the same thing.
 *
 * A slot's status:
 * - booked or prebooked: a live (not cancelled) appointment holds its token;
 * - cancelled: its only bookings were cancelled (`bookable` says whether it can be booked again);
 * - unavailable: not bookable (`reason`: the day is off, closed or on leave, the time is blocked,
 *   the doctor is switched off, the slot has started, or it is beyond the dashboards' window);
 * - available: anything else.
 */
import {
  limits,
  type AppointmentActor,
  type DayStatus,
  type SlotStatus,
  type SmsFailure,
  type SmsStatus,
  type SmsStuckState,
  type UnavailableReason,
} from '../../shared/domain.ts';
import type { Queryable } from '../db/client.ts';
import { pastSendBy, SMS_SENDING_STALE_MS } from './sms-log.ts';
import {
  APPOINTMENT_COLUMNS,
  closuresBetween,
  doctorSessions,
  periodOf,
  type AppointmentRow,
  type BookingBusiness,
  type ClosureRow,
  type Doctor,
} from './book.ts';
import { addDays, daySlots, isBlocked, localDate, weekdayOf } from './slots.ts';

export function toAppointmentDto(a: AppointmentRow) {
  return {
    id: a.id,
    doctorId: a.doctor_id,
    date: a.appt_date,
    token: a.token,
    startsAt: a.starts_at,
    endsAt: a.ends_at,
    status: a.status,
    patientName: a.patient_name,
    phone: a.phone,
    notes: a.notes,
    channel: a.channel,
    language: a.language,
    smsStatus: a.sms_status,
    createdAt: a.created_at,
    updatedAt: a.updated_at,
    cancelledAt: a.cancelled_at,
    cancelReason: a.cancel_reason,
  };
}
export type AppointmentDto = ReturnType<typeof toAppointmentDto>;

export function toDoctorDto(d: Doctor) {
  return { id: d.id, name: d.name, specialty: d.specialty, menuKey: d.menuKey, slotMinutes: d.slotMinutes, active: d.active };
}

const hhmm = (time: string) => time.slice(0, 5);

export type CalendarSlot = {
  token: number;
  startsAt: Date;
  endsAt: Date;
  status: SlotStatus;
  /** Why the slot can't be booked now; null when it can, or when a live booking holds it. */
  reason: UnavailableReason | null;
  /** Whether a dashboard may book or pre-book it right now. */
  bookable: boolean;
  /** The live booking holding the token. */
  appointment: AppointmentDto | null;
  /** Earlier bookings of this token that were cancelled, newest first. */
  cancelled: AppointmentDto[];
};

export type CalendarDay = {
  date: string;
  weekday: number;
  status: DayStatus;
  /** The whole-day closure (the clinic's, or this doctor's leave), when there is one. */
  closure: { id: string; reason: string | null; scope: 'clinic' | 'doctor' } | null;
  /** The doctor's sessions that weekday, "HH:MM". */
  hours: { start: string; end: string }[];
  blocks: { id: string; start: string; end: string; reason: string | null; scope: 'clinic' | 'doctor' }[];
  slots: CalendarSlot[];
  /** Bookings whose token the day's slots no longer have (the hours were shortened after they were made). */
  unmatched: AppointmentDto[];
  counts: Record<SlotStatus, number>;
};

/** A day without its slots, for the month and week overviews. */
export type CalendarDaySummary = Omit<CalendarDay, 'slots'> & { slots: number };

/**
 * The doctor's days from `from` to `to` (both "YYYY-MM-DD", in the clinic's time zone), each with every
 * token slot and its status. Three queries, whatever the range.
 */
export async function calendarDays(q: Queryable, options: { business: BookingBusiness; doctor: Doctor; from: string; to: string; now: Date }): Promise<CalendarDay[]> {
  const { business, doctor, from, to, now } = options;
  const timeZone = business.timezone;
  const lastBookable = addDays(localDate(now, timeZone), limits.dashboardBookingDays - 1);
  const sessions = await doctorSessions(q, business.id, doctor.id);
  const closures = await closuresBetween(q, business.id, doctor.id, from, to);
  const appointments = await q.query<AppointmentRow>(
    `SELECT ${APPOINTMENT_COLUMNS} FROM appointments
      WHERE business_id = $1 AND doctor_id = $2 AND appt_date BETWEEN $3 AND $4
      ORDER BY appt_date, token, created_at DESC`,
    [business.id, doctor.id, from, to],
  );

  const days: CalendarDay[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const dayClosures = closures.filter((c) => c.closed_on === date);
    const clinicClosed = dayClosures.find((c) => c.starts_at === null && c.doctor_id === null);
    const leave = dayClosures.find((c) => c.starts_at === null && c.doctor_id !== null);
    const blocks = dayClosures.filter((c) => c.starts_at !== null);
    const weekday = weekdayOf(date);
    const hours = sessions
      .filter((s) => s.weekday === weekday)
      .map((s) => ({ start: hhmm(s.startsAt), end: hhmm(s.endsAt) }))
      .sort((a, b) => a.start.localeCompare(b.start));
    const status: DayStatus = clinicClosed ? 'closed' : leave ? 'leave' : !doctor.active ? 'doctor_inactive' : hours.length ? 'open' : 'day_off';
    const periods = blocks.map(periodOf);

    const ofDay = appointments.rows.filter((a) => a.appt_date === date);
    const live = new Map(ofDay.filter((a) => a.status !== 'cancelled').map((a) => [a.token, a]));
    const slots = daySlots(sessions, date, doctor.slotMinutes, timeZone).map((slot): CalendarSlot => {
      const appointment = live.get(slot.token) ?? null;
      const cancelled = ofDay.filter((a) => a.status === 'cancelled' && a.token === slot.token).map(toAppointmentDto);
      const reason: UnavailableReason | null =
        status !== 'open'
          ? status
          : isBlocked(slot, date, periods, timeZone)
            ? 'blocked'
            : slot.startsAt.getTime() <= now.getTime()
              ? 'past'
              : date > lastBookable
                ? 'too_far'
                : null;
      const slotStatus: SlotStatus = appointment
        ? appointment.status === 'prebooked'
          ? 'prebooked'
          : 'booked'
        : cancelled.length
          ? 'cancelled'
          : reason
            ? 'unavailable'
            : 'available';
      return {
        ...slot,
        status: slotStatus,
        reason: appointment ? null : reason,
        bookable: !appointment && reason === null,
        appointment: appointment && toAppointmentDto(appointment),
        cancelled,
      };
    });
    const tokens = new Set(slots.map((s) => s.token));
    const counts = { available: 0, prebooked: 0, booked: 0, cancelled: 0, unavailable: 0 };
    for (const slot of slots) counts[slot.status]++;
    const scope = (c: ClosureRow) => (c.doctor_id === null ? ('clinic' as const) : ('doctor' as const));
    const closure = clinicClosed ?? leave;
    days.push({
      date,
      weekday,
      status,
      closure: closure ? { id: closure.id, reason: closure.reason, scope: scope(closure) } : null,
      hours,
      blocks: blocks.map((b) => ({ id: b.id, start: hhmm(b.starts_at!), end: hhmm(b.ends_at!), reason: b.reason, scope: scope(b) })),
      slots,
      unmatched: ofDay.filter((a) => !tokens.has(a.token)).map(toAppointmentDto),
      counts,
    });
  }
  return days;
}

export function summarise(day: CalendarDay): CalendarDaySummary {
  return { ...day, slots: day.slots.length };
}

type AppointmentWithDoctor = AppointmentRow & { doctor_name: string };
const withDoctor = (a: AppointmentWithDoctor) => ({ ...toAppointmentDto(a), doctorName: a.doctor_name });
const PREFIXED_COLUMNS = APPOINTMENT_COLUMNS.split(', ')
  .map((c) => `a.${c}`)
  .join(', ');

/** Bookings across the clinic's doctors in [from, to]: live ones, cancelled ones, or both. */
export async function listAppointments(
  q: Queryable,
  businessId: string,
  options: { from: string; to: string; doctorId?: string | null; show: 'live' | 'cancelled' | 'all'; limit?: number },
) {
  const result = await q.query<AppointmentWithDoctor>(
    `SELECT ${PREFIXED_COLUMNS}, d.name AS doctor_name
       FROM appointments a JOIN doctors d ON d.business_id = a.business_id AND d.id = a.doctor_id
      WHERE a.business_id = $1 AND a.appt_date BETWEEN $2 AND $3 AND ($4::uuid IS NULL OR a.doctor_id = $4)
        AND ($5 = 'all' OR ($5 = 'cancelled') = (a.status = 'cancelled'))
      ORDER BY a.starts_at, d.name
      LIMIT $6`,
    [businessId, options.from, options.to, options.doctorId ?? null, options.show, options.limit ?? 500],
  );
  return result.rows.map(withDoctor);
}

/**
 * The dashboard's first screen: today's slots for each active doctor, the next bookings, and the
 * pre-bookings still waiting to be confirmed or cancelled.
 */
export async function clinicOverview(q: Queryable, options: { business: BookingBusiness; doctors: Doctor[]; now: Date }) {
  const { business, now } = options;
  const today = localDate(now, business.timezone);
  const doctors = [];
  for (const doctor of options.doctors.filter((d) => d.active)) {
    const [day] = await calendarDays(q, { business, doctor, from: today, to: today, now });
    doctors.push({ doctor: toDoctorDto(doctor), today: summarise(day) });
  }
  const upcoming = await q.query<AppointmentWithDoctor>(
    `SELECT ${PREFIXED_COLUMNS}, d.name AS doctor_name
       FROM appointments a JOIN doctors d ON d.business_id = a.business_id AND d.id = a.doctor_id
      WHERE a.business_id = $1 AND a.status IN ('prebooked', 'booked', 'arrived') AND a.ends_at > $2
      ORDER BY a.starts_at
      LIMIT 20`,
    [business.id, now],
  );
  const prebooked = await q.query<AppointmentWithDoctor>(
    `SELECT ${PREFIXED_COLUMNS}, d.name AS doctor_name
       FROM appointments a JOIN doctors d ON d.business_id = a.business_id AND d.id = a.doctor_id
      WHERE a.business_id = $1 AND a.status = 'prebooked' AND a.appt_date >= $2
      ORDER BY a.starts_at
      LIMIT 50`,
    [business.id, today],
  );
  return { today, doctors, upcoming: upcoming.rows.map(withDoctor), prebooked: prebooked.rows.map(withDoctor) };
}

/**
 * One booking with its doctor, its history and its confirmation SMS. Who acted is shown by name; to a
 * clinic, a Kartha admin is just "Kartha", while an admin sees each person's email. `now` is the app's
 * clock, which says whether the SMS is stuck (confirmationSms).
 */
export async function appointmentDetail(q: Queryable, businessId: string, appointmentId: string, viewer: 'clinic' | 'admin', now: Date) {
  const appointment = (
    await q.query<AppointmentWithDoctor>(
      `SELECT ${PREFIXED_COLUMNS}, d.name AS doctor_name
         FROM appointments a JOIN doctors d ON d.business_id = a.business_id AND d.id = a.doctor_id
        WHERE a.business_id = $1 AND a.id = $2`,
      [businessId, appointmentId],
    )
  ).rows[0];
  if (!appointment) return null;
  const events = await q.query<{ event: string; actor: AppointmentActor; created_at: Date; details: Record<string, unknown> | null; name: string | null; email: string | null }>(
    `SELECT e.event, e.actor, e.created_at, e.details, u.name, u.email
       FROM appointment_events e LEFT JOIN users u ON u.id = e.actor_user_id
      WHERE e.business_id = $1 AND e.appointment_id = $2
      ORDER BY e.id`,
    [businessId, appointmentId],
  );
  const who = (e: (typeof events.rows)[number]) => {
    if (e.actor === 'caller') return 'The caller, on the phone menu';
    if (e.actor === 'admin') return viewer === 'admin' ? `Kartha (${e.email ?? 'a former admin'})` : 'Kartha';
    return viewer === 'admin' ? `${e.name ?? 'A former user'}${e.email ? ` (${e.email})` : ''}` : (e.name ?? 'A former user');
  };
  return {
    appointment: withDoctor(appointment),
    history: events.rows.map((e) => ({ event: e.event, actor: e.actor, by: who(e), at: e.created_at, details: e.details })),
    sms: await confirmationSms(q, businessId, appointmentId, viewer, now),
  };
}

/** One sms_messages row as to_jsonb gives it: only the columns the database's migrations have added. */
type SmsJson = Partial<Record<string, string | number | null>>;

const timeOf = (value: unknown) => (typeof value === 'string' ? new Date(value) : null);
const textOf = (value: unknown) => (typeof value === 'string' ? value : null);
const countOf = (value: unknown) => (typeof value === 'number' ? value : null);

/** Exotel's answer said the SMS failed (src/server/notify/sms.ts): a refusal, like a 4xx. */
const REFUSED_IN_ANSWER = new Set(['failed', 'failed_dnd']);
/**
 * Reasons a `failed` SMS certainly never reached Exotel: no connection could be made, the send stopped
 * before Exotel was asked (an error, or too little of the function call's time), the 25 minutes ran out
 * before a retry, or booking SMS was switched off when it was due, for every clinic or for this one
 * (sms-log.ts, confirm.ts). `send_error` on an `unconfirmed` SMS means something else (an error after
 * Exotel was asked), but that SMS has no failure.
 */
const NEVER_SENT = new Set(['no_connection', 'send_error', 'out_of_time', 'retry_window_passed', 'sms_switched_off', 'clinic_sms_off']);

/**
 * Why a `failed` SMS failed (SMS_FAILURES in src/shared/domain.ts), from its SmsSid and its reason code
 * (sms_messages.error). Exotel refusing it (a 4xx other than 429, or `failed` or `failed_dnd` in its
 * answer) is never confused with an SMS that never reached Exotel. A reason this version doesn't name
 * gives `other`. Only a `failed` SMS has a failure: one that Exotel may have taken is `unconfirmed`.
 */
export function smsFailure(error: string | null, smsSid: string | null): SmsFailure {
  if (smsSid) return 'not_delivered';
  if (error === 'call_end_unverified' || error === 'booking_changed') return error;
  if (error !== null && (REFUSED_IN_ANSWER.has(error) || (/^http_4\d\d$/.test(error) && error !== 'http_429'))) return 'refused';
  if (error !== null && NEVER_SENT.has(error)) return 'not_sent';
  return 'other';
}

/**
 * A booking's confirmation SMS as the dashboards show it, or null when it has none: where it is, when it
 * was recorded, found after its call, sent, delivered or failed, and why it failed. Once Exotel has taken
 * a message (it has an SmsSid) it is never called unsent, and one Exotel may have taken (`unconfirmed`, or
 * `sending` past the upkeep's 3 minutes) is never called failed or unsent. `stuck` names a message that
 * Kartha's next check will end but hasn't yet, measured with the app's clock as those checks measure it
 * (SMS_STUCK_STATES in src/shared/domain.ts). A Kartha admin also sees the SmsSid, the reason code, Exotel's last delivery
 * status, the attempts, the next attempt, the send_by deadline and the call-end checks. A clinic never
 * sees a code or anything else of Exotel's. The row is read as JSON, so this works with any of the SMS
 * migrations (0006 to 0009), and a database without the table (before 0006) gives null.
 */
export async function confirmationSms(q: Queryable, businessId: string, appointmentId: string, viewer: 'clinic' | 'admin', now: Date) {
  const table = await q.query<{ found: boolean }>(`SELECT to_regclass('sms_messages') IS NOT NULL AS found`);
  if (table.rows[0]?.found !== true) return null;
  const m = (
    await q.query<{ m: SmsJson }>(
      `SELECT to_jsonb(m) AS m FROM sms_messages m WHERE m.business_id = $1 AND m.appointment_id = $2 AND m.kind = 'booking_confirmation'`,
      [businessId, appointmentId],
    )
  ).rows[0]?.m;
  if (!m) return null;
  const status = m.status as SmsStatus;
  const smsSid = textOf(m.provider_ref);
  const error = textOf(m.error);
  const sendBy = timeOf(m.send_by);
  const changedAt = timeOf(m.updated_at);
  const failure: SmsFailure | null = status === 'failed' ? smsFailure(error, smsSid) : null;
  // The checks' own conditions (sms-log.ts): past send_by, strictly (pastSendBy), or `sending` for more
  // than SMS_SENDING_STALE_MS since its claim (updated_at, smsUpkeep), so it is never called ended sooner.
  let stuck: SmsStuckState | null = null;
  if ((status === 'waiting' || status === 'retry') && sendBy && pastSendBy({ send_by: sendBy }, now)) stuck = 'past_send_by';
  else if (status === 'sending' && changedAt && now.getTime() - changedAt.getTime() > SMS_SENDING_STALE_MS) stuck = 'send_cut_off';
  const admin = {
    smsSid,
    error,
    providerStatus: textOf(m.provider_status),
    providerCode: countOf(m.provider_code),
    attempts: countOf(m.attempts),
    nextAttemptAt: timeOf(m.next_attempt_at),
    sendBy,
    callChecks: countOf(m.call_checks),
    callStatus: textOf(m.call_status),
    callEndVia: textOf(m.call_end_via),
    callCheckError: textOf(m.call_check_error),
  };
  return {
    status,
    /** `mock`: the offline stand-in for local development, which sends nothing. */
    provider: textOf(m.provider) ?? 'exotel',
    recordedAt: timeOf(m.created_at),
    callEndedAt: timeOf(m.call_ended_at),
    sentAt: timeOf(m.sent_at),
    deliveredAt: timeOf(m.delivered_at),
    failedAt: timeOf(m.failed_at),
    failure,
    stuck,
    ...(viewer === 'admin' ? { admin } : {}),
  };
}
