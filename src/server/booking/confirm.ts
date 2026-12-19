/**
 * Booking confirmations by SMS (Exotel, DLT template), one per booking made on a call, sent only after
 * that call has ended, and only while booking SMS is switched on twice over: by Kartha's own switch
 * (BOOKING_SMS_ENABLED, off by default; the emergency switch for every clinic at once) and by the clinic's
 * own (businesses.booking_sms_enabled, off by default, switched by a Kartha admin: clinicSendsBookingSms).
 * A clinic whose switch is off gets no confirmation recorded, promised or sent; one switched off while a
 * confirmation waits never has it sent: it ends `failed` (clinic_sms_off) at the moment it would have gone,
 * or, if that moment never comes inside its send window, with the usual reason (call_end_unverified, or
 * retry_window_passed for one waiting for another attempt), as for any clinic.
 *
 * The owner's rule (2 Dec 2026): the caller hears the read-back, the call disconnects, and only then does
 * Kartha send the SMS. Exotel has no end-of-call callback for incoming calls that run a call flow, so:
 *
 * 1. At booking (the `choice` step) the confirmation is recorded as `waiting` (queueBookingConfirmation),
 *    in the database, before Exotel gets its answer. Nothing is sent.
 * 2. Kartha asks Exotel's Call Details whether that call has ended (notify/calls.ts) and sends only when it
 *    has: a final status and an EndTime (sendIfCallEnded). Three checks ask, whichever comes first:
 *    - the read-back step's watch, for about 45 seconds after the read-back starts (watchCallEnd);
 *    - the call-end step's watch: the call flow requests that step (an async Passthru) just before it
 *      hangs up, a sign the call is ending, never proof;
 *    - the scheduled check, every minute (netlify/functions/sms-reconcile.mts, scheduledSmsCheck): it
 *      doesn't depend on any request staying alive or any other call coming in.
 * 3. A message is claimed before it is sent, so however many checks find the call over, it goes once. It
 *    is never sent later than SMS_RETRY_WINDOW_MS after the booking (its send_by, counted from the
 *    booking's created_at however late the confirmation was recorded; the database refuses the claim
 *    after it): past that it ends `failed` (call_end_unverified), and a booking already past it gets no SMS
 *    at all (its sms_status is `failed`). Either way the booking keeps its token. No timer ever stands in
 *    for Exotel's word, and ending such a message needs the database only (smsUpkeep), never Exotel.
 * 4. A send whose answer from Exotel never came, couldn't be read or doesn't prove it wasn't taken (a
 *    timeout, a 429, 503 or other server error, a redirect, a function call stopped mid-send) is
 *    `unconfirmed`: it may have gone, so it is never sent again and never shown as not sent; a later
 *    delivery report still settles it. Only a request that certainly never reached Exotel (no address, or
 *    the connection refused) is tried again, by a later sweep.
 * 5. Every run counts its time from its start and starts no Exotel question or send that couldn't end
 *    inside Netlify's limit (RunBudget), checked again immediately before Exotel is asked to send; what it
 *    can't reach is left for the next check. A scheduled run's database queries stop before Netlify stops
 *    the run (withQueryDeadline).
 *
 * Each SMS is recorded in sms_messages (sms-log.ts), with its delivery report when Exotel sends one. SMS is
 * the only automated message to patients: Kartha sends no WhatsApp messages (discontinued on 31 Oct 2026).
 */
import type { CallEndCheck, ConfirmationStatus, SmsStatus } from '../../shared/domain.ts';
import { alignBookingSms, type BookingSmsConfig, type BookingSmsField } from '../config.ts';
import type { AppDeps } from '../context.ts';
import { maybeOne, withQueryDeadline, type Queryable } from '../db/client.ts';
import { EXOTEL_CALL_DETAILS_TIMEOUT_MS, type CallStatusChecker } from '../notify/calls.ts';
import { isPlainSms, toPlainSms, type DltTag } from '../notify/dlt.ts';
import { EXOTEL_SMS_TIMEOUT_MS } from '../notify/sms.ts';
import { INDIAN_MOBILE } from '../phone.ts';
import { clip, shortDateLabel, slotLabel } from './format.ts';
import {
  abandonSms,
  attemptSms,
  claimAfterCall,
  claimDueCallChecks,
  claimRetry,
  createWaitingSmsRecord,
  dueRetries,
  expireWaitingSms,
  markUnconfirmed,
  pastSendBy,
  recordCallCheck,
  releaseUnsent,
  SMS_RETRY_WINDOW_MS,
  smsUpkeep,
  stillWaiting,
  type AttemptOutcome,
  type SmsRecord,
  type SmsUpkeep,
  type WaitingSms,
} from './sms-log.ts';
import { loggableError } from '../log.ts';

/** What a confirmation SMS says about a booking. */
export type ConfirmedBooking = {
  token: number;
  appt_date: string;
  starts_at: Date;
  ends_at: Date;
  clinic: string;
  timezone: string;
  doctor: string;
};

type Claimed = ConfirmedBooking & { phone: string };

/**
 * Whether a caller will be sent a confirmation SMS: only when booking SMS is switched on and set up
 * (BOOKING_SMS_ENABLED), and only to an Indian mobile.
 */
export function sendsConfirmationSms(deps: Pick<AppDeps, 'notify'>, phone: string): boolean {
  return Boolean(deps.notify.bookingSms) && INDIAN_MOBILE.test(phone);
}

/** Booking SMS really reaches patients: switched on and set up with Exotel (the local mock sends nothing). */
export const bookingSmsReachesPatients = (deps: Pick<AppDeps, 'notify'>) => deps.notify.bookingSms?.provider === 'exotel';

/**
 * Whether a caller may be told a confirmation SMS is coming: only when one really goes. With the local
 * mock nothing is sent, so nothing is promised (a test call through a tunnel reaches a real phone).
 */
export function promisesConfirmationSms(deps: Pick<AppDeps, 'notify'>, phone: string): boolean {
  return bookingSmsReachesPatients(deps) && sendsConfirmationSms(deps, phone);
}

/**
 * Whether a Kartha admin has switched booking SMS on for this clinic (businesses.booking_sms_enabled,
 * db/migrations/0010_booking_sms_per_clinic.sql; off for every clinic until then). Read only once booking
 * SMS itself is on, so a database without 0010 keeps working while it is off; with it on and 0010
 * missing, this fails, nothing is sent, and /api/health names the migration (missingSmsMigration).
 */
export async function clinicSendsBookingSms(q: Queryable, businessId: string): Promise<boolean> {
  const row = maybeOne(await q.query<{ enabled: boolean }>(`SELECT booking_sms_enabled AS enabled FROM businesses WHERE id = $1`, [businessId]));
  return row?.enabled === true;
}

/**
 * Whether the read-back may tell the caller a confirmation SMS will follow this booking: only when this
 * booking's own confirmation is recorded and still waiting for the end of the call, and its clinic's
 * switch is still on. Everything else that decides it (Kartha's switch, the clinic's switch, a mobile
 * number, a text that fits the approved template) was decided once, when the token was booked
 * (queueBookingConfirmation), and is never decided again here: a booking marked `skipped` gets no promise
 * even if its clinic has been switched on since. A clinic switched off since gets none either, because its
 * confirmation would end unsent (clinic_sms_off). Nothing recorded means nothing is promised.
 */
export async function confirmationWillFollow(q: Queryable, businessId: string, appointmentId: string): Promise<boolean> {
  const row = maybeOne(
    await q.query<{ waits: boolean }>(
      `SELECT true AS waits
         FROM sms_messages m JOIN businesses b ON b.id = m.business_id
        WHERE m.business_id = $1 AND m.appointment_id = $2 AND m.kind = 'booking_confirmation' AND m.status = 'waiting'
          AND b.booking_sms_enabled`,
      [businessId, appointmentId],
    ),
  );
  return row?.waits === true;
}

/**
 * Whether this clinic's phone bookings get a confirmation SMS, as its dashboard says: booking SMS really
 * reaches patients (Kartha's own switch, never the local mock) and is switched on for the clinic. The
 * clinic's switch is read only when the first holds.
 */
export async function clinicGetsConfirmationSms(deps: Pick<AppDeps, 'db' | 'notify'>, businessId: string): Promise<boolean> {
  return bookingSmsReachesPatients(deps) && (await clinicSendsBookingSms(deps.db, businessId));
}

/**
 * Kartha's own booking SMS switch, as the admin dashboard shows it: `off` (BOOKING_SMS_ENABLED off, or a
 * booking SMS setting missing or invalid), `mock` (local development: nothing is sent) or `exotel` (real
 * SMS, to the clinics switched on).
 */
export const bookingSmsService = (deps: Pick<AppDeps, 'notify'>): 'off' | 'mock' | 'exotel' => deps.notify.bookingSms?.provider ?? 'off';

/** What a booking SMS can say; doctor_clinic and date_time are made from these. */
export type BookingSmsValues = { token: string; doctor: string; clinic: string; date: string; time: string };

/**
 * "<first><joiner><second>" in at most `max` characters. A name that fits in half the room is kept whole
 * and the other is cut to the rest; otherwise both are cut to half, each ending in a plain "...".
 */
export function joinWithin(first: string, joiner: string, second: string, max: number): string {
  if (first.length + joiner.length + second.length <= max) return first + joiner + second;
  const room = max - joiner.length;
  const half = Math.floor(room / 2);
  if (first.length <= half) return first + joiner + clip(second, room - first.length);
  if (second.length <= room - half) return clip(first, room - second.length) + joiner + second;
  return clip(first, half) + joiner + clip(second, room - half);
}

/** One field's text, within `max` characters: names are cut, and "<doctor> at <clinic>" shares the room between them. */
function fieldText(field: BookingSmsField, values: BookingSmsValues, max: number, plain: boolean): string {
  const text = (value: string) => (plain ? toPlainSms(value) : value);
  if (field === 'doctor_clinic') return joinWithin(text(values.doctor), ' at ', text(values.clinic), max);
  if (field === 'date_time') return `${values.date}, ${values.time}`;
  return clip(text(values[field]), max);
}

/**
 * The booking SMS in parts: the approved template's fixed text, and each variable's tag and value, filled
 * from the booking and cut to the variable's limit (30 characters for every tag), ending in a plain "..."
 * when cut. When the text is plain, every value is made plain first (accents, typographic quotes
 * and dashes), so the SMS stays plain like its template. Null when the text doesn't follow the template
 * (the settings refuse that first).
 */
export function bookingSmsParts(sms: Pick<BookingSmsConfig, 'message' | 'template'>, values: BookingSmsValues): { fixed: string[]; variables: { tag: DltTag; value: string }[] } | null {
  const aligned = alignBookingSms(sms.message, sms.template);
  if (!aligned.ok) return null;
  const plain = isPlainSms(sms.message);
  return {
    fixed: aligned.fixed,
    variables: aligned.variables.map((variable) => {
      const filled = variable.around.map((text, j) => text + (j < variable.fields.length ? fieldText(variable.fields[j], values, variable.maxChars, plain) : '')).join('');
      return { tag: variable.tag, value: clip(filled, variable.maxChars) };
    }),
  };
}

/** The booking SMS as one text (bookingSmsParts), or null when the text doesn't follow the template. */
export function bookingSmsText(sms: Pick<BookingSmsConfig, 'message' | 'template'>, values: BookingSmsValues): string | null {
  const parts = bookingSmsParts(sms, values);
  return parts && parts.fixed.map((fixed, i) => fixed + (parts.variables[i]?.value ?? '')).join('');
}

/**
 * The confirmation SMS for one booking, or null when it can't go as the approved template: a clinic or
 * doctor name in another script would make the SMS Unicode, which doesn't match a plain-text template
 * (Exotel would accept it and the operator would drop it). The phone menu promises the SMS only when
 * this gives a text.
 */
export function confirmationSmsText(sms: Pick<BookingSmsConfig, 'message' | 'template'>, booking: ConfirmedBooking): string | null {
  const text = bookingSmsText(sms, {
    token: String(booking.token),
    doctor: booking.doctor,
    clinic: booking.clinic,
    date: shortDateLabel(booking.appt_date),
    time: slotLabel(booking.starts_at, booking.ends_at, booking.timezone, '-'),
  });
  return text === null || (isPlainSms(sms.message) && !isPlainSms(text)) ? null : text;
}

/** The booking's details for its confirmation SMS. */
const BOOKED_DETAILS = `a.phone, a.token, a.appt_date::text AS appt_date, a.starts_at, a.ends_at, b.name AS clinic, b.timezone, d.name AS doctor`;

/**
 * What became of a booking's confirmation when it was queued: `waiting` for its call to end, `skipped`
 * (booking SMS off, for every clinic or for this one; not an Indian mobile; or a name the approved
 * template can't carry), or `expired`: the
 * booking is already more than SMS_RETRY_WINDOW_MS old, so no SMS is recorded or sent (sms_status
 * `failed`; the booking keeps its token).
 */
export type QueueOutcome = 'waiting' | 'skipped' | 'expired';

/**
 * Records the confirmation SMS for a booking just made on a call, to be sent once that call has ended.
 * In one transaction it claims the booking (confirmation_started_at), so a repeated request or a second
 * trigger never messages the patient twice, and records the message as `waiting` (or the booking as
 * `skipped`). Nothing is sent here. Returns null when the booking was already claimed, isn't a booked
 * phone booking of this clinic made on a call, or already has a confirmation (the unique index).
 * Dashboard bookings never get one. If it fails, the booking itself is untouched, and the read-back step
 * (which records it again before reading the booking back) or the scheduled check records it later.
 */
export async function queueBookingConfirmation(
  deps: Pick<AppDeps, 'db' | 'notify' | 'config' | 'now'>,
  businessId: string,
  appointmentId: string,
): Promise<QueueOutcome | null> {
  return deps.db.transaction(async (tx) => {
    const now = deps.now();
    const store = { db: tx, now: () => now };
    const booking = maybeOne(
      await tx.query<Claimed & { call_sid: string; booked_at: Date }>(
        `UPDATE appointments a SET confirmation_started_at = $3
           FROM businesses b, doctors d
          WHERE a.business_id = $1 AND a.id = $2 AND a.confirmation_started_at IS NULL AND a.status = 'booked' AND a.phone IS NOT NULL
            AND a.channel = 'phone' AND a.call_sid IS NOT NULL
            AND b.id = a.business_id AND d.business_id = a.business_id AND d.id = a.doctor_id
          RETURNING ${BOOKED_DETAILS}, a.call_sid, a.created_at AS booked_at`,
        [businessId, appointmentId, now],
      ),
    );
    if (!booking) return null;
    const sender = deps.notify.bookingSms;
    const config = deps.config.notify.bookingSms;
    if (!sender || !config || !deps.notify.callStatus || !sendsConfirmationSms(deps, booking.phone)) {
      await recordOnBooking(store, businessId, appointmentId, 'skipped', null);
      return 'skipped';
    }
    // The clinic's own switch, read only now that booking SMS itself is on: off (the default), no
    // confirmation is recorded for this booking, and none can be sent later.
    if (!(await clinicSendsBookingSms(tx, businessId))) {
      console.info(`[booking] SMS confirmation not recorded (clinic_sms_off: booking SMS isn't switched on for this clinic) for appointment ${appointmentId}`);
      await recordOnBooking(store, businessId, appointmentId, 'skipped', null);
      return 'skipped';
    }
    if (!confirmationSmsText(config, booking)) {
      console.warn(`[booking] SMS confirmation not sent (not_plain_text: a clinic or doctor name in another script) for appointment ${appointmentId}`);
      await recordOnBooking(store, businessId, appointmentId, 'skipped', null);
      return 'skipped';
    }
    // The send window counts from the booking, however late this runs (the scheduled check records the
    // confirmations the call's own requests couldn't): a recorded confirmation never gets fresh minutes.
    const sendBy = new Date(new Date(booking.booked_at).getTime() + SMS_RETRY_WINDOW_MS);
    if (pastSendBy({ send_by: sendBy }, now)) {
      await recordOnBooking(store, businessId, appointmentId, 'failed', null);
      console.warn(`[booking] SMS confirmation for appointment ${appointmentId} not recorded: the booking is more than ${SMS_RETRY_WINDOW_MS / 60_000} minutes old (send_window_passed)`);
      return 'expired';
    }
    const record = await createWaitingSmsRecord(store, { businessId, appointmentId, kind: 'booking_confirmation', to: booking.phone, provider: sender.provider, callSid: booking.call_sid, sendBy });
    if (!record) return null; // the unique index: this booking already has one
    console.info(`[booking] SMS confirmation for appointment ${appointmentId} waits for the call to end (message ${record.id})`);
    return 'waiting';
  });
}

/**
 * A confirmation's outcome on the booking itself (what the clinic dashboard shows). `accepted` never
 * replaces `failed`: a booking has one confirmation SMS, and once it failed (refused, or reported failed
 * by a delivery report that got in while this task was still finishing) it stays failed.
 */
export async function recordOnBooking(deps: { db: Queryable; now: () => Date }, businessId: string, appointmentId: string, status: ConfirmationStatus, ref: string | null) {
  await deps.db.query(
    `UPDATE appointments SET sms_status = $3, sms_ref = coalesce($4, sms_ref), updated_at = $5
      WHERE business_id = $1 AND id = $2 AND NOT ($3 = 'accepted' AND sms_status IS NOT DISTINCT FROM 'failed')`,
    [businessId, appointmentId, status, ref?.slice(0, 100) ?? null, deps.now()],
  );
}

/**
 * A delivery report's news for the booking: a confirmation reported failed (dropped at DLT scrubbing or
 * by the operator) is `failed` on the booking too. Accepted or delivered fills in `accepted` only where
 * the booking has no outcome yet (the send was cut off before it was recorded); it never undoes `failed`.
 */
export async function confirmationReported(
  deps: Pick<AppDeps, 'db' | 'now'>,
  sms: { business_id: string; appointment_id: string | null; kind: string; provider_ref: string | null },
  report: { outcome: string; sid: string },
) {
  if (sms.kind !== 'booking_confirmation' || !sms.appointment_id) return;
  if (report.outcome === 'failed') return recordOnBooking(deps, sms.business_id, sms.appointment_id, 'failed', null);
  await deps.db.query(
    `UPDATE appointments SET sms_status = 'accepted', sms_ref = coalesce(sms_ref, $3), updated_at = $4
      WHERE business_id = $1 AND id = $2 AND sms_status IS NULL`,
    [sms.business_id, sms.appointment_id, (sms.provider_ref ?? report.sid).slice(0, 100), deps.now()],
  );
}

/**
 * The confirmation text for a message about to be sent, built from the booking and its clinic as they are
 * now, or why it mustn't go: `booking_changed` when the booking is no longer booked, its number changed or
 * the provider changed since it was recorded; `clinic_sms_off` when booking SMS has been switched off for
 * the clinic since (checked immediately before every attempt, so a clinic switched off gets nothing more).
 */
async function currentConfirmation(
  deps: Pick<AppDeps, 'db' | 'notify' | 'config'>,
  record: SmsRecord,
): Promise<{ text: string } | { reason: 'booking_changed' | 'clinic_sms_off' }> {
  const changed = { reason: 'booking_changed' } as const;
  const config = deps.config.notify.bookingSms;
  if (!config || record.kind !== 'booking_confirmation' || !record.appointment_id || record.provider !== deps.notify.bookingSms?.provider) return changed;
  const booking = maybeOne(
    await deps.db.query<Claimed & { clinic_sms: boolean }>(
      `SELECT ${BOOKED_DETAILS}, b.booking_sms_enabled AS clinic_sms
         FROM appointments a JOIN businesses b ON b.id = a.business_id JOIN doctors d ON d.business_id = a.business_id AND d.id = a.doctor_id
        WHERE a.business_id = $1 AND a.id = $2 AND a.status = 'booked'`,
      [record.business_id, record.appointment_id],
    ),
  );
  if (!booking || booking.phone !== record.to_phone) return changed;
  if (booking.clinic_sms !== true) return { reason: 'clinic_sms_off' };
  const text = confirmationSmsText(config, booking);
  return text ? { text } : changed;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * How an SMS the provider took is logged: accepted is not delivered (unless a delivery report already got
 * in), and the local mock sends nothing.
 */
function acceptedBy(provider: SmsRecord['provider'], status: SmsStatus): string {
  if (provider === 'mock') return 'recorded by the mock provider (nothing sent)';
  return status === 'delivered' ? 'accepted by Exotel and already reported delivered' : 'accepted by Exotel (not yet delivered)';
}

type SendDeps = Pick<AppDeps, 'db' | 'notify' | 'config' | 'now' | 'sleep'>;

// ---------- Time and errors ----------

/**
 * How long a run may still start work. A step starts only if its worst case, as STEP_MS counts it, ends by
 * `endsAt`: the function call's own deadline less a margin. No database query runs past `stopsAt`, just
 * before the platform stops the call (withQueryDeadline, in db/client.ts). `clock` is Date.now, or a test's.
 */
export type RunBudget = { endsAt: number; stopsAt: number; clock: () => number };

/** Whether a step that can take up to `ms` would still end inside the run's time. */
export const fitsIn = (budget: RunBudget, ms: number): boolean => budget.clock() + ms <= budget.endsAt;

/** Netlify stops a scheduled function 30 seconds after it starts, whatever it is doing. */
export const SCHEDULED_FUNCTION_LIMIT_MS = 30_000;
/**
 * Kept free at the end of every scheduled run, for anything slower than its worst case as counted here: a
 * database slower than DATABASE_STEP_MS, or the platform itself.
 */
export const SCHEDULED_FUNCTION_MARGIN_MS = 6_000;
/** No database query of a scheduled run may still be running this close to Netlify's limit. */
export const SCHEDULED_QUERY_STOP_MS = 1_000;
/**
 * The database work one step may take, as the budget counts it: a claim, reading the booking, recording
 * what happened. An estimate, not a limit. What a scheduled run enforces is SCHEDULED_DATABASE_LIMITS (the
 * client's connection and query timeouts) and no query past the run's `stopsAt`.
 */
export const DATABASE_STEP_MS = 2_000;
/**
 * The database limits of a scheduled run, tighter than the pool's 10-second connection and 20-second query
 * timeouts (db/client.ts): a run has 30 seconds in all. They come with the run's query deadline
 * (withQueryDeadline, in scheduledSmsCheck), which also stops every query by the run's `stopsAt`. They are
 * client-side: a query cut off is abandoned and its connection closed, while the database may still finish
 * it (a write may still take effect). A server-side statement_timeout is not used: it would have to be a
 * startup parameter, which transaction-mode poolers such as PgBouncer can reject; whether Neon's pooler
 * accepts it is UNVERIFIED.
 */
export const SCHEDULED_DATABASE_LIMITS = { connectTimeoutMs: 5_000, queryTimeoutMs: 5_000 } as const;
/** Each step's worst case, as a run's budget counts it: Exotel's own timeouts, and the database work around them. */
export const STEP_MS = {
  /** One question to Exotel's call list (the scheduled check's gate). */
  callList: EXOTEL_CALL_DETAILS_TIMEOUT_MS,
  /** The database-only upkeep (smsUpkeep: three statements). */
  upkeep: 2 * DATABASE_STEP_MS,
  /** Listing the bookings that miss a confirmation, or recording one. */
  record: DATABASE_STEP_MS,
  /** One Call Details question about a waiting confirmation's call, and recording the answer. */
  callCheck: EXOTEL_CALL_DETAILS_TIMEOUT_MS + DATABASE_STEP_MS,
  /** One send: claiming it, reading its booking, Exotel's answer, and recording it and the booking's outcome. */
  send: EXOTEL_SMS_TIMEOUT_MS + DATABASE_STEP_MS,
} as const;

/**
 * A scheduled run's budget: from `startedAt`, taken on the first line of its handler
 * (netlify/functions/sms-reconcile.mts) before any Exotel or database work, to Netlify's limit less the
 * margin. A run whose steps are slow leaves the rest to the next minute rather than be cut off mid-send.
 */
export function scheduledRunBudget(startedAt: number, clock: () => number = Date.now): RunBudget {
  return {
    endsAt: startedAt + SCHEDULED_FUNCTION_LIMIT_MS - SCHEDULED_FUNCTION_MARGIN_MS,
    stopsAt: startedAt + SCHEDULED_FUNCTION_LIMIT_MS - SCHEDULED_QUERY_STOP_MS,
    clock,
  };
}

/** An error as a log line may show it: see src/server/log.ts. Exported here too for the SMS code's tests. */
export { loggableError };

/** The warning for a confirmation that ends unsent: Exotel never confirmed the end of its call in time. */
const notSentInTime = (id: string) =>
  `[booking] SMS ${id} not sent: Exotel never confirmed that the call had ended within ${SMS_RETRY_WINDOW_MS / 60_000} minutes of the booking (call_end_unverified)`;

/** The warning for an SMS whose outcome is unknown: it may have gone, so it is never sent again. */
const unconfirmedWarning = (record: SmsRecord, reason: string | null) =>
  `[booking] SMS ${record.id}${record.appointment_id ? ` for appointment ${record.appointment_id}` : ''}: Exotel's answer never came, couldn't be read or doesn't show whether it took the SMS (${reason}); it may have been sent, so it is not sent again`;

/** Logs what one upkeep ended or marked, by message id only (never a number or a name). */
function reportUpkeep(upkeep: SmsUpkeep): void {
  for (const id of upkeep.expired) console.warn(notSentInTime(id));
  for (const id of upkeep.abandoned) console.warn(`[booking] SMS ${id} not sent again (retry_window_passed)`);
  for (const id of upkeep.unconfirmed) {
    console.warn(`[booking] SMS ${id} was cut off while it was being sent (send_interrupted): Exotel may have taken it, so it is not sent again`);
  }
}

// ---------- Sending once the call has ended ----------

/** What became of a waiting confirmation after one check. */
export type CallEndOutcome =
  /** The call was over and the SMS was attempted (the message's status holds Exotel's answer). */
  | 'sent'
  /**
   * The call was over and the message was claimed, but too little time was left to wait for Exotel's
   * answer: nothing was sent, and it went back for a later attempt (`retry`, out_of_time).
   */
  | 'released'
  /** Exotel hasn't reported the call over yet, couldn't be asked, or there was no time left to send: the message keeps waiting. */
  | 'waiting'
  /** The send window passed without the end of the call confirmed: never sent. */
  | 'expired'
  /** Nothing to do here: another check took the message, or it no longer waits. */
  | 'done';

/**
 * How a check may send. `sendFits`: whether a send (STEP_MS.send) still fits in the function call's time.
 * It is asked twice: before the message is claimed (when it doesn't fit, nothing is claimed and a later
 * check sends it) and again immediately before Exotel is asked (when the claim and reading the booking
 * took too long, nothing is sent and the message is released for a later attempt: attemptSms).
 */
export type SendOptions = { sendFits?: () => boolean };

/**
 * Asks Exotel whether a waiting confirmation's call has ended and, only if it has (a final status and an
 * EndTime in Call Details), sends the SMS. Any check may run this, at the same time as another or not:
 * the message is claimed before it is sent, so it goes once. Past the send window it ends `failed`
 * (call_end_unverified) without asking Exotel, the booking keeps its token, and nothing is sent.
 */
export async function sendIfCallEnded(deps: SendDeps, record: WaitingSms, via: CallEndCheck, options: SendOptions): Promise<CallEndOutcome> {
  if (pastSendBy(record, deps.now())) {
    if (await expireWaitingSms(deps, record)) {
      if (record.appointment_id) await recordOnBooking(deps, record.business_id, record.appointment_id, 'failed', null);
      console.warn(notSentInTime(record.id));
    }
    return 'expired';
  }
  const checker = deps.notify.callStatus;
  // Booking SMS off: nothing asks Exotel or sends, and nothing ends the message while SMS stays off (no
  // check runs). Once it is back on, the scheduled check's upkeep ends it unsent if its send_by has passed;
  // it can never be sent after that (claimAfterCall refuses).
  if (!checker) return 'waiting';
  const check = await checker.check(record.call_sid, { endSignalAt: record.call_end_signal_at });
  if (check.state !== 'ended') {
    await recordCallCheck(deps, record, check);
    if (check.state === 'unknown') console.warn(`[booking] SMS ${record.id}: Exotel's Call Details gave no answer (${check.reason}); the message keeps waiting`);
    return 'waiting';
  }
  if (options.sendFits && !options.sendFits()) {
    console.warn(`[booking] the call for appointment ${record.appointment_id} has ended, but this run has too little time left to send its SMS confirmation; a later check sends it (message ${record.id})`);
    return 'waiting';
  }
  const claimed = await claimAfterCall(deps, record, { via, status: check.status, endTime: check.endTime });
  if (!claimed) return 'done';
  console.info(`[booking] the call for appointment ${record.appointment_id} has ended (Exotel: ${check.status}, found by the ${via.replace('_', '-')} check); sending its SMS confirmation, message ${record.id}`);
  const attempt = await deliver(deps, claimed, options);
  return attempt.reason === 'out_of_time' ? 'released' : 'sent';
}

/** One attempt's outcome, and whether Exotel was asked (the SMS may have gone). */
type Attempt = AttemptOutcome & { asked: boolean };

/**
 * One attempt of a claimed message (status `sending`): its text built from the booking as it is now, sent,
 * and Exotel's answer recorded. A booking that changed meanwhile gets nothing (`failed`, booking_changed),
 * and nor does one whose clinic has had booking SMS switched off since (`failed`, clinic_sms_off).
 * `sendFits` is asked again immediately before Exotel is: out of time, nothing is sent and the message is
 * released (`retry`, out_of_time), never marked unconfirmed. It never leaves the message `sending` on an
 * error it can record: before Exotel is asked, the attempt goes back for later or ends `failed`
 * (releaseUnsent: nothing was sent); once Exotel may have been asked, the message is `unconfirmed` and
 * never sent again (markUnconfirmed). If even that can't be recorded, it stays `sending` until the upkeep
 * marks it unconfirmed (send_interrupted).
 */
async function attemptClaimed(deps: SendDeps, record: SmsRecord, sendFits?: () => boolean): Promise<Attempt> {
  let asked = false;
  try {
    const current = await currentConfirmation(deps, record);
    if ('reason' in current) {
      await abandonSms(deps, record, current.reason);
      return { status: 'failed', ref: null, reason: current.reason, asked };
    }
    const outcome = await attemptSms(deps, record, current.text, {
      fits: sendFits,
      onAsk: () => {
        asked = true;
      },
    });
    return { ...outcome, asked };
  } catch (error) {
    console.error(
      `[booking] SMS ${record.id}: the send stopped with an error (${loggableError(error)}) ${asked ? 'after Exotel was asked: it may have gone, so it is not sent again' : 'before Exotel was asked: nothing was sent'}`,
    );
    try {
      if (asked) {
        await markUnconfirmed(deps, record, 'send_error');
        return { status: 'unconfirmed', ref: null, reason: 'send_error', asked };
      }
      return { status: (await releaseUnsent(deps, record)) ?? 'sending', ref: null, reason: 'send_error', asked };
    } catch (again) {
      console.error(`[booking] SMS ${record.id}: what became of it couldn't be recorded either (${loggableError(again)}); the scheduled check's upkeep marks it unconfirmed`);
      return { status: 'sending', ref: null, reason: 'send_error', asked };
    }
  }
}

/** Records a confirmation's outcome on its booking (what the clinic dashboard shows). */
async function settle(deps: SendDeps, record: SmsRecord, status: ConfirmationStatus, ref: string | null): Promise<void> {
  if (record.kind === 'booking_confirmation' && record.appointment_id) await recordOnBooking(deps, record.business_id, record.appointment_id, status, ref);
}

/**
 * Logs one attempt's outcome, by reason code only (never the number), and records it on the booking:
 * `accepted` or `failed`. Nothing is recorded while the SMS waits for another attempt or its outcome is
 * unknown (`unconfirmed`, or still `sending` when even that couldn't be recorded): the booking never says
 * "not sent" for an SMS that may have gone. `sweep`: a retry by retryDueSms rather than a first send.
 */
async function finishAttempt(deps: SendDeps, record: SmsRecord, outcome: AttemptOutcome, sweep: boolean): Promise<void> {
  const { status, reason } = outcome;
  if (status === 'accepted' || status === 'delivered') {
    console.info(
      sweep
        ? `[booking] SMS ${record.id} ${acceptedBy(record.provider, status)} on attempt ${record.attempts}`
        : `[booking] SMS confirmation ${acceptedBy(record.provider, status)} for appointment ${record.appointment_id}, message ${record.id}`,
    );
    await settle(deps, record, 'accepted', outcome.ref);
  } else if (status === 'failed') {
    if (reason === 'booking_changed' || reason === 'clinic_sms_off' || reason === 'out_of_time') console.warn(`[booking] SMS ${record.id} not ${sweep ? 'sent again' : 'sent'} (${reason})`);
    // Exotel's delivery report got in while the answer to the send was still out, and said it failed.
    else if (reason === 'delivery_report') console.warn(`[booking] SMS ${record.id}${record.appointment_id ? ` for appointment ${record.appointment_id}` : ''} failed: Exotel took it, and its delivery report says it wasn't delivered`);
    else console.warn(sweep ? `[booking] SMS ${record.id} not accepted on attempt ${record.attempts} (${reason})` : `[booking] SMS confirmation not accepted (${reason}) for appointment ${record.appointment_id}`);
    await settle(deps, record, 'failed', null);
  } else if (status === 'retry') {
    if (reason === 'out_of_time') {
      console.warn(`[booking] SMS ${record.id}: too little of this function call's time was left to wait for Exotel's answer, so it wasn't sent; a later check sends it (out_of_time)`);
    } else {
      console.warn(
        sweep
          ? `[booking] SMS ${record.id} not accepted on attempt ${record.attempts} (${reason}); it will be tried again`
          : `[booking] SMS confirmation not accepted yet (${reason}) for appointment ${record.appointment_id}; it will be tried again`,
      );
    }
  } else if (status === 'unconfirmed') {
    console.warn(unconfirmedWarning(record, reason));
  }
}

/**
 * Sends a claimed confirmation (status `sending`) and records the outcome on the booking (finishAttempt):
 * `accepted` is not proof of delivery. Nothing is sent again in this task: an SMS whose request certainly
 * never reached Exotel waits for a sweep (retryDueSms), and one Exotel may have taken is never sent again.
 */
async function deliver(deps: SendDeps, record: SmsRecord, options: SendOptions): Promise<Attempt> {
  const outcome = await attemptClaimed(deps, record, options.sendFits);
  await finishAttempt(deps, record, outcome, false);
  return outcome;
}

/**
 * When the read-back's watch asks Exotel, in ms after the read-back step answered: the read-back plays
 * for about half a minute, then the flow hangs up.
 */
export const READ_BACK_WATCH_MS = [20_000, 32_000, 42_000] as const;
/** When the call-end step's watch asks Exotel, in ms after that step: the flow hangs up right after it. */
export const CALL_END_WATCH_MS = [3_000, 10_000, 20_000, 30_000, 42_000] as const;
/**
 * A watch runs after its step's answer, inside the same function call, which Netlify ends 60 seconds
 * after the request came in. So it asks nothing after WATCH_BUDGET_MS and starts no send after
 * WATCH_SEND_UNTIL_MS (a send can take STEP_MS.send), checked before the claim and again immediately
 * before Exotel is asked. Anything it leaves goes to the scheduled check.
 */
const WATCH_BUDGET_MS = 45_000;
const WATCH_SEND_UNTIL_MS = 44_000;

/**
 * Watches one waiting confirmation's call from a call step (the read-back, or the call-end step): asks
 * Exotel at the given moments and sends once the call is over. Not durable on its own (the function call
 * may end first); the scheduled check carries on from the database. `clock` is Date.now, or a test's.
 */
export async function watchCallEnd(
  deps: SendDeps,
  smsId: string,
  via: Exclude<CallEndCheck, 'scheduled'>,
  schedule: readonly number[],
  clock: () => number = Date.now,
): Promise<CallEndOutcome> {
  const started = clock();
  let at = 0;
  for (const next of schedule) {
    await (deps.sleep ?? wait)(next - at);
    at = next;
    const elapsed = clock() - started;
    if (elapsed > WATCH_BUDGET_MS) break;
    const record = await stillWaiting(deps, smsId);
    if (!record) return 'done';
    const outcome = await sendIfCallEnded(deps, record, via, { sendFits: () => clock() - started <= WATCH_SEND_UNTIL_MS });
    if (outcome !== 'waiting') return outcome;
  }
  return 'waiting';
}

// ---------- The scheduled check ----------

/** At most this many Call Details checks per scheduled run, each only while it fits in the run's time. */
const CALL_CHECKS_PER_RUN = 10;

export type ReconcileSummary = { queued: number; checked: number; sent: number; expired: number; retried: number; unconfirmed: number; errors: number };

/**
 * The scheduled check's work once it opens the database (when Exotel lists a recent call, or at a
 * quarter-hour: scheduledSmsCheck), within the run's budget (each step starts only if its worst case
 * still fits):
 * 1. the upkeep (smsUpkeep), from the database alone: ends what is past its send_by and marks a send
 *    that was cut off unconfirmed;
 * 2. records the confirmation of any phone booking from the last SCHEDULED_CHECK_CALL_WINDOW_MS that has
 *    none (the call's own requests failed to): waiting for its call while the booking is in its send
 *    window, which counts from the booking; past it, none at all (sms_status `failed`, never sent);
 * 3. asks Exotel's Call Details about each waiting confirmation due for a check, one at a time, and sends
 *    the ones whose call it reports over; this needs no call list, so it works when the list fails;
 * 4. tries again one SMS whose request certainly never reached Exotel (no address, or the connection
 *    refused), or that a run released unsent for want of time.
 * Every message is claimed before it is checked or sent, so two runs at once never double anything. An
 * error with one booking or message is logged (ids only) and the run carries on with the others.
 */
export async function reconcileBookingSms(deps: SendDeps, budget: RunBudget = scheduledRunBudget(Date.now())): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { queued: 0, checked: 0, sent: 0, expired: 0, retried: 0, unconfirmed: 0, errors: 0 };
  if (!deps.notify.bookingSms || !deps.notify.callStatus) return summary;
  const failed = (what: string, error: unknown) => {
    summary.errors++;
    console.error(`[sms] the scheduled check couldn't ${what} (${loggableError(error)}); it carries on with the rest`);
  };

  if (fitsIn(budget, STEP_MS.upkeep)) {
    try {
      const upkeep = await smsUpkeep(deps);
      summary.expired += upkeep.expired.length + upkeep.abandoned.length;
      summary.unconfirmed += upkeep.unconfirmed.length;
      reportUpkeep(upkeep);
    } catch (error) {
      failed('run its upkeep', error);
    }
  }

  let missed: { business_id: string; id: string }[] = [];
  if (fitsIn(budget, STEP_MS.record)) {
    try {
      const since = new Date(deps.now().getTime() - SCHEDULED_CHECK_CALL_WINDOW_MS);
      ({ rows: missed } = await deps.db.query<{ business_id: string; id: string }>(
        `SELECT business_id, id FROM appointments
          WHERE channel = 'phone' AND call_sid IS NOT NULL AND status = 'booked' AND confirmation_started_at IS NULL AND created_at >= $1
          ORDER BY created_at LIMIT 10`,
        [since],
      ));
    } catch (error) {
      failed('list the bookings without a confirmation', error);
    }
  }
  for (const booking of missed) {
    if (!fitsIn(budget, STEP_MS.record)) break;
    try {
      const outcome = await queueBookingConfirmation(deps, booking.business_id, booking.id);
      if (outcome === 'waiting') summary.queued++;
      else if (outcome === 'expired') summary.expired++;
    } catch (error) {
      failed(`record the confirmation for appointment ${booking.id}`, error);
    }
  }

  for (let n = 0; n < CALL_CHECKS_PER_RUN && fitsIn(budget, STEP_MS.callCheck); n++) {
    let record: WaitingSms | undefined;
    try {
      [record] = await claimDueCallChecks(deps, 1);
    } catch (error) {
      failed('take a confirmation due for a check', error);
      break;
    }
    if (!record) break;
    summary.checked++;
    try {
      const outcome = await sendIfCallEnded(deps, record, 'scheduled', { sendFits: () => fitsIn(budget, STEP_MS.send) });
      if (outcome === 'sent') summary.sent++;
      else if (outcome === 'expired') summary.expired++;
    } catch (error) {
      failed(`finish SMS ${record.id}`, error);
    }
  }

  if (fitsIn(budget, STEP_MS.send)) {
    try {
      summary.retried = await retryDueSms(deps, { limit: 1, budget });
    } catch (error) {
      failed('try an SMS again', error);
    }
  }
  return summary;
}

/**
 * How far back the scheduled check looks for an incoming call before it opens the database: 40 minutes.
 * Exotel lists a call once it is over, by when it began (DateCreated, on Exotel's clock: createdBetween in
 * notify/calls.ts). A booking's confirmation waits at most SMS_RETRY_WINDOW_MS after the booking, which
 * comes some minutes into its call, so its call stays in this window for as long as the confirmation can
 * wait (for a booking made up to 14 minutes into its call, up to the check that ends it unsent).
 */
export const SCHEDULED_CHECK_CALL_WINDOW_MS = SMS_RETRY_WINDOW_MS + 15 * 60_000;

/**
 * How often the scheduled check opens the database while it has no recent call to check: at each
 * quarter-hour (00, 15, 30 and 45 minutes past, the same in India and UTC). Not every minute: a database
 * that scales to zero would never sleep, and while Exotel's call list fails (for minutes, or for as long as
 * its credentials are wrong) waking it every minute could use up the database's monthly allowance.
 */
export const SCHEDULED_UPKEEP_EVERY_MINUTES = 15;

/**
 * How far back that quarter-hour check looks for an incoming call: 100 minutes. A message can only wait,
 * be due for another attempt or be cut off mid-send after a call, and its send_by is at most
 * SMS_RETRY_WINDOW_MS after its booking. For a booking made up to an hour into its call, the call is
 * still in this window at a quarter-hour after that send_by.
 */
export const SCHEDULED_UPKEEP_CALL_WINDOW_MS = SMS_RETRY_WINDOW_MS + 75 * 60_000;

/**
 * `checked`: Exotel listed a recent call and the full check ran. `upkeep`: at a quarter-hour, Exotel listed
 * an earlier call and the full check ran. `exotel_unavailable`: Exotel's call list couldn't be read; at a
 * quarter-hour the full check ran all the same, otherwise nothing more.
 */
export type ScheduledCheckResult = 'off' | 'out_of_time' | 'no_recent_calls' | 'upkeep' | 'exotel_unavailable' | 'checked' | 'failed';

/**
 * The scheduled check for booking SMS, every minute (netlify/functions/sms-reconcile.mts), within the run's
 * budget (RunBudget: Netlify stops it 30 seconds after it starts). Its database queries are bounded by the
 * run (SCHEDULED_DATABASE_LIMITS, and none past `stopsAt`), so a slow database can't hold it past Netlify's
 * limit.
 * - booking SMS off: nothing at all, no Exotel request and no database connection (the database may still
 *   be at migration 0005, without sms_messages);
 * - Exotel lists an incoming call from the last SCHEDULED_CHECK_CALL_WINDOW_MS: reconcileBookingSms, which
 *   begins with the database-only upkeep;
 * - otherwise no database connection, except at each quarter-hour (SCHEDULED_UPKEEP_EVERY_MINUTES), when
 *   Exotel lists a call from the last SCHEDULED_UPKEEP_CALL_WINDOW_MS or its list can't be read: then
 *   reconcileBookingSms too. Its Call Details checks need no call list, so while the list fails a
 *   confirmation whose call Call Details reports over is still sent, within a quarter-hour; and a message
 *   past its send_by still ends `failed`, from the database alone.
 * With no incoming call for that long nothing can still be open, unless booking SMS was switched off and on
 * again meanwhile: the first check after the next call ends those. Between checks, a database that scales
 * to zero can sleep (every query wakes it; Neon's Free plan suspends the compute once a month's allowance
 * is used). No message is ever sent without Exotel's Call Details reporting its call over, nor after its
 * send_by.
 */
export async function scheduledSmsCheck(deps: SendDeps, budget: RunBudget = scheduledRunBudget(Date.now())): Promise<ScheduledCheckResult> {
  const checker = deps.notify.callStatus;
  if (!deps.notify.bookingSms || !checker) return 'off';
  return withQueryDeadline({ at: budget.stopsAt, clock: budget.clock, ...SCHEDULED_DATABASE_LIMITS }, () => checkOnSchedule(deps, checker, budget));
}

async function checkOnSchedule(deps: SendDeps, checker: CallStatusChecker, budget: RunBudget): Promise<ScheduledCheckResult> {
  if (!fitsIn(budget, STEP_MS.callList)) {
    console.warn('[sms] the scheduled check started with too little time left to ask Exotel anything; the next minute carries on');
    return 'out_of_time';
  }
  const now = deps.now();
  const recent = await checker.recentIncomingCalls(now, SCHEDULED_CHECK_CALL_WINDOW_MS);
  if (recent === true) return (await reconcileAndReport(deps, budget)) ? 'checked' : 'failed';
  const unavailableWarning = "[sms] the scheduled check couldn't ask Exotel for recent calls; it tries again next minute, and at the quarter-hour checks the waiting confirmations one by one";
  if (recent === null) console.warn(unavailableWarning);
  if (now.getUTCMinutes() % SCHEDULED_UPKEEP_EVERY_MINUTES !== 0) return recent === null ? 'exotel_unavailable' : 'no_recent_calls';
  let unavailable = recent === null;
  if (!unavailable) {
    if (!fitsIn(budget, STEP_MS.callList + STEP_MS.upkeep)) return 'no_recent_calls';
    const earlier = await checker.recentIncomingCalls(now, SCHEDULED_UPKEEP_CALL_WINDOW_MS);
    if (earlier === false) return 'no_recent_calls';
    if (earlier === null) {
      console.warn(unavailableWarning);
      unavailable = true;
    }
  }
  if (!fitsIn(budget, STEP_MS.upkeep)) return unavailable ? 'exotel_unavailable' : 'no_recent_calls';
  // The same full check as for a recent call: each step starts only while it fits in the run's time, and
  // nothing is sent unless Call Details reports that message's call over.
  if (!(await reconcileAndReport(deps, budget))) return 'failed';
  return unavailable ? 'exotel_unavailable' : 'upkeep';
}

/** Runs reconcileBookingSms and logs what it did; false when it failed as a whole. */
async function reconcileAndReport(deps: SendDeps, budget: RunBudget): Promise<boolean> {
  try {
    const summary = await reconcileBookingSms(deps, budget);
    if (Object.values(summary).some((n) => n > 0)) {
      console.info(
        `[sms] scheduled check: ${summary.queued} recorded, ${summary.checked} calls checked, ${summary.sent} sent, ${summary.expired} past the send window, ${summary.retried} retried` +
          `${summary.unconfirmed ? `, ${summary.unconfirmed} unconfirmed` : ''}${summary.errors ? `, ${summary.errors} errors` : ''}`,
      );
    }
    return true;
  } catch (error) {
    // Everything it does is claimed in the database first, so the next check simply carries on.
    console.error(`[sms] the scheduled check failed (${loggableError(error)}); the next check carries on`);
    return false;
  }
}

/**
 * How many due messages one sweep takes. It runs after the response, inside the same function call, so
 * it stays small: each send can take up to Exotel's 10-second timeout.
 */
const RETRIES_PER_SWEEP = 3;

/**
 * Tries again the SMS whose wait is over and that Exotel certainly never got: its request never reached
 * Exotel (no address, or the connection refused), or a run released it unsent for want of time. It runs
 * after each delivery report and from the scheduled check (with its budget: no send starts that wouldn't
 * end in time, checked again immediately before Exotel is asked). Each message is claimed first
 * (claimRetry), so two sweeps never send it twice. A confirmation is rebuilt from the booking as it is now,
 * and isn't sent if the booking was cancelled or its number changed. An error with one message is logged
 * (its id only) and the others carry on. Returns how many were sent to Exotel.
 */
export async function retryDueSms(deps: SendDeps, options: { limit?: number; budget?: RunBudget } = {}): Promise<number> {
  const sender = deps.notify.bookingSms;
  const config = deps.config.notify.bookingSms;
  if (!sender || !config) return 0;
  let attempted = 0;
  for (const id of await dueRetries(deps, options.limit ?? RETRIES_PER_SWEEP)) {
    if (options.budget && !fitsIn(options.budget, STEP_MS.send)) break; // a later run takes it
    try {
      // One moment for the claim and the deadline check: a message claimed past its send_by is given up
      // without the claim counting as an attempt (claimRetry), and one claimed in time is sent.
      const now = deps.now();
      const record = await claimRetry(deps, id, now);
      if (!record) continue; // another sweep took it
      if (pastSendBy(record, now)) {
        await abandonSms(deps, record, 'retry_window_passed');
        await settle(deps, record, 'failed', null);
        console.warn(`[booking] SMS ${record.id} not sent again (retry_window_passed)`);
        continue;
      }
      const budget = options.budget;
      const outcome = await attemptClaimed(deps, record, budget ? () => fitsIn(budget, STEP_MS.send) : undefined);
      if (outcome.asked) attempted++;
      await finishAttempt(deps, record, outcome, true);
    } catch (error) {
      console.error(`[sms] SMS ${id} could not be tried again (${loggableError(error)}); the others carry on`);
    }
  }
  return attempted;
}
