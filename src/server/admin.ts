/**
 * Kartha's admin dashboard API (/api/admin/…): every clinic, its details and access, invitations for
 * its owners, and its activity. Every route starts with requireAdmin (directly, or through forAdmin for
 * routes about one clinic), so a clinic user or a visitor is refused here whatever the page shows.
 * The clinic's doctors, calendars and bookings are the clinic dashboard's own handlers, mounted under
 * /api/admin/clinics/:businessId (see clinic.ts and app.ts).
 */
import { z } from 'zod';
import { limits, type AppointmentActor } from '../shared/domain.ts';
import { createInvite, revokeInvite, toInviteDto, type InviteRow } from './account/invites.ts';
import { recordAudit } from './audit.ts';
import { ADMIN_SESSION_HOURS, emailSchema, requireAdmin } from './auth.ts';
import { bookingSmsService } from './booking/confirm.ts';
import {
  businessFields,
  contactEmailSchema,
  contactPhoneSchema,
  getBusiness,
  optionalText,
  updateBusinessColumns,
  type BusinessRow,
} from './business.ts';
import type { RequestContext } from './context.ts';
import { isPgError, maybeOne, one, pgErrorCodes } from './db/client.ts';
import { HttpError, json, parseId, readJson, type RouteParams } from './http.ts';
import { accountEmails } from './notify/messages.ts';
import { normalisePhone } from './phone.ts';
import type { Scope } from './scope.ts';
import { randomToken } from './security.ts';

type ClinicRow = BusinessRow & { active_doctors: number; total_doctors: number; owners: number; upcoming_bookings: number; pending_invites: number };

function toClinicDto(c: ClinicRow) {
  return {
    id: c.id,
    name: c.name,
    category: c.category,
    city: c.city,
    timezone: c.timezone,
    contactPhone: c.contact_phone,
    contactEmail: c.contact_email,
    createdAt: c.created_at,
    deactivatedAt: c.deactivated_at,
    deactivationReason: c.deactivation_reason,
    booking: {
      enabled: c.booking_enabled,
      exophone: c.exophone,
      receptionPhone: c.reception_phone,
      days: c.booking_days,
      minNoticeMinutes: c.min_notice_minutes,
      maxBookingsPerPhonePerDay: c.max_bookings_per_phone_per_day,
    },
    chatEnabled: c.chat_enabled,
    /** This clinic's own booking SMS switch (0010; off until an admin switches it on). Absent column: off. */
    bookingSmsEnabled: c.booking_sms_enabled === true,
    doctors: { active: c.active_doctors, total: c.total_doctors },
    owners: c.owners,
    upcomingBookings: c.upcoming_bookings,
    pendingInvites: c.pending_invites,
  };
}

const CLINIC_QUERY = `
  SELECT b.*,
         (SELECT count(*)::int FROM doctors d WHERE d.business_id = b.id AND d.active) AS active_doctors,
         (SELECT count(*)::int FROM doctors d WHERE d.business_id = b.id) AS total_doctors,
         (SELECT count(*)::int FROM memberships m WHERE m.business_id = b.id) AS owners,
         (SELECT count(*)::int FROM appointments a
           WHERE a.business_id = b.id AND a.status IN ('prebooked', 'booked', 'arrived') AND a.ends_at > $1) AS upcoming_bookings,
         (SELECT count(*)::int FROM clinic_invites i
           WHERE i.business_id = b.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > $1) AS pending_invites
    FROM businesses b`;

async function clinicById(ctx: RequestContext, businessId: string): Promise<ClinicRow> {
  const row = maybeOne(await ctx.deps.db.query<ClinicRow>(`${CLINIC_QUERY} WHERE b.id = $2`, [ctx.deps.now(), businessId]));
  if (!row) throw new HttpError(404, 'not_found', 'Clinic not found.');
  return row;
}

/** An Indian number in +91 form, as Exotel needs for the ExoPhone and the reception number. Blank clears it. */
const indianNumber = z
  .string()
  .trim()
  .max(30)
  .transform((value, ctx) => {
    if (value === '') return null;
    const phone = normalisePhone(value);
    if (!phone || !/^\+91\d{10}$/.test(phone)) {
      ctx.addIssue({ code: 'custom', message: 'Enter an Indian number, for example 080 4700 0000 or 98450 12345.' });
      return z.NEVER;
    }
    return phone;
  })
  .nullable()
  .optional();

const createClinicSchema = z.object({
  name: businessFields.name,
  city: businessFields.city,
  timezone: businessFields.timezone.default('Asia/Kolkata'),
  contactPhone: contactPhoneSchema,
  contactEmail: contactEmailSchema,
});

const updateClinicSchema = z
  .object({
    name: businessFields.name,
    city: businessFields.city,
    timezone: businessFields.timezone,
    contactPhone: contactPhoneSchema,
    contactEmail: contactEmailSchema,
    bookingEnabled: z.boolean(),
    exophone: indianNumber,
    receptionPhone: indianNumber,
    bookingDays: z.int().min(1, 'From 1 to 14 days.').max(14, 'From 1 to 14 days.'),
    minNoticeMinutes: z.int().min(0, 'From 0 to 240 minutes.').max(240, 'From 0 to 240 minutes.'),
    maxBookingsPerPhonePerDay: z.int().min(1, 'From 1 to 10.').max(10, 'From 1 to 10.'),
  })
  .partial();

// ---------- Handlers ----------

/** GET /api/admin/session: the signed-in admin, and when they must sign in again. */
export async function adminSession(ctx: RequestContext): Promise<Response> {
  const admin = await requireAdmin(ctx);
  return json({
    user: { id: admin.userId, name: admin.name, email: admin.email },
    signInAgainAt: new Date(admin.sessionCreatedAt.getTime() + ADMIN_SESSION_HOURS * 3_600_000),
  });
}

/** GET /api/admin/clinics?q=: every clinic, active ones first, with their doctors and bookings counted. */
export async function listClinics(ctx: RequestContext): Promise<Response> {
  await requireAdmin(ctx);
  const search = (ctx.url.searchParams.get('q') ?? '').trim().slice(0, 100);
  const rows = await ctx.deps.db.query<ClinicRow>(
    `${CLINIC_QUERY}
      WHERE $2 = '' OR b.name ILIKE '%' || $2 || '%' OR b.city ILIKE '%' || $2 || '%' OR b.contact_email ILIKE '%' || $2 || '%'
      ORDER BY b.deactivated_at IS NOT NULL, lower(b.name)
      LIMIT 500`,
    [ctx.deps.now(), search.replace(/[\\%_]/g, (c) => `\\${c}`)],
  );
  return json({ clinics: rows.rows.map(toClinicDto) });
}

/** POST /api/admin/clinics: a new clinic. Its owner gets an account through an invitation. */
export async function createClinic(ctx: RequestContext): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const body = await readJson(ctx.req, createClinicSchema);
  const now = ctx.deps.now();
  const id = await ctx.deps.db.transaction(async (tx) => {
    const row = one(
      await tx.query<{ id: string }>(
        `INSERT INTO businesses (name, category, city, timezone, public_key, contact_phone, contact_email, created_at, updated_at)
         VALUES ($1, 'clinic', $2, $3, $4, $5, $6, $7, $7) RETURNING id`,
        [body.name, body.city ?? null, body.timezone, randomToken(18), body.contactPhone ?? null, body.contactEmail ?? null, now],
      ),
    );
    await recordAudit(tx, { businessId: row.id, actor: 'admin', userId: admin.userId }, 'clinic_created', now, { name: body.name });
    return row.id;
  });
  return json({ clinic: toClinicDto(await clinicById(ctx, id)) }, { status: 201 });
}

/**
 * GET /api/admin/clinics/:businessId: the clinic, its owner accounts and its invitations, and Kartha's own
 * booking SMS switch (bookingSmsService), which the clinic's own SMS switch depends on.
 */
export async function getClinic(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const now = ctx.deps.now();
  const owners = await ctx.deps.db.query<{ name: string; email: string; created_at: Date; last_login_at: Date | null }>(
    `SELECT u.name, u.email, u.created_at, u.last_login_at FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.business_id = $1 ORDER BY u.created_at`,
    [scope.businessId],
  );
  const invites = await ctx.deps.db.query<InviteRow>(
    `SELECT id, business_id, email, created_at, expires_at, accepted_at, revoked_at FROM clinic_invites WHERE business_id = $1 ORDER BY created_at DESC LIMIT 20`,
    [scope.businessId],
  );
  return json({
    clinic: toClinicDto(await clinicById(ctx, scope.businessId)),
    owners: owners.rows.map((o) => ({ name: o.name, email: o.email, createdAt: o.created_at, lastLoginAt: o.last_login_at })),
    invites: invites.rows.map((i) => toInviteDto(i, now)),
    bookingSmsService: bookingSmsService(ctx.deps),
  });
}

/** PATCH /api/admin/clinics/:businessId: details, contact and phone-booking settings. */
export async function updateClinic(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const body = await readJson(ctx.req, updateClinicSchema);
  await ctx.deps.db.transaction((tx) => updateBusinessColumns(tx, scope, body, ctx.deps.now()));
  return json({ clinic: toClinicDto(await clinicById(ctx, scope.businessId)) });
}

/**
 * POST /api/admin/clinics/:businessId/deactivate: pauses the clinic. Its users are refused on every
 * request from now on (even with a session), its phone menu and chat stop answering, and nothing is
 * deleted. Different from cancelling a booking: bookings stay exactly as they are.
 */
export async function deactivateClinic(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const body = await readJson(ctx.req, z.object({ reason: optionalText(limits.deactivationReasonChars) }));
  const now = ctx.deps.now();
  await ctx.deps.db.transaction(async (tx) => {
    const changed = await tx.query(`UPDATE businesses SET deactivated_at = $2, deactivation_reason = $3, updated_at = $2 WHERE id = $1 AND deactivated_at IS NULL`, [
      scope.businessId,
      now,
      body.reason ?? null,
    ]);
    if (!changed.rowCount) throw new HttpError(409, 'already_deactivated', 'This clinic is already deactivated.');
    await recordAudit(tx, scope, 'clinic_deactivated', now, { reason: body.reason ?? null });
  });
  return json({ clinic: toClinicDto(await clinicById(ctx, scope.businessId)) });
}

/** What a database without db/migrations/0010_booking_sms_per_clinic.sql answers the booking SMS switch. */
export const CLINIC_SMS_SWITCH_NOT_MIGRATED = 'This database has no booking SMS switch for each clinic yet: apply db/migrations/0010_booking_sms_per_clinic.sql first.';

/**
 * PUT /api/admin/clinics/:businessId/booking-sms, body { enabled: true | false } (any other field is
 * ignored, as everywhere: the clinic is always the one in the URL): switches booking confirmation SMS on
 * or off for this clinic (businesses.booking_sms_enabled; off for every clinic until an admin switches it
 * on). Only a Kartha admin can: the clinic's dashboard shows the outcome, never the switch. SMS goes only
 * while Kartha's own switch (BOOKING_SMS_ENABLED) is on as well. Off takes effect at once: the clinic's new
 * phone bookings get no confirmation, and one already waiting is never sent. It ends failed with
 * clinic_sms_off at the moment it would have gone, or, if that moment never comes inside its send window,
 * with the usual call_end_unverified or retry_window_passed. An SMS already sent or whose outcome is
 * unknown stays as it is. A change is recorded in the clinic's activity; the value it already has changes
 * nothing.
 */
export async function setBookingSms(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const body = await readJson(ctx.req, z.object({ enabled: z.boolean() }));
  const now = ctx.deps.now();
  try {
    await ctx.deps.db.transaction(async (tx) => {
      const changed = await tx.query(`UPDATE businesses SET booking_sms_enabled = $2, updated_at = $3 WHERE id = $1 AND booking_sms_enabled <> $2`, [
        scope.businessId,
        body.enabled,
        now,
      ]);
      if (changed.rowCount) await recordAudit(tx, scope, body.enabled ? 'booking_sms_switched_on' : 'booking_sms_switched_off', now);
    });
  } catch (error) {
    if (isPgError(error, pgErrorCodes.undefinedColumn)) throw new HttpError(503, 'not_migrated', CLINIC_SMS_SWITCH_NOT_MIGRATED);
    throw error;
  }
  return json({ clinic: toClinicDto(await clinicById(ctx, scope.businessId)) });
}

/** POST /api/admin/clinics/:businessId/reactivate: restores access; every record is as it was. */
export async function reactivateClinic(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const now = ctx.deps.now();
  await ctx.deps.db.transaction(async (tx) => {
    const changed = await tx.query(`UPDATE businesses SET deactivated_at = NULL, deactivation_reason = NULL, updated_at = $2 WHERE id = $1 AND deactivated_at IS NOT NULL`, [
      scope.businessId,
      now,
    ]);
    if (!changed.rowCount) throw new HttpError(409, 'not_deactivated', 'This clinic is already active.');
    await recordAudit(tx, scope, 'clinic_reactivated', now);
  });
  return json({ clinic: toClinicDto(await clinicById(ctx, scope.businessId)) });
}

/**
 * POST /api/admin/clinics/:businessId/invites: a single-use link with which the clinic's owner sets up
 * their account. The token is returned once, for the admin to send; when email is configured it is also
 * handed to the email provider after the response (nothing says it was delivered).
 */
export async function inviteOwner(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const body = await readJson(ctx.req, z.object({ email: emailSchema }));
  const now = ctx.deps.now();
  const { invite, token } = await ctx.deps.db.transaction(async (tx) => {
    const created = await createInvite(tx, { businessId: scope.businessId, email: body.email, createdBy: scope.userId, now });
    await recordAudit(tx, scope, 'invite_created', now, { inviteId: created.invite.id, email: body.email });
    return created;
  });
  const sender = ctx.deps.notify.email;
  const appUrl = ctx.deps.config.notify.email?.appUrl;
  if (sender && appUrl) {
    const clinic = await getBusiness(ctx.deps.db, scope.businessId);
    const message = accountEmails.clinicInvite(clinic.name, `${appUrl}/app/accept-invite#token=${token}`, invite.expires_at);
    ctx.defer(async () => {
      const accepted = await sender.send({ to: body.email, ...message });
      if (!accepted.ok) console.error(`[admin] ${ctx.requestId} an invitation email was not accepted by the provider (${accepted.reason})`);
    });
  }
  return json({ invite: toInviteDto(invite, now), token, emailRequested: Boolean(sender && appUrl) }, { status: 201 });
}

/** POST /api/admin/clinics/:businessId/invites/:inviteId/revoke */
export async function withdrawInvite(ctx: RequestContext, params: RouteParams, scope: Scope): Promise<Response> {
  const inviteId = parseId(params.inviteId, 'Invitation');
  const now = ctx.deps.now();
  const invite = await ctx.deps.db.transaction(async (tx) => {
    const row = await revokeInvite(tx, scope.businessId, inviteId, now);
    await recordAudit(tx, scope, 'invite_revoked', now, { inviteId });
    return row;
  });
  return json({ invite: toInviteDto(invite, now) });
}

/**
 * GET /api/admin/clinics/:businessId/activity: the newest changes to the clinic's setup and its bookings,
 * with who made each one. Bookings are described by doctor, date and token, never by patient details.
 */
export async function clinicActivity(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const rows = await ctx.deps.db.query<{
    kind: 'setup' | 'booking';
    action: string;
    actor: AppointmentActor;
    created_at: Date;
    details: Record<string, unknown> | null;
    name: string | null;
    email: string | null;
  }>(
    `SELECT * FROM (
       SELECT 'setup' AS kind, a.action, a.actor, a.created_at, a.details, u.name, u.email
         FROM audit_events a LEFT JOIN users u ON u.id = a.actor_user_id WHERE a.business_id = $1
       UNION ALL
       SELECT 'booking', e.event, e.actor, e.created_at,
              coalesce(e.details, '{}'::jsonb) || jsonb_build_object('appointmentId', ap.id, 'date', ap.appt_date::text, 'token', ap.token, 'doctor', d.name),
              u.name, u.email
         FROM appointment_events e
         JOIN appointments ap ON ap.business_id = e.business_id AND ap.id = e.appointment_id
         JOIN doctors d ON d.business_id = ap.business_id AND d.id = ap.doctor_id
         LEFT JOIN users u ON u.id = e.actor_user_id
        WHERE e.business_id = $1
     ) activity
     ORDER BY created_at DESC
     LIMIT 200`,
    [scope.businessId],
  );
  return json({
    events: rows.rows.map((r) => ({
      kind: r.kind,
      action: r.action,
      actor: r.actor,
      by: r.actor === 'caller' ? 'Caller (phone menu)' : `${r.name ?? 'A former user'}${r.email ? ` (${r.email})` : ''}`,
      at: r.created_at,
      details: r.details,
    })),
  });
}
