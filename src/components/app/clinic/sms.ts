import type { SmsFailure, SmsStatus } from '../../../shared/domain';
import type { BookingSms } from '../api';

/** Which check found the end of the call (sms_messages.call_end_via), as an admin reads it. */
const CALL_END_CHECK_LABELS: Record<string, string> = { read_back: 'read-back', call_end: 'call-end', scheduled: 'scheduled' };

/**
 * What a clinic reads for an SMS that Exotel may have taken: `unconfirmed` (Exotel's answer never came,
 * couldn't be read or doesn't show whether it took the SMS), or a send cut off mid-way. Never "not sent".
 */
export const SMS_UNCONFIRMED_TEXT = "Exotel didn't confirm this SMS: it may have been sent, and Kartha won't send it again.";

const CALL_END_UNVERIFIED_TEXT = "Not sent: Exotel didn't confirm, within 25 minutes of the booking, that the call had ended.";

/** An SMS that certainly never reached Exotel, and won't be tried again. */
const neverReached = (when: string) => `Not sent${when}: it never reached Exotel, and Kartha has stopped trying.`;

/**
 * The booking dialog's line about the confirmation SMS, or null when there is nothing to say (no SMS
 * applies, as for a booking made in a dashboard). It claims no more than Kartha knows:
 * - "sent to Exotel" only once Exotel took the message, and "delivered" only on its delivery report;
 * - "not sent" only when Exotel refused the message or it certainly never reached Exotel, and "failed"
 *   alone for a reason this version doesn't name;
 * - an SMS Exotel may have taken (`unconfirmed`, or a send cut off) reads SMS_UNCONFIRMED_TEXT;
 * - one that Kartha's next check will end but hasn't yet (`stuck`) reads as that check will end it;
 * - nothing the local mock handled is ever called sent.
 * It never shows a code, nor anything else of Exotel's. `smsStatus` is the booking's own record
 * (appointments.sms_status), for a booking without an SMS row: `skipped` when booking SMS was off or the
 * booking couldn't get one.
 */
export function smsSummary(sms: BookingSms | null, smsStatus: string | null, format: (at: string) => string): string | null {
  const when = (at: string | null) => (at ? ` (${format(at)})` : '');
  if (!sms) {
    if (smsStatus === 'skipped') return "None: booking SMS was off, or this booking couldn't get one (a landline, or a name the SMS can't show).";
    if (smsStatus === 'failed') return 'Not sent.';
    if (smsStatus === 'accepted') return 'Sent to Exotel.';
    return null;
  }
  if (sms.provider === 'mock') return "Not sent: Kartha's local test mode (mock) sends nothing.";
  // Stuck: say how the next check will end it. Past its send_by it never reached Exotel and never will; a
  // send cut off may have reached Exotel, and is never sent again.
  if (sms.stuck === 'past_send_by') return sms.status === 'waiting' ? CALL_END_UNVERIFIED_TEXT : neverReached('');
  if (sms.stuck === 'send_cut_off') return SMS_UNCONFIRMED_TEXT;
  switch (sms.status) {
    case 'waiting':
      return 'Waiting for the call to end: it is sent once Exotel reports the call over.';
    case 'sending':
      return 'Sending.';
    case 'retry':
      return "Not sent yet: Kartha couldn't reach Exotel or didn't start the request, so it will try again.";
    case 'accepted':
      return `Sent to Exotel${when(sms.sentAt)}; no delivery report yet.`;
    case 'delivered':
      return `Delivered${when(sms.deliveredAt)}.`;
    case 'unconfirmed':
      return SMS_UNCONFIRMED_TEXT;
    case 'failed':
      return failedSummary(sms.failure, when(sms.failedAt));
    default:
      // A status this version doesn't know (a newer server): say so, rather than nothing.
      return "Kartha can't show where this SMS is.";
  }
}

/** A failed SMS for a clinic: Exotel refused it, never got it (and why, when that helps), or took it and reported it undelivered. */
function failedSummary(failure: SmsFailure | null, when: string): string {
  switch (failure) {
    case 'not_delivered':
      return `Not delivered${when}: Exotel took it, then reported that it didn't reach the phone.`;
    case 'refused':
      return `Not sent${when}: Exotel refused it.`;
    case 'call_end_unverified':
      return CALL_END_UNVERIFIED_TEXT;
    case 'booking_changed':
      return 'Not sent: the booking changed or was cancelled before the SMS could go.';
    case 'not_sent':
      return neverReached(when);
    default:
      // A reason this version doesn't name: only what the record says.
      return `Failed${when}.`;
  }
}

/**
 * What a reason code (sms_messages.error) means, for Kartha's admins only. The codes are the ones the
 * backend records: src/server/notify/sms.ts for Exotel's answers, src/server/booking/sms-log.ts and
 * confirm.ts for Kartha's own, and a failed delivery report's status word. `send_error` depends on the
 * status: on an `unconfirmed` SMS the error came once the request to Exotel had started, otherwise before.
 * The numbers are the backend's: Kartha waits 10 seconds for Exotel's answer (EXOTEL_SMS_TIMEOUT_MS), the
 * upkeep calls a send cut off after 3 minutes (SMS_SENDING_STALE_MS), and an SMS may be sent for 25 minutes
 * after the booking (SMS_RETRY_WINDOW_MS); tests/booking-sms-dashboard.test.ts checks them.
 */
export function smsReasonText(error: string, status: SmsStatus): string {
  switch (error) {
    case 'timeout':
      return "Exotel's answer didn't come within 10 seconds";
    case 'network_error':
      return 'the connection broke after the request went out';
    case 'no_message_id':
      return "Exotel's answer had no message id Kartha could read";
    case 'http_redirect':
      return 'Exotel answered with a redirect, which Kartha never follows';
    case 'send_error':
      return status === 'unconfirmed' ? 'an error in Kartha once the request to Exotel had started' : 'an error in Kartha before the request to Exotel started';
    case 'send_interrupted':
      return 'the send was cut off, still sending more than 3 minutes after it was claimed';
    case 'no_connection':
      return "Kartha couldn't connect to Exotel (no address, or the connection was refused)";
    case 'out_of_time':
      return "too little of the function call's time was left to ask Exotel";
    case 'retry_window_passed':
      return 'the 25 minutes after the booking ran out before the next attempt';
    case 'sms_switched_off':
      return 'booking SMS was switched off when it was due';
    case 'clinic_sms_off':
      return 'booking SMS was switched off for this clinic when it was due';
    case 'call_end_unverified':
      return "Exotel didn't confirm, within 25 minutes of the booking, that the call had ended";
    case 'booking_changed':
      return 'the booking changed or was cancelled first';
    case 'failed':
      return "Exotel's answer said failed";
    case 'failed_dnd':
      return "Exotel's answer said failed-dnd (Do Not Disturb)";
  }
  const http = /^http_(\d{3})$/.exec(error);
  if (http) {
    const code = Number(http[1]);
    if (code === 429) return 'Exotel answered 429 (too many requests)';
    if (code === 503) return 'Exotel answered 503 (throttled, or the service down)';
    if (code >= 500) return `Exotel answered ${code} (a server error)`;
    if (code >= 300 && code < 400) return `Exotel answered ${code} (a redirect, which Kartha never follows)`;
    if (code === 400) return 'Exotel answered 400 (bad request)';
    if (code === 401 || code === 403) return `Exotel answered ${code} (the account's credentials or permissions)`;
    if (code === 404) return 'Exotel answered 404 (a wrong URL or account)';
    return `Exotel answered ${code}`;
  }
  return "a reason this version doesn't name";
}

/** How an admin's line names why a `failed` SMS without an SmsSid failed. */
const FAILURE_LABELS: Record<Exclude<SmsFailure, 'not_delivered'>, string> = {
  refused: 'refused',
  call_end_unverified: 'never sent',
  booking_changed: 'never sent',
  not_sent: 'never sent',
  other: 'failed',
};

/** Where the SMS is and why, for an admin: a stuck state, or the status with its reason explained. */
function adminState(sms: BookingSms, a: NonNullable<BookingSms['admin']>): string | null {
  const reason = a.error ? smsReasonText(a.error, sms.status) : null;
  if (sms.stuck === 'past_send_by') {
    const ending = sms.status === 'waiting' ? 'call_end_unverified' : 'retry_window_passed';
    return `past its send_by, never sent: Kartha's next check records it failed (${ending})${reason ? `; last attempt: ${reason}` : ''}`;
  }
  if (sms.stuck === 'send_cut_off') {
    return "send cut off, so Exotel may have it: still sending more than 3 minutes after it was claimed; the scheduled check's next upkeep records it unconfirmed (send_interrupted), and it is never sent again";
  }
  switch (sms.status) {
    case 'unconfirmed':
      return `unconfirmed, so Exotel may have it: ${reason ?? 'no reason recorded'}`;
    case 'retry':
      return `trying again: ${reason ?? 'no reason recorded'}`;
    case 'sending':
      return reason ? `previous attempt: ${reason}` : null;
    case 'failed':
      if (a.smsSid) return "not delivered, by Exotel's delivery report";
      return `${FAILURE_LABELS[sms.failure === null || sms.failure === 'not_delivered' ? 'other' : sms.failure]}: ${reason ?? 'no reason recorded'}`;
    default:
      return reason;
  }
}

/**
 * For Kartha's admins only (the API sends `admin` to admins alone, so a clinic gets null): Exotel's SmsSid
 * and delivery status, where the SMS is and what its reason code means, the code itself (for support), the
 * attempts, when the next attempt is due and the send_by deadline (while it is open), and the call-end
 * checks.
 */
export function smsAdminDetail(sms: BookingSms | null, format: (at: string) => string): string | null {
  const a = sms?.admin;
  if (!sms || !a) return null;
  const open = sms.status === 'waiting' || sms.status === 'sending' || sms.status === 'retry';
  const parts = [
    a.smsSid && `SmsSid ${a.smsSid}`,
    a.providerStatus && `Exotel: ${a.providerStatus}${a.providerCode !== null ? ` ${a.providerCode}` : ''}`,
    adminState(sms, a),
    // While it is being sent again, its code is still the previous attempt's.
    a.error && `${sms.status === 'sending' ? 'previous ' : ''}reason code ${a.error}`,
    a.attempts !== null && `${a.attempts} ${a.attempts === 1 ? 'attempt' : 'attempts'}`,
    sms.status === 'retry' && !sms.stuck && a.nextAttemptAt && `next attempt due ${format(a.nextAttemptAt)}`,
    open && a.sendBy && `send_by ${format(a.sendBy)}`,
    a.callChecks ? `${a.callChecks} call ${a.callChecks === 1 ? 'check' : 'checks'}${a.callStatus ? ` (last: ${a.callStatus})` : ''}` : null,
    a.callEndVia && `call end found by the ${CALL_END_CHECK_LABELS[a.callEndVia] ?? a.callEndVia} check`,
    a.callCheckError && `last call check failed: ${a.callCheckError}`,
  ];
  return parts.filter((part): part is string => typeof part === 'string' && part !== '').join(' · ') || null;
}
