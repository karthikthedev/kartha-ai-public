import { maybeOne, type Queryable } from '../db/client.ts';
import { randomToken, sha256 } from '../security.ts';

/** How long an emailed reset link works. */
export const RESET_LINK_MINUTES = 30;

/**
 * Creates a single-use password reset token for a user and cancels any unused earlier ones, so only
 * the newest link works. Returns the token once, to be put in the link; only its SHA-256 is stored.
 */
export async function issueResetToken(tx: Queryable, userId: string, now: Date, minutes = RESET_LINK_MINUTES): Promise<{ token: string; expiresAt: Date }> {
  await tx.query(`DELETE FROM password_reset_tokens WHERE user_id = $1 AND used_at IS NULL`, [userId]);
  if (Math.random() < 0.05) {
    await tx.query(`DELETE FROM password_reset_tokens WHERE expires_at < $1`, [new Date(now.getTime() - 7 * 86_400_000)]);
  }
  const token = randomToken(32);
  const expiresAt = new Date(now.getTime() + minutes * 60_000);
  await tx.query(`INSERT INTO password_reset_tokens (user_id, token_hash, created_at, expires_at) VALUES ($1, $2, $3, $4)`, [
    userId,
    sha256(token),
    now,
    expiresAt,
  ]);
  return { token, expiresAt };
}

/**
 * The link put in reset emails. The token goes in the fragment (after #), which browsers never send
 * to a server, so it can't end up in request logs or a Referer header.
 */
export const resetLink = (appUrl: string, token: string) => `${appUrl}/app/reset-password#token=${token}`;

/** Uses up a valid token and returns its user; null if the token is unknown, used or expired. */
export async function consumeResetToken(tx: Queryable, token: string, now: Date): Promise<string | null> {
  const row = maybeOne(
    await tx.query<{ user_id: string }>(
      `UPDATE password_reset_tokens SET used_at = $2
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2
        RETURNING user_id`,
      [sha256(token), now],
    ),
  );
  return row?.user_id ?? null;
}
