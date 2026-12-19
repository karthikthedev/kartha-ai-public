import { z } from 'zod';
import { BUSINESS_CATEGORIES, limits, type BusinessCategory } from '../shared/domain.ts';
import { recordAudit } from './audit.ts';
import { emailSchema, getOwner, requireBusinessOwner, requireOwner } from './auth.ts';
import { bookingSmsReachesPatients } from './booking/confirm.ts';
import { assertNoUpcomingBookings } from './booking/manage.ts';
import type { AppDeps, RequestContext } from './context.ts';
import { isPgError, maybeOne, one, pgErrorCodes, type Queryable } from './db/client.ts';
import { HttpError, json, readJson } from './http.ts';
import { normalisePhone } from './phone.ts';
import type { Scope } from './scope.ts';
import { randomToken } from './security.ts';

export type BusinessRow = {
  id: string;
  name: string;
  category: BusinessCategory;
  city: string | null;
  timezone: string;
  public_key: string;
  greeting: string | null;
  handoff_message: string | null;
  chat_enabled: boolean;
  created_at: Date;
  updated_at: Date;
  booking_enabled: boolean;
  booking_days: number;
  min_notice_minutes: number;
  max_bookings_per_phone_per_day: number;
  exophone: string | null;
  reception_phone: string | null;
  contact_phone: string | null;
  contact_email: string | null;
  deactivated_at: Date | null;
  deactivation_reason: string | null;
  /** Booking SMS switched on for this clinic by a Kartha admin (0010); absent on a database without 0010. */
  booking_sms_enabled?: boolean;
};

export function toBusinessDto(b: BusinessRow, deps: Pick<AppDeps, 'notify'>) {
  return {
    id: b.id,
    name: b.name,
    category: b.category,
    city: b.city,
    timezone: b.timezone,
    publicKey: b.public_key,
    greeting: b.greeting,
    handoffMessage: b.handoff_message,
    chatEnabled: b.chat_enabled,
    chatPath: `/chat?b=${encodeURIComponent(b.public_key)}`,
    contactPhone: b.contact_phone,
    contactEmail: b.contact_email,
    /** Paused by a Kartha admin. The reason is for Kartha only. */
    deactivated: b.deactivated_at !== null,
    booking: {
      enabled: b.booking_enabled,
      exophone: b.exophone,
      receptionPhone: b.reception_phone,
      days: b.booking_days,
      minNoticeMinutes: b.min_notice_minutes,
      maxBookingsPerPhonePerDay: b.max_bookings_per_phone_per_day,
    },
    /**
     * Whether its phone bookings get a confirmation SMS: booking SMS really reaches patients (Kartha's own
     * switch, never the local mock) and a Kartha admin has switched it on for this clinic.
     */
    confirmationSms: bookingSmsReachesPatients(deps) && b.booking_sms_enabled === true,
    createdAt: b.created_at,
  };
}

export async function getBusiness(db: Queryable, businessId: string): Promise<BusinessRow> {
  return one(await db.query<BusinessRow>(`SELECT * FROM businesses WHERE id = $1`, [businessId]));
}

export async function findBusinessByPublicKey(db: Queryable, publicKey: string): Promise<BusinessRow | undefined> {
  return maybeOne(await db.query<BusinessRow>(`SELECT * FROM businesses WHERE public_key = $1`, [publicKey]));
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-IN', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Use at most ${max} characters.`)
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional();

/** The clinic's own phone number, in international form (Indian numbers may be written the usual ways). Blank clears it. */
export const contactPhoneSchema = z
  .string()
  .trim()
  .max(30)
  .transform((value, ctx) => {
    if (value === '') return null;
    const phone = normalisePhone(value);
    if (!phone) {
      ctx.addIssue({ code: 'custom', message: 'Enter a phone number, for example 080 4123 4567 or +91 98450 12345.' });
      return z.NEVER;
    }
    return phone;
  })
  .nullable()
  .optional();

/** The clinic's own email address. Blank clears it. */
export const contactEmailSchema = z
  .union([z.literal(''), emailSchema])
  .transform((v) => (v === '' ? null : v))
  .nullable()
  .optional();

export const businessFields = {
  name: z.string().trim().min(1, 'Enter the business name.').max(120),
  category: z.enum(BUSINESS_CATEGORIES, { message: 'Choose a business type.' }),
  city: optionalText(80),
  timezone: z.string().trim().max(64).refine(isValidTimeZone, 'Choose a valid time zone.'),
};

const createSchema = z.object({ ...businessFields, timezone: businessFields.timezone.default('Asia/Kolkata') });

const updateSchema = z
  .object({
    ...businessFields,
    greeting: optionalText(limits.greetingChars),
    handoffMessage: optionalText(limits.handoffMessageChars),
    chatEnabled: z.boolean(),
    contactPhone: contactPhoneSchema,
    contactEmail: contactEmailSchema,
  })
  .partial();

/** The businesses columns each editable field is stored in. */
const COLUMNS = {
  name: 'name',
  category: 'category',
  city: 'city',
  timezone: 'timezone',
  greeting: 'greeting',
  handoffMessage: 'handoff_message',
  chatEnabled: 'chat_enabled',
  contactPhone: 'contact_phone',
  contactEmail: 'contact_email',
  bookingEnabled: 'booking_enabled',
  exophone: 'exophone',
  receptionPhone: 'reception_phone',
  bookingDays: 'booking_days',
  minNoticeMinutes: 'min_notice_minutes',
  maxBookingsPerPhonePerDay: 'max_bookings_per_phone_per_day',
} as const;
export type BusinessChanges = Partial<Record<keyof typeof COLUMNS, unknown>>;
const BOOKING_FIELDS = new Set(['bookingEnabled', 'exophone', 'receptionPhone', 'bookingDays', 'minNoticeMinutes', 'maxBookingsPerPhonePerDay']);

/**
 * Saves changes to a business's settings, from its owner (Settings) or a Kartha admin, and records which
 * fields changed for support. Refuses a new time zone while there are upcoming bookings (their times
 * would move), booking switched on without both numbers, and an ExoPhone another clinic uses.
 */
export async function updateBusinessColumns(tx: Queryable, scope: Scope, changes: BusinessChanges, now: Date): Promise<BusinessRow> {
  const current = one(await tx.query<BusinessRow>(`SELECT * FROM businesses WHERE id = $1 FOR UPDATE`, [scope.businessId]));
  const changed = (Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]).filter((field) => changes[field] !== undefined && changes[field] !== current[COLUMNS[field]]);
  if (!changed.length) return current;
  if (changed.includes('timezone')) await assertNoUpcomingBookings(tx, scope.businessId, now);
  const values: unknown[] = [scope.businessId, now];
  const sets = changed.map((field) => {
    values.push(changes[field]);
    return `${COLUMNS[field]} = $${values.length}`;
  });
  let row: BusinessRow;
  try {
    row = one(await tx.query<BusinessRow>(`UPDATE businesses SET ${sets.join(', ')}, updated_at = $2 WHERE id = $1 RETURNING *`, values));
  } catch (error) {
    if (isPgError(error, pgErrorCodes.uniqueViolation)) {
      throw new HttpError(409, 'exophone_taken', 'Another clinic already uses this ExoPhone.', { fields: { exophone: 'Another clinic uses this number.' } });
    }
    if (isPgError(error, pgErrorCodes.checkViolation) && error.constraint === 'businesses_booking_numbers_check') {
      throw new HttpError(400, 'invalid_request', 'Phone booking needs both the ExoPhone and a reception number.', {
        fields: { bookingEnabled: 'Add the ExoPhone and the reception number first.' },
      });
    }
    throw error;
  }
  const details = changed.filter((f) => !BOOKING_FIELDS.has(f));
  const booking = changed.filter((f) => BOOKING_FIELDS.has(f));
  if (details.length) await recordAudit(tx, scope, 'clinic_updated', now, { fields: details });
  if (booking.length) await recordAudit(tx, scope, 'booking_settings_changed', now, { fields: booking });
  return row;
}

// ---------- Handlers ----------

/** Who is signed in, and their business (null until onboarding). The dashboard's first call. */
export async function me(ctx: RequestContext): Promise<Response> {
  const owner = await getOwner(ctx);
  if (!owner) throw new HttpError(401, 'unauthenticated', 'Please sign in.');
  const business = owner.businessId ? toBusinessDto(await getBusiness(ctx.deps.db, owner.businessId), ctx.deps) : null;
  return json({
    user: { id: owner.userId, name: owner.name, email: owner.email, phone: owner.phone, phoneVerifiedAt: owner.phoneVerifiedAt, isAdmin: owner.isAdmin },
    business,
  });
}

export async function createBusiness(ctx: RequestContext): Promise<Response> {
  const owner = await requireOwner(ctx);
  if (owner.businessId) throw new HttpError(409, 'already_onboarded', 'Your account already has a business.');
  const body = await readJson(ctx.req, createSchema);
  const business = await ctx.deps.db.transaction(async (tx) => {
    const row = one(
      await tx.query<BusinessRow>(
        `INSERT INTO businesses (name, category, city, timezone, public_key) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [body.name, body.category, body.city ?? null, body.timezone, randomToken(18)],
      ),
    );
    // UNIQUE (user_id) on memberships makes a concurrent second onboarding fail here.
    await tx.query(`INSERT INTO memberships (business_id, user_id) VALUES ($1, $2)`, [row.id, owner.userId]);
    return row;
  });
  return json({ business: toBusinessDto(business, ctx.deps) }, { status: 201 });
}

export async function updateBusiness(ctx: RequestContext): Promise<Response> {
  const owner = await requireBusinessOwner(ctx);
  const body = await readJson(ctx.req, updateSchema);
  const row = await ctx.deps.db.transaction((tx) =>
    updateBusinessColumns(tx, { businessId: owner.businessId, actor: 'clinic', userId: owner.userId }, body, ctx.deps.now()),
  );
  return json({ business: toBusinessDto(row, ctx.deps) });
}
