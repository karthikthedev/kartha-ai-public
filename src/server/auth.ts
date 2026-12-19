import { z } from 'zod';
import type { RequestContext } from './context.ts';
import { isPgError, maybeOne, one, pgErrorCodes, type Queryable } from './db/client.ts';
import { getCookie, HttpError, json, readJson, serializeCookie } from './http.ts';
import { enforceLimit } from './ratelimit.ts';
import { burnPasswordCheck, hashPassword, keyedHash, randomToken, safeEqual, sha256, verifyPassword } from './security.ts';

export const SESSION_COOKIE = 'kartha_session';
const SESSION_DAYS = 30;
const LOGIN_WINDOW_MINUTES = 15;
const MAX_FAILED_LOGINS_PER_EMAIL = 8;
const MAX_FAILED_LOGINS_PER_IP = 40;
/** A Kartha admin signs in again after this long: a stolen or forgotten session can't keep admin rights. */
export const ADMIN_SESSION_HOURS = 12;

export type Owner = {
  userId: string;
  name: string;
  email: string;
  /** The owner's verified mobile number, or null. */
  phone: string | null;
  phoneVerifiedAt: Date | null;
  sessionId: string;
  /** When this session signed in. */
  sessionCreatedAt: Date;
  /** The business this user manages, or null before onboarding. */
  businessId: string | null;
  /** A Kartha admin has deactivated the business: its users may only sign in to see that, and sign out. */
  businessDeactivated: boolean;
  /** A Kartha admin (platform_admins), who may use /admin. Granted only by `npm run admin:grant`. */
  isAdmin: boolean;
};

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email({ message: 'Enter a valid email address.' }));
/** The rule for every new password: at sign-up, on reset and on change. */
export const newPasswordSchema = z.string().min(10, 'Use at least 10 characters.').max(200, 'Use at most 200 characters.');

const signupSchema = z.object({
  name: z.string().trim().min(1, 'Enter your name.').max(100),
  email: emailSchema,
  password: newPasswordSchema,
  signupCode: z.string().trim().min(1, 'Enter your invite code.').max(200),
});

const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Enter your password.').max(200),
});

// ---------- Sessions ----------

export async function createSession(db: Queryable, userId: string, now: Date): Promise<{ token: string; maxAge: number }> {
  const token = randomToken(32);
  const maxAge = SESSION_DAYS * 86_400;
  await db.query(`INSERT INTO sessions (user_id, token_hash, expires_at, created_at, last_seen_at) VALUES ($1, $2, $3, $4, $4)`, [
    userId,
    sha256(token),
    new Date(now.getTime() + maxAge * 1000),
    now,
  ]);
  return { token, maxAge };
}

/** The signed-in owner for this request, or null. */
export async function getOwner(ctx: RequestContext): Promise<Owner | null> {
  const token = getCookie(ctx.req, SESSION_COOKIE);
  if (!token || token.length > 100) return null;
  const now = ctx.deps.now();
  const row = maybeOne(
    await ctx.deps.db.query<{
      session_id: string;
      session_created_at: Date;
      user_id: string;
      name: string;
      email: string;
      phone: string | null;
      phone_verified_at: Date | null;
      business_id: string | null;
      deactivated_at: Date | null;
      is_admin: boolean;
      last_seen_at: Date;
    }>(
      `SELECT s.id AS session_id, s.created_at AS session_created_at, u.id AS user_id, u.name, u.email, u.phone, u.phone_verified_at,
              m.business_id, b.deactivated_at, (a.user_id IS NOT NULL) AS is_admin, s.last_seen_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         LEFT JOIN memberships m ON m.user_id = u.id
         LEFT JOIN businesses b ON b.id = m.business_id
         LEFT JOIN platform_admins a ON a.user_id = u.id
        WHERE s.token_hash = $1 AND s.expires_at > $2`,
      [sha256(token), now],
    ),
  );
  if (!row) return null;
  if (now.getTime() - row.last_seen_at.getTime() > 3_600_000) {
    await ctx.deps.db.query(`UPDATE sessions SET last_seen_at = $2 WHERE id = $1`, [row.session_id, now]);
  }
  return {
    userId: row.user_id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    phoneVerifiedAt: row.phone_verified_at,
    sessionId: row.session_id,
    sessionCreatedAt: row.session_created_at,
    businessId: row.business_id,
    businessDeactivated: row.deactivated_at !== null,
    isAdmin: row.is_admin,
  };
}

/**
 * The signed-in owner. A user of a deactivated clinic is refused here on every request, whatever
 * session they hold; only signing out everywhere stays open to them (`allowDeactivated`).
 */
export async function requireOwner(ctx: RequestContext, options: { allowDeactivated?: boolean } = {}): Promise<Owner> {
  const owner = await getOwner(ctx);
  if (!owner) throw new HttpError(401, 'unauthenticated', 'Please sign in.');
  if (owner.businessDeactivated && !options.allowDeactivated) {
    throw new HttpError(403, 'clinic_deactivated', "Your clinic's access to Kartha is paused. Please contact Kartha to restore it.");
  }
  return owner;
}

/** The signed-in owner and the business they manage. Every tenant-scoped route starts here. */
export async function requireBusinessOwner(ctx: RequestContext): Promise<Owner & { businessId: string }> {
  const owner = await requireOwner(ctx);
  if (!owner.businessId) throw new HttpError(409, 'onboarding_required', 'Set up your business first.');
  return owner as Owner & { businessId: string };
}

/**
 * A signed-in Kartha admin, on a session less than ADMIN_SESSION_HOURS old. Every /api/admin route
 * starts here; hiding the admin pages from other users is not what protects them.
 */
export async function requireAdmin(ctx: RequestContext): Promise<Owner> {
  const user = await getOwner(ctx);
  if (!user) throw new HttpError(401, 'unauthenticated', 'Please sign in.');
  if (!user.isAdmin) throw new HttpError(403, 'forbidden', 'This area is only for Kartha administrators.');
  if (ctx.deps.now().getTime() - user.sessionCreatedAt.getTime() > ADMIN_SESSION_HOURS * 3_600_000) {
    throw new HttpError(401, 'reauthentication_required', 'For your security, please sign in again to use the admin dashboard.');
  }
  return user;
}

export function sessionCookieHeader(token: string, maxAge: number) {
  return { 'Set-Cookie': serializeCookie(SESSION_COOKIE, token, maxAge) };
}

// ---------- Handlers ----------

export async function signup(ctx: RequestContext): Promise<Response> {
  const { db, config } = ctx.deps;
  if (!config.ownerSignupCode) {
    throw new HttpError(403, 'signup_closed', 'Sign-up is invite-only and currently closed. Contact Kartha for access.');
  }
  const now = ctx.deps.now();
  const ipHash = keyedHash(config.hashSecret, 'ip', ctx.clientIp);
  await enforceLimit(db, { bucket: `signup-ip:${ipHash}`, windowSeconds: 3600, max: 10, message: 'Too many sign-up attempts. Try again later.' }, now);

  const body = await readJson(ctx.req, signupSchema);
  if (!safeEqual(body.signupCode, config.ownerSignupCode)) {
    throw new HttpError(403, 'invalid_signup_code', 'That invite code is not valid.', { fields: { signupCode: 'That invite code is not valid.' } });
  }

  const passwordHash = await hashPassword(body.password);
  let userId: string;
  try {
    userId = one(
      await db.query<{ id: string }>(`INSERT INTO users (email, password_hash, name) VALUES ($1, $2, $3) RETURNING id`, [
        body.email,
        passwordHash,
        body.name,
      ]),
    ).id;
  } catch (error) {
    if (isPgError(error, pgErrorCodes.uniqueViolation)) {
      throw new HttpError(409, 'email_taken', 'An account with this email already exists. Sign in instead.', {
        fields: { email: 'An account with this email already exists.' },
      });
    }
    throw error;
  }
  const session = await createSession(db, userId, now);
  return json(
    { user: { id: userId, name: body.name, email: body.email }, business: null },
    { status: 201, headers: sessionCookieHeader(session.token, session.maxAge) },
  );
}

export async function login(ctx: RequestContext): Promise<Response> {
  const { db, config } = ctx.deps;
  const now = ctx.deps.now();
  const body = await readJson(ctx.req, loginSchema);
  const emailHash = keyedHash(config.hashSecret, 'email', body.email);
  const ipHash = keyedHash(config.hashSecret, 'ip', ctx.clientIp);
  const since = new Date(now.getTime() - LOGIN_WINDOW_MINUTES * 60_000);

  // Each attempt is recorded as failed before it is checked, and the count includes that record, so attempts
  // sent all at once are held to the limit too. Of any burst, only those that find no more than the limit
  // (themselves included) reach the password check; checking first and recording after let every
  // simultaneous attempt through. A refused attempt takes its record back, so being refused never extends a
  // lockout, and a right password marks its record as succeeded: only failed sign-ins count, as before.
  const attempt = one(
    await db.query<{ id: string }>(`INSERT INTO auth_attempts (email_hash, ip_hash, succeeded, created_at) VALUES ($1, $2, false, $3) RETURNING id`, [
      emailHash,
      ipHash,
      now,
    ]),
  );
  const failures = one(
    await db.query<{ by_email: number; by_ip: number }>(
      `SELECT count(*) FILTER (WHERE email_hash = $1)::int AS by_email,
              count(*) FILTER (WHERE ip_hash = $2)::int AS by_ip
         FROM auth_attempts
        WHERE NOT succeeded AND created_at > $3 AND (email_hash = $1 OR ip_hash = $2)`,
      [emailHash, ipHash, since],
    ),
  );
  if (failures.by_email > MAX_FAILED_LOGINS_PER_EMAIL || failures.by_ip > MAX_FAILED_LOGINS_PER_IP) {
    await db.query(`DELETE FROM auth_attempts WHERE id = $1`, [attempt.id]);
    throw new HttpError(429, 'too_many_attempts', `Too many sign-in attempts. Try again in ${LOGIN_WINDOW_MINUTES} minutes.`, {
      headers: { 'Retry-After': String(LOGIN_WINDOW_MINUTES * 60) },
    });
  }

  const user = maybeOne(
    await db.query<{ id: string; name: string; email: string; password_hash: string }>(
      `SELECT id, name, email, password_hash FROM users WHERE email = $1`,
      [body.email],
    ),
  );
  const valid = user ? await verifyPassword(body.password, user.password_hash) : (await burnPasswordCheck(body.password), false);
  if (valid) await db.query(`UPDATE auth_attempts SET succeeded = true WHERE id = $1`, [attempt.id]);
  if (Math.random() < 0.02) {
    await db.query(`DELETE FROM auth_attempts WHERE created_at < $1`, [new Date(now.getTime() - 86_400_000)]);
  }
  if (!user || !valid) throw new HttpError(401, 'invalid_credentials', 'Email or password is incorrect.');

  await db.query(`UPDATE users SET last_login_at = $2 WHERE id = $1`, [user.id, now]);
  const session = await createSession(db, user.id, now);
  return json({ user: { id: user.id, name: user.name, email: user.email } }, { headers: sessionCookieHeader(session.token, session.maxAge) });
}

export async function logout(ctx: RequestContext): Promise<Response> {
  const token = getCookie(ctx.req, SESSION_COOKIE);
  if (token) await ctx.deps.db.query(`DELETE FROM sessions WHERE token_hash = $1`, [sha256(token)]);
  return json({ ok: true }, { headers: { 'Set-Cookie': serializeCookie(SESSION_COOKIE, '', 0) } });
}
