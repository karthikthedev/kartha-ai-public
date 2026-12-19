/**
 * Every SMS text Kartha sends patients, or plans to, in one place. Each has {field} placeholders
 * (BOOKING_SMS_FIELDS: {token}, {doctor}, {clinic}, {date}, {time}, {doctor_clinic}, {date_time}); the
 * text registered on the DLT portal has a purpose tag in each place (taggedBookingTemplate: {#numeric#}
 * for the token, {#alphanumeric#} for the rest), and the approved text and its template id are what the
 * app is configured with. A text goes out only once its own template is approved and configured.
 *
 * - booking_confirmation: SENT (B5) when booking SMS is switched on: the approved KARTHA AI confirmation,
 *   or Kartha's five-variable text or three-variable fallback, whichever the approved template matches
 *   (config.ts, docs/INTEGRATIONS.md).
 * - booking_reminder and booking_cancellation: DRAFTS for DLT registration. Nothing sends them yet (the
 *   reminder needs B6's scheduled send; the cancellation a decision on which cancellations get one), and
 *   nothing here says Jio or Vi approved them. Each keeps to TRAI's default of three variables, keeps the
 *   date and time apart from the other variables, and ends with Kartha's name, like the fallback.
 */
import type { SmsKind } from '../../shared/domain.ts';
import { BOOKING_SMS_MESSAGES, taggedBookingTemplate } from '../config.ts';

export type SmsTemplateDraft = {
  kind: SmsKind;
  /** The text with {field} placeholders, plain ASCII like every Kartha SMS. */
  message: string;
  /** What to register on the DLT portal: the same text with a purpose tag per variable. */
  dltText: string;
  /** Whether the app sends it today (once switched on and approved). */
  sent: boolean;
};

const draft = (kind: SmsKind, message: string, sent: boolean): SmsTemplateDraft => ({ kind, message, dltText: taggedBookingTemplate(message), sent });

/** The reminder, for the day of the appointment (B6). Not sent yet. */
export const BOOKING_REMINDER_SMS_MESSAGE = 'Reminder: your appointment ({doctor_clinic}) is on ({date_time}). Token {token}. Please arrive 10 minutes early. -Kartha';

/** The cancellation notice. Not sent yet. */
export const BOOKING_CANCELLATION_SMS_MESSAGE = 'Your appointment ({doctor_clinic}) for ({date_time}) is cancelled. Token {token} is no longer valid. Please call the clinic to book again. -Kartha';

/** Each SMS kind's texts, in order of preference (the confirmation has a fallback). */
export const SMS_TEMPLATES: Record<SmsKind, readonly SmsTemplateDraft[]> = {
  booking_confirmation: BOOKING_SMS_MESSAGES.map((message) => draft('booking_confirmation', message, true)),
  booking_reminder: [draft('booking_reminder', BOOKING_REMINDER_SMS_MESSAGE, false)],
  booking_cancellation: [draft('booking_cancellation', BOOKING_CANCELLATION_SMS_MESSAGE, false)],
};
