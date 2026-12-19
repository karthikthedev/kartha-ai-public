import { randomInt, randomUUID } from 'node:crypto';
import { maybeOne, type Queryable } from '../db/client.ts';
import { HttpError } from '../http.ts';
import { enforceLimit } from '../ratelimit.ts';
import { keyedHash, safeEqual } from '../security.ts';

/** How long an SMS code works, and how many guesses it allows. */
export const OTP_MINUTES = 10;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_FORMAT = /^\d{6}$/;

/** The code is bound to its challenge, so it can't be replayed against another one. */
const hashCode = (secret: string, challengeId: string, code: string) => keyedHash(secret, 'otp', `${challengeId}:${code}`);

export type OtpTarget = { purpose: 'verify_phone'; phone: string; userId: string } | { purpose: 'recover_email'; phone: string };

/**
 * Creates a fresh 6-digit code for an owner verifying a number, or for a number whose login email is
 * being looked up, replacing any open code for the same owner or number. The code is returned once,
 * to be sent; only a keyed hash is stored.
 */
export async function createChallenge(tx: Queryable, target: OtpTarget, secret: string, now: Date): Promise<{ id: string; code: string; expiresAt: Date }> {
  if (target.purpose === 'verify_phone') {
    await tx.query(`DELETE FROM otp_challenges WHERE purpose = 'verify_phone' AND user_id = $1 AND consumed_at IS NULL`, [target.userId]);
  } else {
    await tx.query(`DELETE FROM otp_challenges WHERE purpose = 'recover_email' AND phone = $1 AND consumed_at IS NULL`, [target.phone]);
  }
  if (Math.random() < 0.05) {
    await tx.query(`DELETE FROM otp_challenges WHERE expires_at < $1`, [new Date(now.getTime() - 7 * 86_400_000)]);
  }
  const id = randomUUID();
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const expiresAt = new Date(now.getTime() + OTP_MINUTES * 60_000);
  await tx.query(
    `INSERT INTO otp_challenges (id, purpose, phone, user_id, code_hash, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, target.purpose, target.phone, target.purpose === 'verify_phone' ? target.userId : null, hashCode(secret, id, code), now, expiresAt],
  );
  return { id, code, expiresAt };
}

/** Records the provider's id for the SMS it accepted (not proof of delivery). */
export async function recordSmsRef(q: Queryable, challengeId: string, ref: string): Promise<void> {
  await q.query(`UPDATE otp_challenges SET provider_ref = $2 WHERE id = $1`, [challengeId, ref.slice(0, 100)]);
}

/** Removes a challenge whose SMS the provider did not accept, so no unsent code stays usable. */
export async function discardChallenge(q: Queryable, challengeId: string): Promise<void> {
  await q.query(`DELETE FROM otp_challenges WHERE id = $1`, [challengeId]);
}

export type CheckResult = { status: 'ok'; phone: string } | { status: 'wrong'; attemptsLeft: number } | { status: 'expired' };

/**
 * Checks a code against the newest code that can still be tried (unused, unexpired, guesses left) for
 * an owner or a number. Finding it and counting the attempt is one statement, so parallel guesses
 * can't exceed the limit, and "no code", "expired" and "wrong code" cost the same database work and
 * the same hashing, so their timing reveals nothing. A correct code uses the challenge up. Callers that
 * act on success must run this in the same transaction as the action, and must not roll back a wrong
 * guess.
 */
export async function tryCode(
  q: Queryable,
  where: { purpose: 'verify_phone'; userId: string } | { purpose: 'recover_email'; phone: string },
  code: string,
  secret: string,
  now: Date,
): Promise<CheckResult> {
  const [column, value] = where.purpose === 'verify_phone' ? ['user_id', where.userId] : ['phone', where.phone];
  const row = maybeOne(
    await q.query<{ id: string; phone: string; code_hash: string; attempts: number }>(
      `UPDATE otp_challenges SET attempts = attempts + 1
        WHERE attempts < $4 AND id = (
          SELECT id FROM otp_challenges
           WHERE purpose = $1 AND ${column} = $2 AND consumed_at IS NULL AND expires_at > $3 AND attempts < $4
           ORDER BY created_at DESC LIMIT 1)
        RETURNING id, phone, code_hash, attempts`,
      [where.purpose, value, now, OTP_MAX_ATTEMPTS],
    ),
  );
  // Hash even when there is no code to compare with, so both cases take the same time.
  const matches = safeEqual(hashCode(secret, row?.id ?? 'none', code), row?.code_hash ?? '');
  if (!row) return { status: 'expired' };
  if (!matches) return { status: 'wrong', attemptsLeft: OTP_MAX_ATTEMPTS - row.attempts };
  const used = await q.query(`UPDATE otp_challenges SET consumed_at = $2 WHERE id = $1 AND consumed_at IS NULL`, [row.id, now]);
  return used.rowCount ? { status: 'ok', phone: row.phone } : { status: 'expired' };
}

/** Counts one SMS against the daily ceiling (SMS_DAILY_LIMIT); false when today's ceiling is reached. */
export async function smsBudgetLeft(q: Queryable, dailyLimit: number, now: Date): Promise<boolean> {
  try {
    await enforceLimit(q, { bucket: 'sms-day', windowSeconds: 86_400, max: dailyLimit, message: 'SMS ceiling reached.' }, now);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status === 429) return false;
    throw error;
  }
}
