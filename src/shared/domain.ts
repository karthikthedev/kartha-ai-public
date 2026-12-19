/**
 * Product vocabulary shared by the API (src/server) and the browser UI (dashboard and chat widget).
 * Keep this file free of Node-only imports: it is bundled into client code.
 * The database CHECK constraints in db/migrations mirror these lists; change both together.
 */

export const BUSINESS_CATEGORIES = ['clinic', 'salon', 'home_services', 'other'] as const;
export type BusinessCategory = (typeof BUSINESS_CATEGORIES)[number];
export const businessCategoryLabels: Record<BusinessCategory, string> = {
  clinic: 'Clinic',
  salon: 'Salon or spa',
  home_services: 'Home services',
  other: 'Other local business',
};

/** Kinds of approved business information. The order here is the order the assistant sees them in. */
export const KNOWLEDGE_KINDS = ['hours', 'services', 'prices', 'location', 'contact', 'policies', 'faq', 'other'] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];
export const knowledgeKindLabels: Record<KnowledgeKind, string> = {
  hours: 'Opening hours',
  services: 'Services',
  prices: 'Prices',
  location: 'Location and directions',
  contact: 'Contact details',
  policies: 'Policies',
  faq: 'Frequently asked questions',
  other: 'Other information',
};

export const KNOWLEDGE_STATUSES = ['draft', 'approved'] as const;
export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];

export const LEAD_STATUSES = ['new', 'contacted', 'booked', 'not_interested', 'spam'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
export const leadStatusLabels: Record<LeadStatus, string> = {
  new: 'New',
  contacted: 'Contacted',
  booked: 'Booked',
  not_interested: 'Not interested',
  spam: 'Spam',
};

export const URGENCY_LEVELS = ['low', 'normal', 'high', 'urgent'] as const;
export type Urgency = (typeof URGENCY_LEVELS)[number];

export const REQUEST_TYPES = ['appointment', 'callback', 'quote', 'information', 'other'] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];
export const requestTypeLabels: Record<RequestType, string> = {
  appointment: 'Appointment request',
  callback: 'Callback request',
  quote: 'Quote request',
  information: 'Information',
  other: 'Other',
};

export const HANDOFF_REASONS = ['customer_asked', 'urgent', 'complaint', 'sensitive', 'unanswered', 'other'] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];
export const handoffReasonLabels: Record<HandoffReason, string> = {
  customer_asked: 'Customer asked for a person',
  urgent: 'Urgent',
  complaint: 'Complaint',
  sensitive: 'Sensitive topic',
  unanswered: 'Question outside approved information',
  other: 'Other',
};

/** Why an SMS code was sent: an owner verifying their number, or someone looking up a forgotten email. */
export const OTP_PURPOSES = ['verify_phone', 'recover_email'] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

/** Security events recorded on an owner account (account_events). */
export const ACCOUNT_EVENTS = [
  'password_reset_requested',
  'password_reset',
  'password_changed',
  'sessions_revoked',
  'phone_verified',
  'phone_removed',
  'email_looked_up',
  'recovery_started',
  'recovery_cancelled',
  'recovery_completed',
  'admin_granted',
  'admin_revoked',
] as const;
export type AccountEvent = (typeof ACCOUNT_EVENTS)[number];

/** Who caused an account event: the signed-in owner, someone using a public recovery form, or Kartha staff. */
export const ACCOUNT_EVENT_ACTORS = ['owner', 'public', 'operator'] as const;
export type AccountEventActor = (typeof ACCOUNT_EVENT_ACTORS)[number];

// ---------- Token booking (db/migrations/0003_token_booking.sql) ----------

/**
 * prebooked: the clinic is holding the token for a patient until it confirms or cancels it (it never
 * expires by itself). Every status but cancelled holds the token.
 */
export const APPOINTMENT_STATUSES = ['prebooked', 'booked', 'arrived', 'done', 'no_show', 'cancelled'] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];
export const appointmentStatusLabels: Record<AppointmentStatus, string> = {
  prebooked: 'Pre-booked',
  booked: 'Booked',
  arrived: 'Arrived',
  done: 'Seen',
  no_show: 'Did not come',
  cancelled: 'Cancelled',
};

/** How a token was booked: by a caller (phone, WhatsApp), or from the clinic's or Kartha's dashboard. */
export const BOOKING_CHANNELS = ['phone', 'whatsapp', 'walk_in', 'dashboard', 'admin'] as const;
export type BookingChannel = (typeof BOOKING_CHANNELS)[number];
export const bookingChannelLabels: Record<BookingChannel, string> = {
  phone: 'Phone call',
  whatsapp: 'WhatsApp',
  walk_in: 'Walk-in',
  dashboard: 'Added by the clinic',
  admin: 'Added by Kartha',
};

/** What happened to a booking (its history, appointment_events). */
export const APPOINTMENT_EVENTS = ['created', 'confirmed', 'updated', 'cancelled'] as const;
export type AppointmentEvent = (typeof APPOINTMENT_EVENTS)[number];

/** Who did it: a caller on the phone menu, a user of the clinic's dashboard, or a Kartha admin. */
export const APPOINTMENT_ACTORS = ['caller', 'clinic', 'admin'] as const;
export type AppointmentActor = (typeof APPOINTMENT_ACTORS)[number];

/** Changes to a clinic and its setup, recorded for support (audit_events). */
export const AUDIT_ACTIONS = [
  'clinic_created',
  'clinic_updated',
  'clinic_deactivated',
  'clinic_reactivated',
  'booking_settings_changed',
  'invite_created',
  'invite_revoked',
  'invite_accepted',
  'doctor_added',
  'doctor_updated',
  'schedule_changed',
  'closure_added',
  'closure_removed',
  'booking_sms_switched_on',
  'booking_sms_switched_off',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];
export const auditActionLabels: Record<AuditAction, string> = {
  clinic_created: 'Clinic added',
  clinic_updated: 'Clinic details changed',
  clinic_deactivated: 'Clinic deactivated',
  clinic_reactivated: 'Clinic reactivated',
  booking_settings_changed: 'Phone booking settings changed',
  invite_created: 'Invitation created',
  invite_revoked: 'Invitation withdrawn',
  invite_accepted: 'Invitation accepted',
  doctor_added: 'Doctor added',
  doctor_updated: 'Doctor changed',
  schedule_changed: 'Working hours changed',
  closure_added: 'Closed time added',
  closure_removed: 'Closed time removed',
  booking_sms_switched_on: 'Booking SMS switched on',
  booking_sms_switched_off: 'Booking SMS switched off',
};

/** Who changed a clinic's setup: one of its own users, or a Kartha admin. */
export const AUDIT_ACTORS = ['clinic', 'admin'] as const;
export type AuditActor = (typeof AUDIT_ACTORS)[number];

/** What a token slot in a doctor's calendar shows. The server works it out from the database. */
export const SLOT_STATUSES = ['available', 'prebooked', 'booked', 'cancelled', 'unavailable'] as const;
export type SlotStatus = (typeof SLOT_STATUSES)[number];
export const slotStatusLabels: Record<SlotStatus, string> = {
  available: 'Available',
  prebooked: 'Pre-booked',
  booked: 'Booked',
  cancelled: 'Cancelled',
  unavailable: 'Unavailable',
};

/** Why a slot can't be booked. */
export const UNAVAILABLE_REASONS = ['past', 'day_off', 'closed', 'leave', 'blocked', 'doctor_inactive', 'too_far'] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];
export const unavailableReasonLabels: Record<UnavailableReason, string> = {
  past: 'Time has passed',
  day_off: 'Not a working day',
  closed: 'Clinic closed',
  leave: 'Doctor on leave',
  blocked: 'Blocked time',
  doctor_inactive: 'Doctor switched off',
  too_far: 'Too far ahead to book',
};

/** A day in a doctor's calendar: working, a day without sessions, closed for the clinic, or the doctor's leave. */
export const DAY_STATUSES = ['open', 'day_off', 'closed', 'leave', 'doctor_inactive'] as const;
export type DayStatus = (typeof DAY_STATUSES)[number];
export const dayStatusLabels: Record<DayStatus, string> = {
  open: 'Working day',
  day_off: 'Day off',
  closed: 'Clinic closed',
  leave: 'On leave',
  doctor_inactive: 'Doctor switched off',
};

/** The question both dashboards ask, word for word, before a booking is cancelled. */
export const CANCEL_BOOKING_QUESTION = 'Are you sure you want to cancel this booking?';

export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/** Languages the booking menus speak, in the order the keypad offers them (1, 2, 3). */
export const BOOKING_LANGUAGES = ['en', 'kn', 'hi'] as const;
export type BookingLanguage = (typeof BOOKING_LANGUAGES)[number];
export const bookingLanguageLabels: Record<BookingLanguage, string> = { en: 'English', kn: 'ಕನ್ನಡ', hi: 'हिंदी' };

/**
 * What happened to a booking confirmation on one channel. `accepted` means the provider took the
 * message for sending, never that it was delivered.
 */
export const CONFIRMATION_STATUSES = ['accepted', 'failed', 'skipped'] as const;
export type ConfirmationStatus = (typeof CONFIRMATION_STATUSES)[number];

/**
 * The SMS Kartha sends patients (sms_messages.kind). Only booking_confirmation is sent today; the reminder
 * and cancellation texts are drafts waiting for DLT approval (src/server/notify/sms-templates.ts).
 */
export const SMS_KINDS = ['booking_confirmation', 'booking_reminder', 'booking_cancellation'] as const;
export type SmsKind = (typeof SMS_KINDS)[number];

/** Who sent an SMS: Exotel, or the offline mock for local development (nothing is sent). */
export const SMS_PROVIDERS = ['exotel', 'mock'] as const;
export type SmsProvider = (typeof SMS_PROVIDERS)[number];

/**
 * Where one SMS is (sms_messages.status): `waiting` means a booking confirmation waits for Exotel to
 * confirm that the caller's call has ended (it is never sent before), `accepted` that the provider took
 * it, `delivered` that its delivery report said so, and `unconfirmed` that Exotel was asked but its answer
 * never came, couldn't be read or doesn't show whether it took the SMS (a 429, 503 or redirect, say): it
 * may have been sent, so it is never sent again, and only a delivery
 * report can still say what became of it. Mirrors the CHECK list in db/migrations/0009_sms_unconfirmed.sql.
 */
export const SMS_STATUSES = ['waiting', 'sending', 'retry', 'accepted', 'delivered', 'failed', 'unconfirmed'] as const;
export type SmsStatus = (typeof SMS_STATUSES)[number];

/**
 * Which check found, in Exotel's Call Details, that the call a confirmation waited for had ended
 * (sms_messages.call_end_via): the watch started by the read-back, the one started by the call flow's
 * call-end step, or the scheduled check. Mirrors the CHECK list in db/migrations/0007_sms_after_call.sql.
 */
export const CALL_END_CHECKS = ['read_back', 'call_end', 'scheduled'] as const;
export type CallEndCheck = (typeof CALL_END_CHECKS)[number];

/**
 * Why a booking's confirmation SMS failed (sms_messages.status `failed`), as the dashboards explain it.
 * smsFailure in src/server/booking/calendar.ts works it out from the message's SmsSid and reason code:
 * - `not_delivered`: Exotel took it (it has an SmsSid), then its delivery report said it didn't reach
 *   the phone;
 * - `refused`: Exotel refused it: a 4xx answer other than 429 (`http_400`, …), or `failed` or
 *   `failed_dnd` in its answer;
 * - `call_end_unverified`: never sent, because Exotel didn't confirm within 25 minutes of the booking that
 *   the call had ended;
 * - `booking_changed`: never sent, because the booking changed or was cancelled first;
 * - `not_sent`: never sent, because it never reached Exotel. Kartha couldn't connect (`no_connection`),
 *   stopped before asking (`send_error`, `out_of_time`), ran out of the 25 minutes before a retry
 *   (`retry_window_passed`), or booking SMS was switched off, for every clinic (`sms_switched_off`) or
 *   for this one (`clinic_sms_off`);
 * - `other`: a reason this version doesn't name, so the dashboards say only that it failed.
 * An SMS that Exotel may have taken is never `failed`: it is `unconfirmed`, with no failure.
 */
export const SMS_FAILURES = ['not_delivered', 'refused', 'call_end_unverified', 'booking_changed', 'not_sent', 'other'] as const;
export type SmsFailure = (typeof SMS_FAILURES)[number];

/**
 * A booking SMS that Kartha's next check will end, though it hasn't yet. The dashboards say what will
 * happen instead of showing the stored status as current:
 * - `past_send_by`: still `waiting` or `retry` after its send_by (25 minutes after the booking). It never
 *   reached Exotel and will never be sent: the next check of its call, sweep of retries or scheduled
 *   upkeep records it `failed` (`call_end_unverified` or `retry_window_passed`);
 * - `send_cut_off`: still `sending` more than 3 minutes after it was claimed, so the send was cut off.
 *   Exotel may have taken it, and it is never sent again: the scheduled check's upkeep records it
 *   `unconfirmed` (`send_interrupted`).
 */
export const SMS_STUCK_STATES = ['past_send_by', 'send_cut_off'] as const;
export type SmsStuckState = (typeof SMS_STUCK_STATES)[number];

/** Why a caller can't book at the moment. */
export const CALL_BLOCKS = ['phone_limit'] as const;
export type CallBlock = (typeof CALL_BLOCKS)[number];

/** Why a caller hears a keypad menu again: a key that isn't on it, or no key at all. */
export const CALL_RETRIES = ['wrong_key', 'no_key'] as const;
export type CallRetry = (typeof CALL_RETRIES)[number];

/** Size limits, enforced by the API (and mirrored in the UI for friendlier messages). */
export const limits = {
  knowledgeItemsPerBusiness: 60,
  knowledgeTitleChars: 120,
  knowledgeContentChars: 4000,
  /** Total approved text sent to the AI on every message. Keeps cost and latency bounded. */
  knowledgeApprovedTotalChars: 40000,
  customerMessageChars: 1000,
  /** After this many customer messages a conversation stops accepting new ones. */
  customerMessagesPerConversation: 40,
  greetingChars: 300,
  handoffMessageChars: 300,
  /** Keys 1-8 on the phone pick a doctor; 9 is reception. */
  doctorsPerBusiness: 8,
  doctorNameChars: 80,
  doctorSpecialtyChars: 80,
  patientNameChars: 100,
  appointmentNotesChars: 500,
  cancelReasonChars: 200,
  closureReasonChars: 200,
  deactivationReasonChars: 300,
  /** How many days ahead, counting today, a dashboard can book. The phone menu uses each clinic's own window. */
  dashboardBookingDays: 60,
  /** The most days one calendar request covers: a month view (six weeks), or a week of slots. */
  calendarSummaryDays: 42,
  calendarSlotDays: 7,
} as const;
