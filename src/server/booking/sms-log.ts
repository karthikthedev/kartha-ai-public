/**
 * The record of every SMS sent to a patient (sms_messages): one row per message, written before the
 * provider is asked, then updated with what the provider said and, later, with its delivery report
 * (Exotel's StatusCallback). A booking confirmation is written at booking as `waiting` and only becomes
 * `sending` once Exotel's Call Details says the caller's call has ended (the database refuses it sooner).
 * A message Exotel was asked to send, but whose answer never came, couldn't be read or doesn't show whether
 * it took the SMS (a 429, 503 or other server error, a redirect), is `unconfirmed`: never sent again, never
 * called failed, and still moved on by a later delivery report. Nothing here decides what to send;
 * confirm.ts does.
 *
 * Exotel's delivery report (developer.exotel.com: Send SMS > StatusCallback, "form-encoded POST" with
 * SmsSid, To, Status, SmsUnits, DetailedStatus, DetailedStatusCode, DateSent, CustomField; the Webhooks
 * page shows a JSON example with Status DELIVERED_TO_HANDSET and ExoStatusCode 20005). The two pages
 * disagree, so the endpoint takes either form and either name, and decides by the numeric code first
 * (SMS status codes: 21xxx in progress, 20005/20006 delivered, 23xxx/24xxx failed). Exotel retries a
 * report up to twice and may send duplicates; it doesn't sign reports, so each message gets its own
 * unguessable callback URL (an HMAC of its id), and the report must name the message's own SmsSid.
 */
import type { CallEndCheck, SmsKind, SmsProvider, SmsStatus } from '../../shared/domain.ts';
import type { AppDeps } from '../context.ts';
import { maybeOne, type Queryable } from '../db/client.ts';
import type { CallCheck } from '../notify/calls.ts';
import type { Accepted } from '../notify/types.ts';
import { keyedHash } from '../security.ts';

type Deps = Pick<AppDeps, 'db' | 'notify' | 'config' | 'now'>;
/** Enough to read and write the records, also inside a transaction. */
type Store = { db: Queryable; now: () => Date };

/** At most this many attempts per SMS (the first and two retries). */
export const SMS_MAX_ATTEMPTS = 3;
/** How long to wait before the second and the third attempt. */
export const SMS_RETRY_DELAYS_MS = [30_000, 120_000] as const;
/**
 * How long an SMS may be sent for. Its send_by, set when it is recorded and never moved, is this long after
 * the booking for a booking confirmation (however late the confirmation was recorded), and after it was
 * recorded for any other message. No attempt starts later: TRAI counts a transactional message as one
 * sent within 30 minutes of the transaction, and a confirmation that late helps nobody.
 */
export const SMS_RETRY_WINDOW_MS = 25 * 60_000;
/**
 * A message still `sending` this long after it was claimed was cut off: the run that claimed it has
 * certainly stopped (Netlify ends a request's function within 60 seconds and a scheduled one within 30,
 * and a send gives up after 10). Exotel may have taken it, so the upkeep marks it `unconfirmed`
 * (send_interrupted), never sends it again, and leaves its booking's outcome unknown (smsUpkeep).
 */
export const SMS_SENDING_STALE_MS = 3 * 60_000;

export type SmsRecord = {
  id: string;
  business_id: string;
  appointment_id: string | null;
  kind: SmsKind;
  to_phone: string;
  provider: SmsProvider;
  attempts: number;
  created_at: Date;
  /** The last moment an attempt may start (SMS_RETRY_WINDOW_MS). */
  send_by: Date;
};
const RECORD_COLUMNS = 'id, business_id, appointment_id, kind, to_phone, provider, attempts, created_at, send_by';

/** Whether an SMS's time to be sent is over: no attempt starts after its send_by. */
export function pastSendBy(record: Pick<SmsRecord, 'send_by'>, now: Date): boolean {
  return now.getTime() > new Date(record.send_by).getTime();
}

/** What /api/health says when booking SMS is set up but the database has no sms_messages yet. */
export const SMS_TABLE_MISSING =
  'The database has no sms_messages table yet: apply db/migrations/0006_sms_messages.sql, 0007_sms_after_call.sql, 0008_sms_send_by.sql, 0009_sms_unconfirmed.sql and 0010_booking_sms_per_clinic.sql (docs/INTEGRATIONS.md, step 8) before switching booking SMS on, or no booking SMS can be recorded or sent.';

/** What /api/health says when sms_messages is there but predates the wait for the end of the call. */
export const SMS_AFTER_CALL_MISSING =
  "The database's sms_messages table can't hold a booking SMS waiting for its call to end yet: apply db/migrations/0007_sms_after_call.sql, 0008_sms_send_by.sql, 0009_sms_unconfirmed.sql and 0010_booking_sms_per_clinic.sql (docs/INTEGRATIONS.md, step 8) before switching booking SMS on, or no booking SMS can be recorded or sent.";

/** What /api/health says when sms_messages can wait for the call but has no send_by yet. */
export const SMS_SEND_BY_MISSING =
  "The database's sms_messages table can't hold the time each booking SMS may last be sent yet: apply db/migrations/0008_sms_send_by.sql, 0009_sms_unconfirmed.sql and 0010_booking_sms_per_clinic.sql (docs/INTEGRATIONS.md, step 8) before switching booking SMS on, or no booking SMS can be recorded or sent.";

/** What /api/health says when sms_messages has send_by but can't record an SMS whose outcome is unknown. */
export const SMS_UNCONFIRMED_MISSING =
  "The database's sms_messages table can't record an SMS whose answer from Exotel never came yet: apply db/migrations/0009_sms_unconfirmed.sql and 0010_booking_sms_per_clinic.sql (docs/INTEGRATIONS.md, step 8) before switching booking SMS on, or such an SMS can't be recorded and stays `sending`.";

/** What /api/health says when sms_messages is complete but the clinics have no booking SMS switch of their own yet. */
export const SMS_CLINIC_SWITCH_MISSING =
  "The database has no booking SMS switch for each clinic yet (businesses.booking_sms_enabled): apply db/migrations/0010_booking_sms_per_clinic.sql (docs/INTEGRATIONS.md, step 8) before switching booking SMS on, or no booking SMS can be recorded or sent.";

/**
 * Which of the booking SMS migrations this database still lacks, as /api/health words it, or null when it
 * has them all: sms_messages (db/migrations/0006_sms_messages.sql), its columns for waiting until the call
 * has ended (0007_sms_after_call.sql), send_by (0008_sms_send_by.sql), the `unconfirmed` status
 * (0009_sms_unconfirmed.sql) and each clinic's own switch (0010_booking_sms_per_clinic.sql). Every booking
 * SMS is recorded there before it is sent, and goes only to a clinic switched on, so it can't go without
 * them; /api/health asks once booking SMS is set up, because migrations are applied by hand
 * (`npm run db:migrate`), never by the app. It reads the catalog only, so it is safe on any database.
 */
export async function missingSmsMigration(deps: Pick<AppDeps, 'db'>): Promise<string | null> {
  const column = (table: string, name: string) =>
    `EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('${table}') AND attname = '${name}' AND NOT attisdropped)`;
  const { rows } = await deps.db.query<{ table_found: boolean; after_call: boolean; send_by: boolean; unconfirmed: boolean; clinic_switch: boolean }>(
    `SELECT to_regclass('sms_messages') IS NOT NULL AS table_found, ${column('sms_messages', 'call_ended_at')} AS after_call,
            ${column('sms_messages', 'send_by')} AS send_by,
            EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('sms_messages') AND conname = 'sms_messages_status_check'
                       AND pg_get_constraintdef(oid) LIKE '%''unconfirmed''%') AS unconfirmed,
            ${column('businesses', 'booking_sms_enabled')} AS clinic_switch`,
  );
  if (rows[0]?.table_found !== true) return SMS_TABLE_MISSING;
  if (rows[0].after_call !== true) return SMS_AFTER_CALL_MISSING;
  if (rows[0].send_by !== true) return SMS_SEND_BY_MISSING;
  if (rows[0].unconfirmed !== true) return SMS_UNCONFIRMED_MISSING;
  return rows[0].clinic_switch === true ? null : SMS_CLINIC_SWITCH_MISSING;
}

/** The signature in a message's callback URL: an HMAC of its id, so a URL for one message can't be made from another's. */
export const smsCallbackSignature = (hashSecret: string, id: string) => keyedHash(hashSecret, 'sms-status', id).slice(0, 32);

/** Where Exotel posts this message's delivery report, or undefined when the site has no public https address. */
export function smsStatusCallbackUrl(deps: Pick<AppDeps, 'config'>, id: string): string | undefined {
  const base = deps.config.notify.bookingSms?.statusCallbackBase;
  return base ? `${base}/api/sms/status/${id}/${smsCallbackSignature(deps.config.hashSecret, id)}` : undefined;
}

/**
 * Writes the row for one SMS about to be sent (status `sending`, attempt 1). Null when that booking
 * already has an SMS of that kind: the unique index is the last guard against a duplicate. Not for a
 * booking made on a call: its confirmation waits for the call to end (createWaitingSmsRecord).
 */
export async function createSmsRecord(
  deps: Store,
  sms: { businessId: string; appointmentId: string | null; kind: SmsKind; to: string; provider: SmsRecord['provider'] },
): Promise<SmsRecord | null> {
  const now = deps.now();
  return (
    maybeOne(
      await deps.db.query<SmsRecord>(
        `INSERT INTO sms_messages (business_id, appointment_id, kind, to_phone, provider, send_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
         ON CONFLICT (appointment_id, kind) WHERE appointment_id IS NOT NULL DO NOTHING
         RETURNING ${RECORD_COLUMNS}`,
        [sms.businessId, sms.appointmentId, sms.kind, sms.to, sms.provider, new Date(now.getTime() + SMS_RETRY_WINDOW_MS), now],
      ),
    ) ?? null
  );
}

// ---------- Waiting for the call to end ----------

/**
 * When the scheduled check first asks Exotel about a new booking's call: the read-back and the hang-up
 * take about a minute.
 */
export const CALL_FIRST_CHECK_MS = 60_000;
/** How long the scheduled check waits before asking Exotel about the same call again. */
export const CALL_RECHECK_MS = 60_000;

/** A confirmation waiting for its call to end, with what Kartha knows about that call. */
export type WaitingSms = SmsRecord & { call_sid: string; call_end_signal_at: Date | null };
const WAITING_COLUMNS = `${RECORD_COLUMNS}, call_sid, call_end_signal_at`;

/**
 * Writes the confirmation for a booking made on a call as `waiting` (no attempt yet): it goes only once
 * Exotel's Call Details says that call has ended, and only until `sendBy` (SMS_RETRY_WINDOW_MS after the
 * booking, however late this runs). Null when the booking already has one (the unique index).
 */
export async function createWaitingSmsRecord(
  deps: Store,
  sms: { businessId: string; appointmentId: string; kind: SmsKind; to: string; provider: SmsRecord['provider']; callSid: string; sendBy: Date },
): Promise<SmsRecord | null> {
  const now = deps.now();
  return (
    maybeOne(
      await deps.db.query<SmsRecord>(
        `INSERT INTO sms_messages (business_id, appointment_id, kind, to_phone, provider, status, attempts, call_sid, next_check_at, send_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'waiting', 0, $6, $7, $8, $9, $9)
         ON CONFLICT (appointment_id, kind) WHERE appointment_id IS NOT NULL DO NOTHING
         RETURNING ${RECORD_COLUMNS}`,
        [sms.businessId, sms.appointmentId, sms.kind, sms.to, sms.provider, sms.callSid, new Date(now.getTime() + CALL_FIRST_CHECK_MS), sms.sendBy, now],
      ),
    ) ?? null
  );
}

/** The confirmation still waiting for the end of this clinic's call, if there is one. */
export async function waitingForCall(deps: Store, businessId: string, callSid: string): Promise<WaitingSms | null> {
  return (
    maybeOne(
      await deps.db.query<WaitingSms>(
        `SELECT ${WAITING_COLUMNS} FROM sms_messages
          WHERE business_id = $1 AND kind = 'booking_confirmation' AND status = 'waiting'
            AND appointment_id = (SELECT id FROM appointments WHERE business_id = $1 AND call_sid = $2)`,
        [businessId, callSid],
      ),
    ) ?? null
  );
}

/** One message, if it is still waiting for its call to end. */
export async function stillWaiting(deps: Store, id: string): Promise<WaitingSms | null> {
  return maybeOne(await deps.db.query<WaitingSms>(`SELECT ${WAITING_COLUMNS} FROM sms_messages WHERE id = $1 AND status = 'waiting'`, [id])) ?? null;
}

/**
 * Notes when the call flow requested its call-end step for this call (the first time only): a sign that
 * the call is ending, never proof. Returns the waiting message, if any.
 */
export async function noteCallEndSignal(deps: Store, businessId: string, callSid: string): Promise<WaitingSms | null> {
  const waiting = await waitingForCall(deps, businessId, callSid);
  if (!waiting) return null;
  const now = deps.now();
  const row = maybeOne(
    await deps.db.query<WaitingSms>(
      `UPDATE sms_messages SET call_end_signal_at = coalesce(call_end_signal_at, $3), updated_at = $3
        WHERE business_id = $1 AND id = $2 AND status = 'waiting'
        RETURNING ${WAITING_COLUMNS}`,
      [businessId, waiting.id, now],
    ),
  );
  return row ?? null;
}

/**
 * Records what one Call Details check said about a waiting message's call (Exotel's status word, or why
 * there was no answer). The message keeps waiting.
 */
export async function recordCallCheck(deps: Store, record: WaitingSms, check: Exclude<CallCheck, { state: 'ended' }>): Promise<void> {
  const now = deps.now();
  await deps.db.query(
    `UPDATE sms_messages SET call_checks = least(call_checks + 1, 10000), call_checked_at = $3, call_status = coalesce($4, call_status), call_check_error = $5, updated_at = $3
      WHERE business_id = $1 AND id = $2 AND status = 'waiting'`,
    [record.business_id, record.id, now, check.state === 'live' ? check.status.slice(0, 30) : null, check.state === 'unknown' ? check.reason.slice(0, 60) : null],
  );
}

/**
 * Takes a waiting message whose call Exotel reported over and marks it `sending` (attempt 1), with how
 * the end was found. Null when another check took it first, so it is never sent twice, or when its send_by
 * has passed meanwhile (the next check ends it unsent).
 */
export async function claimAfterCall(deps: Store, record: WaitingSms, ended: { via: CallEndCheck; status: string; endTime: string }): Promise<SmsRecord | null> {
  const now = deps.now();
  return (
    maybeOne(
      await deps.db.query<SmsRecord>(
        `UPDATE sms_messages
            SET status = 'sending', attempts = 1, next_check_at = NULL, call_ended_at = $3, call_end_via = $4, call_status = $5, call_end_time = $6,
                call_checks = least(call_checks + 1, 10000), call_checked_at = $3, call_check_error = NULL, updated_at = $3
          WHERE business_id = $1 AND id = $2 AND status = 'waiting' AND send_by >= $3
          RETURNING ${RECORD_COLUMNS}`,
        [record.business_id, record.id, now, ended.via, ended.status.slice(0, 30), ended.endTime.slice(0, 30)],
      ),
    ) ?? null
  );
}

/**
 * Waiting messages due for the scheduled check, oldest first, each taken for one check: its next check
 * moves CALL_RECHECK_MS on in the same statement, so two checks running at once never take the same one.
 * The scheduled check takes one at a time, only while its run has time for it (confirm.ts), so a message
 * it can't get to this minute isn't held back.
 */
export async function claimDueCallChecks(deps: Store, limit: number): Promise<WaitingSms[]> {
  const now = deps.now();
  const { rows } = await deps.db.query<WaitingSms>(
    `UPDATE sms_messages SET next_check_at = $2, updated_at = $1
      WHERE id IN (SELECT id FROM sms_messages WHERE status = 'waiting' AND next_check_at <= $1 ORDER BY next_check_at LIMIT $3 FOR UPDATE SKIP LOCKED)
      RETURNING ${WAITING_COLUMNS}`,
    [now, new Date(now.getTime() + CALL_RECHECK_MS), limit],
  );
  return rows.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
}

export type AttemptOutcome = { status: SmsStatus; ref: string | null; reason: string | null };

/**
 * What may stop or follow one attempt. `fits`: whether the function call still has the time to wait for
 * the provider's answer and record it, asked immediately before the request; when it hasn't, nothing is
 * sent and the message goes back for a later attempt (out_of_time). `onAsk` runs just before the provider
 * is asked, so a caller knows from then on that the SMS may have gone.
 */
export type AttemptHooks = { fits?: () => boolean; onAsk?: () => void };

/**
 * Sends one attempt of a claimed SMS (status `sending`) and records what the provider said: `accepted`
 * with its id; `retry` when the request certainly never reached the provider and there is time and an
 * attempt left; `unconfirmed` when it may have taken it (its answer never came, or was a server error, a
 * rate or throttle limit, a redirect, or couldn't be read); otherwise `failed`. A delivery report that got
 * in first (accepted, then reported before this update) is never undone. Out of time (`fits`), the
 * provider isn't asked and the message is released (releaseUnsent: `retry`, or `failed` with no attempt
 * or time left), never marked unconfirmed.
 */
export async function attemptSms(deps: Deps, record: SmsRecord, body: string, hooks: AttemptHooks = {}): Promise<AttemptOutcome> {
  const sender = deps.notify.bookingSms;
  if (sender && hooks.fits && !hooks.fits()) {
    const released = await releaseUnsent(deps, record, 'out_of_time');
    return { status: released ?? 'sending', ref: null, reason: 'out_of_time' };
  }
  if (sender) hooks.onAsk?.();
  const result: Accepted = sender ? await sender.send(record.to_phone, body, { statusCallback: smsStatusCallbackUrl(deps, record.id) }) : { ok: false, reason: 'sms_switched_off' };
  return recordAttempt(deps, record, result);
}

export async function recordAttempt(deps: Deps, record: SmsRecord, result: Accepted): Promise<AttemptOutcome> {
  const now = deps.now();
  if (!result.ok && result.uncertain) {
    // Exotel may have taken it: never sent again, and never called failed. A delivery report that got in
    // meanwhile has already said more (it named the SmsSid), and stays: the outcome is then the report's
    // (reason delivery_report), not this answer's.
    const reason = result.reason.slice(0, 100);
    const row = maybeOne(
      await deps.db.query<{ status: SmsStatus; reported: boolean }>(
        `UPDATE sms_messages
            SET status = CASE WHEN status = 'sending' THEN 'unconfirmed' ELSE status END,
                error = CASE WHEN status = 'sending' THEN $3 ELSE error END, updated_at = $4
          WHERE business_id = $1 AND id = $2
          RETURNING status, provider_status IS NOT NULL OR provider_code IS NOT NULL AS reported`,
        [record.business_id, record.id, reason, now],
      ),
    );
    if (!row) return { status: 'unconfirmed', ref: null, reason };
    return { status: row.status, ref: null, reason: row.status !== 'unconfirmed' && row.reported ? 'delivery_report' : reason };
  }
  if (result.ok) {
    const ref = result.id.slice(0, 100);
    const row = maybeOne(
      await deps.db.query<{ status: SmsStatus }>(
        `UPDATE sms_messages
            SET provider_ref = $3, sent_at = coalesce(sent_at, $4), error = NULL, updated_at = $4,
                status = CASE WHEN status IN ('delivered', 'failed') THEN status ELSE 'accepted' END
          WHERE business_id = $1 AND id = $2
          RETURNING status`,
        [record.business_id, record.id, ref, now],
      ),
    );
    return { status: row?.status ?? 'accepted', ref, reason: null };
  }
  const delay = SMS_RETRY_DELAYS_MS[record.attempts - 1];
  const retry = result.retryable && delay !== undefined && record.attempts < SMS_MAX_ATTEMPTS && !pastSendBy(record, new Date(now.getTime() + delay));
  const reason = result.reason.slice(0, 100);
  if (retry) {
    await deps.db.query(
      `UPDATE sms_messages SET status = 'retry', next_attempt_at = $4, error = $3, updated_at = $5 WHERE business_id = $1 AND id = $2 AND status = 'sending'`,
      [record.business_id, record.id, reason, new Date(now.getTime() + delay), now],
    );
  } else {
    await deps.db.query(
      `UPDATE sms_messages SET status = 'failed', failed_at = $4, next_attempt_at = NULL, error = $3, updated_at = $4
        WHERE business_id = $1 AND id = $2 AND status NOT IN ('delivered', 'failed')`,
      [record.business_id, record.id, reason, now],
    );
  }
  return { status: retry ? 'retry' : 'failed', ref: null, reason };
}

/**
 * Takes one message waiting for another attempt (status `retry`) whose wait is over at `now`, and marks it
 * `sending` with one more attempt. Not counted after a release for want of time (out_of_time), whose
 * attempt never reached Exotel, nor when its send_by has passed at `now` (send_by < now, as pastSendBy
 * decides): the caller, deciding at the same `now`, then gives it up unsent (retryDueSms), so a claim that
 * can't send is never an attempt. Null when another request took it first, so it is never sent twice.
 */
export async function claimRetry(deps: Deps, id: string, now: Date): Promise<SmsRecord | null> {
  return (
    maybeOne(
      await deps.db.query<SmsRecord>(
        `UPDATE sms_messages
            SET status = 'sending', attempts = attempts + CASE WHEN error = 'out_of_time' OR send_by < $2 THEN 0 ELSE 1 END,
                next_attempt_at = NULL, updated_at = $2
          WHERE id = $1 AND status = 'retry' AND next_attempt_at <= $2
          RETURNING ${RECORD_COLUMNS}`,
        [id, now],
      ),
    ) ?? null
  );
}

/** Messages due for another attempt, oldest first. */
export async function dueRetries(deps: Deps, limit: number): Promise<string[]> {
  const { rows } = await deps.db.query<{ id: string }>(
    `SELECT id FROM sms_messages WHERE status = 'retry' AND next_attempt_at <= $1 ORDER BY next_attempt_at LIMIT $2`,
    [deps.now(), limit],
  );
  return rows.map((row) => row.id);
}

/**
 * Ends a confirmation that is still waiting for its call, never sent: Exotel didn't confirm that the call
 * had ended by its send_by (call_end_unverified). Only a waiting message: one that another check
 * has just claimed is left to that check. Returns whether it was still waiting.
 */
export async function expireWaitingSms(deps: Store, record: Pick<SmsRecord, 'business_id' | 'id'>): Promise<boolean> {
  const now = deps.now();
  const result = await deps.db.query(
    `UPDATE sms_messages SET status = 'failed', failed_at = $3, next_check_at = NULL, error = 'call_end_unverified', updated_at = $3
      WHERE business_id = $1 AND id = $2 AND status = 'waiting'`,
    [record.business_id, record.id, now],
  );
  return Boolean(result.rowCount);
}

/**
 * Ends a message without sending it: the booking changed, or the retry window passed. Never one whose
 * outcome is unknown (`unconfirmed`): it may have been sent, and only a delivery report can end it. Returns
 * whether it was still open.
 */
export async function abandonSms(deps: Store, record: Pick<SmsRecord, 'business_id' | 'id'>, reason: string): Promise<boolean> {
  const now = deps.now();
  const result = await deps.db.query(
    `UPDATE sms_messages SET status = 'failed', failed_at = $4, next_attempt_at = NULL, next_check_at = NULL, error = $3, updated_at = $4
      WHERE business_id = $1 AND id = $2 AND status NOT IN ('delivered', 'failed', 'unconfirmed')`,
    [record.business_id, record.id, reason, now],
  );
  return Boolean(result.rowCount);
}

// ---------- A send that stopped half-way ----------

/**
 * A claimed message (status `sending`) whose send stopped after Exotel may have been asked (an error, or
 * the run's end): `unconfirmed`, never sent again; a delivery report can still say what became of it.
 * Returns whether it was still `sending` (a report that got in first, or a recorded answer, stays).
 */
export async function markUnconfirmed(deps: Store, record: Pick<SmsRecord, 'business_id' | 'id'>, reason: string): Promise<boolean> {
  const now = deps.now();
  const result = await deps.db.query(`UPDATE sms_messages SET status = 'unconfirmed', error = $3, updated_at = $4 WHERE business_id = $1 AND id = $2 AND status = 'sending'`, [
    record.business_id,
    record.id,
    reason.slice(0, 100),
    now,
  ]);
  return Boolean(result.rowCount);
}

/**
 * A claimed message whose send stopped before Exotel was asked, so it certainly wasn't sent: an error while
 * its text was built (send_error), or too little of the function call's time left to wait for Exotel's
 * answer (out_of_time). It goes back for another attempt (`retry`) while it has an attempt and time left,
 * or ends `failed` with that reason. After send_error the claim counts as one of its attempts and the usual
 * wait applies. After out_of_time it doesn't (claimRetry), and the message is due again at once: only the
 * function call's time ran short. Returns which, or null when it was no longer `sending`.
 */
export async function releaseUnsent(deps: Store, record: SmsRecord, reason: 'send_error' | 'out_of_time' = 'send_error'): Promise<'retry' | 'failed' | null> {
  const now = deps.now();
  const outOfTime = reason === 'out_of_time';
  const delay = outOfTime ? 0 : SMS_RETRY_DELAYS_MS[record.attempts - 1];
  if (delay !== undefined && (outOfTime || record.attempts < SMS_MAX_ATTEMPTS) && !pastSendBy(record, new Date(now.getTime() + delay))) {
    const retried = await deps.db.query(
      `UPDATE sms_messages SET status = 'retry', next_attempt_at = $3, error = $5, updated_at = $4 WHERE business_id = $1 AND id = $2 AND status = 'sending'`,
      [record.business_id, record.id, new Date(now.getTime() + delay), now, reason],
    );
    return retried.rowCount ? 'retry' : null;
  }
  const failed = await deps.db.query(
    `UPDATE sms_messages SET status = 'failed', failed_at = $3, next_attempt_at = NULL, error = $4, updated_at = $3 WHERE business_id = $1 AND id = $2 AND status = 'sending'`,
    [record.business_id, record.id, now, reason],
  );
  return failed.rowCount ? 'failed' : null;
}

// ---------- Upkeep: what needs the database only ----------

/** What one upkeep changed: the messages it ended or marked, by id (never a number or a name). */
export type SmsUpkeep = { expired: string[]; abandoned: string[]; unconfirmed: string[] };

/**
 * The scheduled check's database-only upkeep. It asks Exotel nothing, so it runs whatever Exotel says,
 * or doesn't (confirm.ts, scheduledSmsCheck):
 * - a confirmation still waiting for its call past its send_by ends `failed`, unsent (call_end_unverified);
 * - an SMS still waiting for another attempt past its send_by ends `failed`, unsent (retry_window_passed);
 *   either way its booking's sms_status becomes `failed`, and the booking keeps its token;
 * - an SMS still `sending` SMS_SENDING_STALE_MS after it was claimed becomes `unconfirmed`
 *   (send_interrupted): never sent again, its booking's outcome left unknown.
 * Each change is conditional on the status it reads, so a check or a report running at the same time
 * keeps whatever it did.
 */
export async function smsUpkeep(deps: Store): Promise<SmsUpkeep> {
  const now = deps.now();
  const end = async (status: 'waiting' | 'retry', error: string) =>
    (
      await deps.db.query<{ id: string }>(
        `WITH ended AS (
           UPDATE sms_messages
              SET status = 'failed', failed_at = $1, next_check_at = NULL, next_attempt_at = NULL, error = $3, updated_at = $1
            WHERE status = $2 AND send_by < $1
            RETURNING id, business_id, appointment_id, kind
         ), booked AS (
           UPDATE appointments a SET sms_status = 'failed', updated_at = $1
             FROM ended e
            WHERE e.kind = 'booking_confirmation' AND a.business_id = e.business_id AND a.id = e.appointment_id
         )
         SELECT id FROM ended`,
        [now, status, error],
      )
    ).rows.map((row) => row.id);
  const expired = await end('waiting', 'call_end_unverified');
  const abandoned = await end('retry', 'retry_window_passed');
  const { rows: stale } = await deps.db.query<{ id: string }>(
    `UPDATE sms_messages SET status = 'unconfirmed', error = 'send_interrupted', updated_at = $1
      WHERE status = 'sending' AND updated_at < $2
      RETURNING id`,
    [now, new Date(now.getTime() - SMS_SENDING_STALE_MS)],
  );
  return { expired, abandoned, unconfirmed: stale.map((row) => row.id) };
}

// ---------- Delivery reports ----------

export type DeliveryReport = { sid: string; outcome: 'accepted' | 'delivered' | 'failed'; detail: string | null; code: number | null };

const DETAIL = /^[A-Za-z][A-Za-z0-9_-]{0,59}$/;

/** What Exotel's numeric SMS status code means: 21xxx in progress, 20005/20006 delivered, 23xxx and 24xxx failed. */
function outcomeOfCode(code: number): DeliveryReport['outcome'] | null {
  if (code === 20005 || code === 20006) return 'delivered';
  if (code >= 21000 && code < 22000) return 'accepted';
  if (code >= 23000 && code < 25000) return 'failed';
  return null;
}

/** What a status word means: Exotel's high-level Status (queued, sent, failed-dnd…) or a DetailedStatus (DELIVERED_TO_HANDSET…). */
function outcomeOfWord(word: string): DeliveryReport['outcome'] | null {
  const lower = word.toLowerCase();
  if (lower === 'sent' || lower.startsWith('delivered')) return 'delivered';
  if (lower === 'failed' || lower === 'failed-dnd' || lower.startsWith('failed_') || lower.includes('blocked_by_dlt') || lower.startsWith('dlt_')) return 'failed';
  if (['queued', 'sending', 'submitted'].includes(lower) || /^(pending|sending)_/.test(lower)) return 'accepted';
  return null;
}

/**
 * Reads a delivery report's fields (from a form or JSON body). Null when it has no SmsSid or no status
 * Kartha understands; the caller logs that and answers 200, so Exotel doesn't keep retrying it.
 */
export function readDeliveryReport(fields: Record<string, string>): DeliveryReport | 'no_sid' | 'unknown_status' {
  const sid = fields.SmsSid?.trim();
  if (!sid || sid.length > 100) return 'no_sid';
  const rawCode = fields.DetailedStatusCode ?? fields.ExoStatusCode;
  const code = rawCode && /^\d{1,6}$/.test(rawCode.trim()) ? Number(rawCode.trim()) : null;
  const words = [fields.DetailedStatus, fields.Status].map((word) => word?.trim()).filter((word): word is string => Boolean(word && DETAIL.test(word)));
  const outcome = (code !== null ? outcomeOfCode(code) : null) ?? words.map(outcomeOfWord).find((o) => o !== null) ?? null;
  if (!outcome) return 'unknown_status';
  // The detailed word if there is one (DELIVERED_TO_HANDSET), otherwise the status itself.
  const detail = words.find((word) => /[A-Z]_/.test(word)) ?? words[0] ?? null;
  return { sid, outcome, detail, code };
}

// A waiting message has no provider id yet, so no report can name it (applyDeliveryReport refuses it). An
// unconfirmed one may have been taken by Exotel, so any report about it is news.
const RANK: Record<SmsStatus, number> = { waiting: 0, sending: 0, retry: 0, unconfirmed: 0, accepted: 1, delivered: 2, failed: 2 };

type ReportTarget = { status: SmsStatus; provider_ref: string | null; provider_status: string | null; business_id: string; appointment_id: string | null; kind: SmsKind };

/**
 * Whether a report may change a message: only forwards (sending → accepted → delivered or failed), so a
 * delayed "queued" never undoes "delivered", and a final status stays final. The one exception: a report
 * of delivery to the handset may replace one of delivery to the operator.
 */
export function reportApplies(current: Pick<ReportTarget, 'status' | 'provider_status'>, report: Pick<DeliveryReport, 'outcome' | 'detail'>): boolean {
  if (RANK[report.outcome] > RANK[current.status]) return true;
  return current.status === 'delivered' && report.outcome === 'delivered' && report.detail === 'DELIVERED_TO_HANDSET' && current.provider_status !== 'DELIVERED_TO_HANDSET';
}

/**
 * `conflict`: the message changed between reading it and applying the report, twice in a row (the route
 * answers 503, so Exotel may send the report again).
 */
export type ReportResult = 'updated' | 'unchanged' | 'not_found' | 'sid_mismatch' | 'conflict';

/** How many times a report is read and applied before it gives up (`conflict`): once, and once more. */
const REPORT_PASSES = 2;

/**
 * Applies a delivery report to the message its URL named. The report must carry that message's own
 * SmsSid. A message with no SmsSid yet takes the report's only while Exotel may have it: while it is being
 * sent (a report that got in before the send was recorded), or once it is `unconfirmed` (Exotel's answer
 * never came; the report on its own signed URL is then the only news of it). A report never touches any
 * other message, so a report for one clinic's SMS can't change another clinic's.
 *
 * The update is conditional on the status it read and on the SmsSid. When the message changed in between
 * (the send recorded Exotel's answer, or another report got in) the update finds nothing: the message is
 * read again and every check repeated, and the report applied once more only if it still may be, never
 * over a newer final status and never to a message bound to another SmsSid.
 */
export async function applyDeliveryReport(deps: Deps, id: string, report: DeliveryReport): Promise<{ result: ReportResult; target?: ReportTarget }> {
  let target: ReportTarget | undefined;
  for (let pass = 1; pass <= REPORT_PASSES; pass++) {
    target = maybeOne(
      await deps.db.query<ReportTarget>(`SELECT status, provider_ref, provider_status, business_id, appointment_id, kind FROM sms_messages WHERE id = $1`, [id]),
    );
    if (!target) return { result: 'not_found' };
    if (target.provider_ref !== null && target.provider_ref !== report.sid) return { result: 'sid_mismatch', target };
    if (target.provider_ref === null && target.status !== 'sending' && target.status !== 'unconfirmed') return { result: 'sid_mismatch', target };
    if (!reportApplies(target, report)) return { result: 'unchanged', target };
    const now = deps.now();
    // Conditional on the status read above, so two reports at once can't both win. A report that settles
    // an unconfirmed message clears why it was unconfirmed (a timeout, say): Exotel has answered after all.
    const updated = await deps.db.query(
      `UPDATE sms_messages
          SET status = $4, provider_ref = coalesce(provider_ref, $3), provider_status = $5, provider_code = $6, updated_at = $7,
              sent_at = CASE WHEN $4 IN ('accepted', 'delivered') THEN coalesce(sent_at, $7) ELSE sent_at END,
              delivered_at = CASE WHEN $4 = 'delivered' THEN coalesce(delivered_at, $7) END,
              failed_at = CASE WHEN $4 = 'failed' THEN $7 END,
              error = CASE WHEN $4 = 'failed' THEN coalesce($5, 'failed') WHEN $2 = 'unconfirmed' THEN NULL ELSE error END
        WHERE id = $1 AND status = $2 AND (provider_ref IS NULL OR provider_ref = $3)`,
      [id, target.status, report.sid, report.outcome, report.detail, report.code, now],
    );
    if (updated.rowCount) return { result: 'updated', target: { ...target, status: report.outcome } };
  }
  return { result: 'conflict', target };
}
