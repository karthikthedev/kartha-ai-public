/** Browser-side helper for calling the Kartha API (same origin; the session cookie is sent automatically). */
import type { AppointmentStatus, BookingChannel, DayStatus, SlotStatus, SmsFailure, SmsStatus, SmsStuckState, UnavailableReason } from '../../shared/domain';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields: Record<string, string>;
  /** Facts to act on, e.g. the bookings a change would affect. */
  readonly details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, fields: Record<string, string> = {}, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.details = details;
  }
}

export async function api<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network_error', 'Could not reach Kartha. Check your internet connection and try again.');
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const error = data?.error;
    throw new ApiError(res.status, error?.code ?? 'error', error?.message ?? `Request failed (${res.status}).`, error?.fields ?? {}, error?.details ?? {});
  }
  return data as T;
}

export const formatDateTime = (value: string | Date) =>
  new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));

/** "+919845012345" → "+91 98450 12345" (Indian mobiles); other numbers are shown as stored. */
export const formatPhone = (phone: string) => (/^\+91[6-9]\d{9}$/.test(phone) ? `+91 ${phone.slice(3, 8)} ${phone.slice(8)}` : phone);

// ---------- Response shapes ----------

export type Business = {
  id: string;
  name: string;
  category: string;
  city: string | null;
  timezone: string;
  publicKey: string;
  greeting: string | null;
  handoffMessage: string | null;
  chatEnabled: boolean;
  chatPath: string;
  contactPhone: string | null;
  contactEmail: string | null;
  /** Paused by Kartha: the dashboard can't be used until Kartha reactivates it. */
  deactivated: boolean;
  booking: BookingSettings;
  /** Its phone bookings get a confirmation SMS: Kartha's booking SMS is on, and switched on for this clinic. */
  confirmationSms: boolean;
};

export type BookingSettings = {
  enabled: boolean;
  exophone: string | null;
  receptionPhone: string | null;
  days: number;
  minNoticeMinutes: number;
  maxBookingsPerPhonePerDay: number;
};

export type Me = {
  user: { id: string; name: string; email: string; phone: string | null; phoneVerifiedAt: string | null; isAdmin: boolean };
  business: Business | null;
};

/** Which account recovery options the server has switched on (they need email or SMS configured). */
export type RecoveryOptions = { passwordReset: boolean; emailLookup: boolean };

export type WeeklyHours = { weekday: number; start: string; end: string }[];

export type Doctor = { id: string; name: string; specialty: string | null; menuKey: number; slotMinutes: number; active: boolean };
export type DoctorWithHours = Doctor & { hours: WeeklyHours; upcomingBookings: number };

export type Appointment = {
  id: string;
  doctorId: string;
  date: string;
  token: number;
  startsAt: string;
  endsAt: string;
  status: AppointmentStatus;
  patientName: string | null;
  phone: string | null;
  notes: string | null;
  channel: BookingChannel;
  language: string;
  smsStatus: string | null;
  createdAt: string;
  updatedAt: string;
  cancelledAt: string | null;
  cancelReason: string | null;
};
export type AppointmentWithDoctor = Appointment & { doctorName: string };

export type HistoryEntry = { event: 'created' | 'confirmed' | 'updated' | 'cancelled'; actor: 'caller' | 'clinic' | 'admin'; by: string; at: string; details: Record<string, unknown> | null };

/**
 * A booking's confirmation SMS (GET …/appointments/:id, `sms`; null when it has none). `provider` is
 * "mock" for the offline stand-in, which sends nothing. `failure` says why a `failed` SMS failed, and
 * `stuck` names one that Kartha's next check will end but hasn't yet (both in src/shared/domain.ts). `admin`
 * comes only to Kartha's admins: Exotel's SmsSid and codes, Kartha's reason code (`error`), the attempts,
 * when the next one is due, the send_by deadline and the call-end checks. A clinic gets none of them.
 */
export type BookingSms = {
  status: SmsStatus;
  provider: string;
  recordedAt: string | null;
  callEndedAt: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  failedAt: string | null;
  failure: SmsFailure | null;
  stuck: SmsStuckState | null;
  admin?: {
    smsSid: string | null;
    error: string | null;
    providerStatus: string | null;
    providerCode: number | null;
    attempts: number | null;
    nextAttemptAt: string | null;
    sendBy: string | null;
    callChecks: number | null;
    callStatus: string | null;
    callEndVia: string | null;
    callCheckError: string | null;
  };
};

export type CalendarSlot = {
  token: number;
  startsAt: string;
  endsAt: string;
  status: SlotStatus;
  reason: UnavailableReason | null;
  bookable: boolean;
  appointment: Appointment | null;
  cancelled: Appointment[];
};

type DayBase = {
  date: string;
  weekday: number;
  status: DayStatus;
  closure: { id: string; reason: string | null; scope: 'clinic' | 'doctor' } | null;
  hours: { start: string; end: string }[];
  blocks: { id: string; start: string; end: string; reason: string | null; scope: 'clinic' | 'doctor' }[];
  unmatched: Appointment[];
  counts: Record<SlotStatus, number>;
};
export type CalendarDay = DayBase & { slots: CalendarSlot[] };
export type CalendarDaySummary = DayBase & { slots: number };

export type Closure = { id: string; doctorId: string | null; doctorName: string | null; date: string; start: string | null; end: string | null; reason: string | null };

export type Overview = {
  today: string;
  hasDoctors: boolean;
  /** Whether callers who book by phone are sent a confirmation SMS (switched on by Kartha for every clinic). */
  confirmationSms: boolean;
  doctors: { doctor: Doctor; today: CalendarDaySummary }[];
  upcoming: AppointmentWithDoctor[];
  prebooked: AppointmentWithDoctor[];
};

export type ScheduleImpact = {
  saved: boolean;
  conflicts: { appointment: Appointment; newTime: { startsAt: string; endsAt: string } | null }[];
  days: { weekday: number; tokensBefore: number; tokensAfter: number }[];
};
