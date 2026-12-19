import { z } from 'zod';
import { emailSchema } from '../auth.ts';
import { isPgError, maybeOne, one, pgErrorCodes, type Database, type Queryable } from '../db/client.ts';
import { istDateTime } from '../notify/messages.ts';
import type { Accepted } from '../notify/types.ts';
import { hashPassword, randomToken } from '../security.ts';
import { recordAccountEvent } from './events.ts';
import { issueResetToken } from './reset-tokens.ts';

/**
 * Operator-assisted recovery, for an owner who has lost both their email and their phone. Only Kartha
 * staff run it, through `npm run account:recover`, after checking the owner's identity outside the
 * app. The new email takes effect after a waiting period, during which the old address is told and
 * the request can be cancelled. Completing it changes the existing user row and never creates a new
 * one, so the owner's business, settings, conversations and every other tenant row stay attached.
 */

export const MIN_HOLD_HOURS = 24;
export const DEFAULT_HOLD_HOURS = 72;
/** A recovery's reset link lasts longer than a self-service one, because a person hands it over. */
export const RECOVERY_LINK_HOURS = 24;

/** A refusal the operator can act on (shown as-is by the script). */
export class RecoveryError extends Error {}

export type Recovery = {
  id: string;
  user_id: string;
  new_email: string;
  evidence: string;
  operator: string;
  created_at: Date;
  not_before: Date;
  completed_at: Date | null;
  cancelled_at: Date | null;
  previous_email: string | null;
};

export type AccountSummary = {
  userId: string;
  name: string;
  email: string;
  phone: string | null;
  createdAt: Date;
  lastLoginAt: Date | null;
  business: { id: string; name: string; city: string | null } | null;
  openRecovery: Recovery | null;
};

const uuid = z.uuid();

function parseId(id: string, what: string): string {
  const parsed = uuid.safeParse(id);
  if (!parsed.success) throw new RecoveryError(`${what} must be a UUID.`);
  return parsed.data;
}

/** The account (and its business) for an email or user id, for the operator to check before acting. */
export async function findAccount(db: Queryable, lookup: { email: string } | { userId: string }): Promise<AccountSummary | null> {
  const [column, value] = 'email' in lookup ? ['u.email', lookup.email.trim().toLowerCase()] : ['u.id', parseId(lookup.userId, 'The user id')];
  const row = maybeOne(
    await db.query<{
      id: string;
      name: string;
      email: string;
      phone: string | null;
      created_at: Date;
      last_login_at: Date | null;
      business_id: string | null;
      business_name: string | null;
      city: string | null;
    }>(
      `SELECT u.id, u.name, u.email, u.phone, u.created_at, u.last_login_at, b.id AS business_id, b.name AS business_name, b.city
         FROM users u
         LEFT JOIN memberships m ON m.user_id = u.id
         LEFT JOIN businesses b ON b.id = m.business_id
        WHERE ${column} = $1`,
      [value],
    ),
  );
  if (!row) return null;
  const openRecovery = maybeOne(
    await db.query<Recovery>(`SELECT * FROM account_recoveries WHERE user_id = $1 AND completed_at IS NULL AND cancelled_at IS NULL`, [row.id]),
  );
  return {
    userId: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    business: row.business_id ? { id: row.business_id, name: row.business_name!, city: row.city } : null,
    openRecovery: openRecovery ?? null,
  };
}

export async function getRecovery(db: Queryable, id: string): Promise<Recovery | null> {
  return maybeOne(await db.query<Recovery>(`SELECT * FROM account_recoveries WHERE id = $1`, [parseId(id, 'The recovery id')])) ?? null;
}

export async function listOpenRecoveries(db: Queryable): Promise<(Recovery & { current_email: string })[]> {
  const rows = await db.query<Recovery & { current_email: string }>(
    `SELECT r.*, u.email AS current_email FROM account_recoveries r JOIN users u ON u.id = r.user_id
      WHERE r.completed_at IS NULL AND r.cancelled_at IS NULL ORDER BY r.not_before`,
  );
  return rows.rows;
}

const startSchema = z.object({
  newEmail: emailSchema,
  evidence: z.string().trim().min(10, 'Describe how identity was checked (at least 10 characters).').max(2000),
  operator: z.string().trim().min(1, 'Name the operator.').max(100),
  holdHours: z
    .number()
    .int()
    .min(MIN_HOLD_HOURS, `The waiting period must be at least ${MIN_HOLD_HOURS} hours.`)
    .max(24 * 30),
});


function refuseUnless(accepted: Accepted, what: string): string {
  if (!accepted.ok) throw new RecoveryError(`The email provider did not accept ${what} (${accepted.reason}), so nothing was changed. Try again later.`);
  return accepted.id;
}

function checkExpectedUser(actual: string, expected: string | undefined) {
  if (expected !== undefined && actual !== expected) throw new RecoveryError(`This recovery belongs to account ${actual}, not ${expected}. Nothing was changed.`);
}

/**
 * Records a recovery and warns the account's current address, in one step: if the email provider
 * doesn't accept the notice, nothing is recorded, so a recovery never runs without that warning.
 */
export async function startRecovery(
  db: Database,
  input: {
    userId: string;
    newEmail: string;
    evidence: string;
    operator: string;
    holdHours?: number;
    now: Date;
    /** Emails the account's current address that a recovery is pending until `notBefore`. */
    notifyCurrentAddress: (to: string, notBefore: Date) => Promise<Accepted>;
  },
): Promise<Recovery> {
  const parsed = startSchema.safeParse({ ...input, holdHours: input.holdHours ?? DEFAULT_HOLD_HOURS });
  if (!parsed.success) throw new RecoveryError(parsed.error.issues.map((i) => i.message).join(' '));
  const { newEmail, evidence, operator, holdHours } = parsed.data;
  const userId = parseId(input.userId, 'The user id');
  return db.transaction(async (tx) => {
    const user = maybeOne(await tx.query<{ email: string }>(`SELECT email FROM users WHERE id = $1 FOR UPDATE`, [userId]));
    if (!user) throw new RecoveryError('No account has that id.');
    if (user.email === newEmail) throw new RecoveryError('The new email is the same as the current one.');
    if ((await tx.query(`SELECT 1 FROM users WHERE email = $1`, [newEmail])).rowCount) throw new RecoveryError('Another account already uses that email.');
    const notBefore = new Date(input.now.getTime() + holdHours * 3_600_000);
    let recovery: Recovery;
    try {
      recovery = one(
        await tx.query<Recovery>(
          `INSERT INTO account_recoveries (user_id, new_email, evidence, operator, created_at, not_before) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
          [userId, newEmail, evidence, operator, input.now, notBefore],
        ),
      );
    } catch (error) {
      if (isPgError(error, pgErrorCodes.uniqueViolation)) throw new RecoveryError('This account already has an open recovery. Cancel or complete it first.');
      throw error;
    }
    const noticeId = refuseUnless(await input.notifyCurrentAddress(user.email, notBefore), 'the notice to the current address');
    await recordAccountEvent(tx, {
      userId,
      event: 'recovery_started',
      actor: 'operator',
      now: input.now,
      details: { recoveryId: recovery.id, operator, notBefore: notBefore.toISOString(), noticeProviderId: noticeId },
    });
    return recovery;
  });
}

export async function cancelRecovery(db: Database, input: { id: string; operator: string; now: Date; expectedUserId?: string }): Promise<Recovery> {
  const id = parseId(input.id, 'The recovery id');
  return db.transaction(async (tx) => {
    const recovery = maybeOne(
      await tx.query<Recovery>(
        `UPDATE account_recoveries SET cancelled_at = $2 WHERE id = $1 AND completed_at IS NULL AND cancelled_at IS NULL RETURNING *`,
        [id, input.now],
      ),
    );
    if (!recovery) throw new RecoveryError('There is no open recovery with that id.');
    checkExpectedUser(recovery.user_id, input.expectedUserId);
    await recordAccountEvent(tx, { userId: recovery.user_id, event: 'recovery_cancelled', actor: 'operator', now: input.now, details: { recoveryId: id, operator: input.operator } });
    return recovery;
  });
}

/**
 * Applies a recovery once its waiting period is over: the same user row gets the new email, its
 * sessions end, its phone and pending codes are removed and its password becomes unusable, so only
 * a reset link sent to the new address (valid once, for RECOVERY_LINK_HOURS) can open the account.
 * The link goes out inside the same step: if the provider doesn't accept it, nothing changes. The
 * token is handed only to `sendLink` and is never returned, printed or stored in clear.
 */
export async function completeRecovery(
  db: Database,
  input: { id: string; now: Date; expectedUserId?: string; sendLink: (to: string, token: string, expiresAt: Date) => Promise<Accepted> },
): Promise<Recovery> {
  const id = parseId(input.id, 'The recovery id');
  // Nobody knows this password; it is computed before the transaction because scrypt is slow.
  const unusablePassword = await hashPassword(randomToken(32));
  return db.transaction(async (tx) => {
    const recovery = maybeOne(await tx.query<Recovery>(`SELECT * FROM account_recoveries WHERE id = $1 FOR UPDATE`, [id]));
    if (!recovery || recovery.completed_at || recovery.cancelled_at) throw new RecoveryError('There is no open recovery with that id.');
    checkExpectedUser(recovery.user_id, input.expectedUserId);
    if (recovery.not_before > input.now) {
      throw new RecoveryError(`The waiting period ends at ${istDateTime(recovery.not_before)}; the recovery can't be completed before then.`);
    }
    const { email: previousEmail } = one(await tx.query<{ email: string }>(`SELECT email FROM users WHERE id = $1 FOR UPDATE`, [recovery.user_id]));
    try {
      await tx.query(`UPDATE users SET email = $2, password_hash = $3, phone = NULL, phone_verified_at = NULL WHERE id = $1`, [
        recovery.user_id,
        recovery.new_email,
        unusablePassword,
      ]);
    } catch (error) {
      if (isPgError(error, pgErrorCodes.uniqueViolation)) throw new RecoveryError('Another account now uses the new email. Cancel this recovery and start a new one.');
      throw error;
    }
    await tx.query(`DELETE FROM sessions WHERE user_id = $1`, [recovery.user_id]);
    await tx.query(`DELETE FROM otp_challenges WHERE user_id = $1`, [recovery.user_id]);
    const completed = one(
      await tx.query<Recovery>(`UPDATE account_recoveries SET completed_at = $2, previous_email = $3 WHERE id = $1 RETURNING *`, [id, input.now, previousEmail]),
    );
    const { token, expiresAt } = await issueResetToken(tx, recovery.user_id, input.now, RECOVERY_LINK_HOURS * 60);
    const linkId = refuseUnless(await input.sendLink(recovery.new_email, token, expiresAt), 'the email with the reset link');
    await recordAccountEvent(tx, { userId: recovery.user_id, event: 'recovery_completed', actor: 'operator', now: input.now, details: { recoveryId: id, linkProviderId: linkId } });
    return completed;
  });
}
