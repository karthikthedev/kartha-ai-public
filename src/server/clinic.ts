/**
 * The clinic dashboard's API: overview, doctors and their weekly hours, closures and blocked times,
 * calendars and bookings. Each handler acts on `scope.businessId` only: the clinic of the signed-in
 * owner (/api/…), or the clinic a Kartha admin opened (/api/admin/clinics/:businessId/…), see
 * scope.ts. Both dashboards therefore share every query and rule with each other and, through
 * bookSlot(), with the phone menu.
 */
import { z } from 'zod';
import { limits } from '../shared/domain.ts';
import { daysBetween, isDate } from '../shared/dates.ts';
import { getBookingBusiness, getDoctor, listDoctors, type BookingBusiness, type Doctor } from './booking/book.ts';
import { appointmentDetail, calendarDays, clinicOverview, listAppointments, summarise, toAppointmentDto, toDoctorDto } from './booking/calendar.ts';
import {
  addClosure,
  addDoctor,
  bookFromDashboard,
  cancelBooking,
  confirmPrebooking,
  hoursProblems,
  listClosures,
  removeClosure,
  replaceSchedule,
  updateBookingDetails,
  updateDoctor,
  weeklyHours,
} from './booking/manage.ts';
import { clinicGetsConfirmationSms } from './booking/confirm.ts';
import { localDate } from './booking/slots.ts';
import { optionalText } from './business.ts';
import type { RequestContext } from './context.ts';
import { HttpError, json, parseId, readJson, type RouteParams } from './http.ts';
import { loggableError } from './log.ts';
import { normalisePhone } from './phone.ts';
import type { Scope } from './scope.ts';

// ---------- Input ----------

export const dateSchema = z.string().trim().refine(isDate, 'Use a date like 2026-10-20.');
const timeSchema = z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a 24-hour time like 09:30.');

/** A patient's number: Indian numbers in any common form, other countries with +. Blank means none. */
const patientPhone = z
  .string()
  .trim()
  .max(30)
  .transform((value, ctx) => {
    if (value === '') return null;
    const phone = normalisePhone(value);
    if (!phone) {
      ctx.addIssue({ code: 'custom', message: 'Enter a valid phone number, for example 98450 12345.' });
      return z.NEVER;
    }
    return phone;
  })
  .nullable()
  .optional();

const doctorName = z.string().trim().min(1, 'Enter the doctor’s name.').max(limits.doctorNameChars);
const menuKey = z.int('Choose a key from 1 to 8.').min(1, 'Choose a key from 1 to 8.').max(8, 'Choose a key from 1 to 8 (9 is the reception).');
const slotMinutes = z.int('Choose a slot length in minutes.').min(5, 'Slots are at least 5 minutes.').max(120, 'Slots are at most 120 minutes.');

const addDoctorSchema = z.object({
  name: doctorName,
  specialty: optionalText(limits.doctorSpecialtyChars),
  menuKey: menuKey.nullable().optional(),
  slotMinutes: slotMinutes.default(15),
});

const updateDoctorSchema = z
  .object({
    name: doctorName.optional(),
    specialty: optionalText(limits.doctorSpecialtyChars),
    menuKey: menuKey.optional(),
    slotMinutes: slotMinutes.optional(),
    active: z.boolean().optional(),
    acknowledgeBookings: z.boolean().default(false),
  })
  .refine((v) => Object.keys(v).some((k) => k !== 'acknowledgeBookings'), 'Nothing to update.');

const scheduleSchema = z
  .object({
    hours: z.array(z.object({ weekday: z.int().min(0).max(6), start: timeSchema, end: timeSchema })).max(42, 'Use at most 6 sessions a day.'),
    slotMinutes,
    preview: z.boolean().default(false),
  })
  .superRefine((value, ctx) => {
    for (const problem of hoursProblems(value.hours)) ctx.addIssue({ code: 'custom', path: ['hours'], message: problem });
  });

const closureSchema = z
  .object({
    doctorId: z.uuid().nullable().default(null),
    date: dateSchema,
    start: timeSchema.nullable().default(null),
    end: timeSchema.nullable().default(null),
    reason: optionalText(limits.closureReasonChars),
    acknowledgeBookings: z.boolean().default(false),
  })
  .refine((v) => (v.start === null) === (v.end === null), { path: ['end'], message: 'Give both a start and an end time, or neither for the whole day.' })
  .refine((v) => v.start === null || v.end === null || v.end > v.start, { path: ['end'], message: 'The end must be after the start.' });

const bookingSchema = z.object({
  doctorId: z.uuid('Choose a doctor.'),
  date: dateSchema,
  token: z.int().min(1).max(500),
  status: z.enum(['booked', 'prebooked']),
  patientName: optionalText(limits.patientNameChars),
  phone: patientPhone,
  notes: optionalText(limits.appointmentNotesChars),
});

const bookingUpdateSchema = z
  .object({ patientName: optionalText(limits.patientNameChars), phone: patientPhone, notes: optionalText(limits.appointmentNotesChars) })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update.');

const cancelSchema = z.object({ reason: optionalText(limits.cancelReasonChars) });

// ---------- Helpers ----------

async function clinicOf(ctx: RequestContext, scope: Scope): Promise<BookingBusiness> {
  const business = await getBookingBusiness(ctx.deps.db, scope.businessId);
  if (!business) throw new HttpError(404, 'not_found', 'Clinic not found.');
  return business;
}

async function doctorOf(ctx: RequestContext, scope: Scope, id: string | undefined): Promise<Doctor> {
  const doctor = await getDoctor(ctx.deps.db, scope.businessId, parseId(id, 'Doctor'));
  if (!doctor) throw new HttpError(404, 'not_found', 'Doctor not found.');
  return doctor;
}

/** `from` and `to` from the query string, at most `maxDays` apart; both default to today. */
function dateRange(ctx: RequestContext, today: string, maxDays: number): { from: string; to: string } {
  const from = ctx.url.searchParams.get('from') ?? today;
  const to = ctx.url.searchParams.get('to') ?? from;
  if (!isDate(from) || !isDate(to)) throw new HttpError(400, 'invalid_request', 'Use dates like 2026-10-20.');
  if (to < from || daysBetween(from, to) >= maxDays) throw new HttpError(400, 'invalid_request', `Ask for at most ${maxDays} days at a time.`);
  return { from, to };
}

// ---------- Overview and doctors ----------

/**
 * GET …/overview: today for each doctor, the next bookings and the pre-bookings to confirm, and whether
 * phone bookings get a confirmation SMS: Kartha's own switch and settings (never the local mock, which sends
 * nothing) and this clinic's switch, which a Kartha admin sets. If the clinic's switch can't be read, it
 * says off, which is what happens then: no SMS can be recorded or sent.
 */
export async function overview(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const business = await clinicOf(ctx, scope);
  const doctors = await listDoctors(ctx.deps.db, scope.businessId, { includeInactive: true });
  return json({
    ...(await clinicOverview(ctx.deps.db, { business, doctors, now: ctx.deps.now() })),
    hasDoctors: doctors.length > 0,
    confirmationSms: await clinicGetsConfirmationSms(ctx.deps, scope.businessId).catch((error) => {
      console.error(`[clinic] ${ctx.requestId} whether this clinic has booking SMS switched on couldn't be read:`, loggableError(error));
      return false;
    }),
  });
}

/** GET …/doctors: every doctor with their weekly hours and upcoming bookings, and the clinic's closures. */
export async function doctorsList(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const { db } = ctx.deps;
  const business = await clinicOf(ctx, scope);
  const now = ctx.deps.now();
  const today = localDate(now, business.timezone);
  const doctors = await listDoctors(db, scope.businessId, { includeInactive: true });
  const hours = await weeklyHours(db, scope.businessId);
  const upcoming = await db.query<{ doctor_id: string; n: number }>(
    `SELECT doctor_id, count(*)::int AS n FROM appointments
      WHERE business_id = $1 AND status IN ('prebooked', 'booked', 'arrived') AND ends_at > $2 GROUP BY doctor_id`,
    [scope.businessId, now],
  );
  const counts = new Map(upcoming.rows.map((r) => [r.doctor_id, r.n]));
  return json({
    today,
    timezone: business.timezone,
    doctors: doctors.map((d) => ({ ...toDoctorDto(d), hours: hours.get(d.id) ?? [], upcomingBookings: counts.get(d.id) ?? 0 })),
    closures: await listClosures(db, scope.businessId, today),
  });
}

/** POST …/doctors */
export async function createDoctor(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const body = await readJson(ctx.req, addDoctorSchema);
  const doctor = await ctx.deps.db.transaction((tx) =>
    addDoctor(tx, scope, { name: body.name, specialty: body.specialty ?? null, menuKey: body.menuKey ?? null, slotMinutes: body.slotMinutes }, ctx.deps.now()),
  );
  return json({ doctor: { ...toDoctorDto(doctor), hours: [], upcomingBookings: 0 } }, { status: 201 });
}

/** PATCH …/doctors/:id */
export async function changeDoctor(ctx: RequestContext, params: RouteParams, scope: Scope): Promise<Response> {
  const id = parseId(params.id, 'Doctor');
  const { acknowledgeBookings, ...changes } = await readJson(ctx.req, updateDoctorSchema);
  const business = await clinicOf(ctx, scope);
  const doctor = await ctx.deps.db.transaction((tx) => updateDoctor(tx, scope, business, id, changes, { acknowledgeBookings }, ctx.deps.now()));
  return json({ doctor: toDoctorDto(doctor) });
}

/**
 * PUT …/doctors/:id/schedule: replaces the weekly hours and slot length. Refused (409
 * schedule_conflict) while that would move an upcoming booking. With `preview`, only says what would
 * change and which bookings it would move.
 */
export async function changeSchedule(ctx: RequestContext, params: RouteParams, scope: Scope): Promise<Response> {
  const id = parseId(params.id, 'Doctor');
  const body = await readJson(ctx.req, scheduleSchema);
  const business = await clinicOf(ctx, scope);
  const impact = await ctx.deps.db.transaction((tx) => replaceSchedule(tx, scope, business, id, { hours: body.hours, slotMinutes: body.slotMinutes }, { preview: body.preview }, ctx.deps.now()));
  return json({ saved: !body.preview, ...impact });
}

// ---------- Calendars ----------

/** GET …/doctors/:id/calendar?from&to: a summary of each day (month and week views), up to six weeks. */
export async function doctorCalendar(ctx: RequestContext, params: RouteParams, scope: Scope): Promise<Response> {
  const business = await clinicOf(ctx, scope);
  const doctor = await doctorOf(ctx, scope, params.id);
  const now = ctx.deps.now();
  const today = localDate(now, business.timezone);
  const { from, to } = dateRange(ctx, today, limits.calendarSummaryDays);
  const days = await calendarDays(ctx.deps.db, { business, doctor, from, to, now });
  return json({ today, timezone: business.timezone, doctor: toDoctorDto(doctor), days: days.map(summarise) });
}

/** GET …/doctors/:id/slots?from&to: every slot of each day with its status (day view), up to a week. */
export async function doctorSlots(ctx: RequestContext, params: RouteParams, scope: Scope): Promise<Response> {
  const business = await clinicOf(ctx, scope);
  const doctor = await doctorOf(ctx, scope, params.id);
  const now = ctx.deps.now();
  const today = localDate(now, business.timezone);
  const { from, to } = dateRange(ctx, today, limits.calendarSlotDays);
  return json({ today, timezone: business.timezone, doctor: toDoctorDto(doctor), days: await calendarDays(ctx.deps.db, { business, doctor, from, to, now }) });
}

// ---------- Closures ----------

/** GET …/closures: closed days, leave and blocked times from today on. */
export async function closuresList(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const business = await clinicOf(ctx, scope);
  const today = localDate(ctx.deps.now(), business.timezone);
  return json({ today, closures: await listClosures(ctx.deps.db, scope.businessId, today) });
}

/** POST …/closures */
export async function createClosure(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const body = await readJson(ctx.req, closureSchema);
  const business = await clinicOf(ctx, scope);
  const result = await ctx.deps.db.transaction((tx) => addClosure(tx, scope, business, { ...body, reason: body.reason ?? null }, ctx.deps.now()));
  return json(result, { status: 201 });
}

/** DELETE …/closures/:id */
export async function deleteClosure(ctx: RequestContext, params: RouteParams, scope: Scope): Promise<Response> {
  const id = parseId(params.id, 'Closure');
  const business = await clinicOf(ctx, scope);
  await ctx.deps.db.transaction((tx) => removeClosure(tx, scope, business, id, ctx.deps.now()));
  return json({ ok: true });
}

// ---------- Bookings ----------

/** GET …/appointments?from&to&doctorId&show=live|cancelled|all: the bookings list, up to two months. */
export async function appointmentsList(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const business = await clinicOf(ctx, scope);
  const today = localDate(ctx.deps.now(), business.timezone);
  const { from, to } = dateRange(ctx, today, limits.dashboardBookingDays + 2);
  const doctorParam = ctx.url.searchParams.get('doctorId');
  const doctorId = doctorParam ? (await doctorOf(ctx, scope, doctorParam)).id : null;
  const show = z.enum(['live', 'cancelled', 'all']).catch('live').parse(ctx.url.searchParams.get('show') ?? 'live');
  return json({ today, appointments: await listAppointments(ctx.deps.db, scope.businessId, { from, to, doctorId, show }) });
}

/** POST …/appointments: books or pre-books a slot (status `booked` or `prebooked`). */
export async function createAppointment(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const body = await readJson(ctx.req, bookingSchema);
  const business = await clinicOf(ctx, scope);
  const appointment = await ctx.deps.db.transaction((tx) =>
    bookFromDashboard(
      tx,
      scope,
      business,
      { doctorId: body.doctorId, date: body.date, token: body.token, status: body.status, patientName: body.patientName ?? null, phone: body.phone ?? null, notes: body.notes ?? null },
      ctx.deps.now(),
    ),
  );
  return json({ appointment: toAppointmentDto(appointment) }, { status: 201 });
}

/** GET …/appointments/:id: the booking, its history and its confirmation SMS. */
export async function appointmentGet(ctx: RequestContext, params: RouteParams, scope: Scope): Promise<Response> {
  const detail = await appointmentDetail(ctx.deps.db, scope.businessId, parseId(params.id, 'Booking'), scope.actor, ctx.deps.now());
  if (!detail) throw new HttpError(404, 'not_found', 'Booking not found.');
  return json(detail);
}

/** PATCH …/appointments/:id: the patient's name, number and notes. */
export async function appointmentUpdate(ctx: RequestContext, params: RouteParams, scope: Scope): Promise<Response> {
  const id = parseId(params.id, 'Booking');
  const body = await readJson(ctx.req, bookingUpdateSchema);
  const appointment = await ctx.deps.db.transaction((tx) => updateBookingDetails(tx, scope, id, body, ctx.deps.now()));
  return json({ appointment: toAppointmentDto(appointment) });
}

/** POST …/appointments/:id/confirm: a pre-booking becomes a booking. */
export async function appointmentConfirm(ctx: RequestContext, params: RouteParams, scope: Scope): Promise<Response> {
  const id = parseId(params.id, 'Booking');
  const appointment = await ctx.deps.db.transaction((tx) => confirmPrebooking(tx, scope, id, ctx.deps.now()));
  return json({ appointment: toAppointmentDto(appointment) });
}

/** POST …/appointments/:id/cancel: cancels it (kept, with who, when and why), freeing the token. */
export async function appointmentCancel(ctx: RequestContext, params: RouteParams, scope: Scope): Promise<Response> {
  const id = parseId(params.id, 'Booking');
  const body = await readJson(ctx.req, cancelSchema);
  const appointment = await ctx.deps.db.transaction((tx) => cancelBooking(tx, scope, id, body.reason ?? null, ctx.deps.now()));
  return json({ appointment: toAppointmentDto(appointment) });
}

/**
 * The clinic routes, as [method, path after /api, handler]. app.ts registers each one twice: for the
 * clinic's own users at /api<path>, and for Kartha admins at /api/admin/clinics/:businessId<path>.
 */
export const CLINIC_ROUTES: [method: string, path: string, handler: (ctx: RequestContext, params: RouteParams, scope: Scope) => Promise<Response>][] = [
  ['GET', '/overview', overview],
  ['GET', '/doctors', doctorsList],
  ['POST', '/doctors', createDoctor],
  ['PATCH', '/doctors/:id', changeDoctor],
  ['PUT', '/doctors/:id/schedule', changeSchedule],
  ['GET', '/doctors/:id/calendar', doctorCalendar],
  ['GET', '/doctors/:id/slots', doctorSlots],
  ['GET', '/closures', closuresList],
  ['POST', '/closures', createClosure],
  ['DELETE', '/closures/:id', deleteClosure],
  ['GET', '/appointments', appointmentsList],
  ['POST', '/appointments', createAppointment],
  ['GET', '/appointments/:id', appointmentGet],
  ['PATCH', '/appointments/:id', appointmentUpdate],
  ['POST', '/appointments/:id/confirm', appointmentConfirm],
  ['POST', '/appointments/:id/cancel', appointmentCancel],
];
