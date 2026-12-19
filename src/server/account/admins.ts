import type { Database, Queryable } from '../db/client.ts';
import { maybeOne } from '../db/client.ts';
import { recordAccountEvent } from './events.ts';

/**
 * Admin access to Kartha's admin dashboard (/admin). Only `npm run admin:grant` calls these, with
 * direct database access: no route, sign-up or invitation can grant it, so a clinic user can never
 * make themselves an admin. Granting and removing are recorded in the account's security history.
 */

/** A refusal the operator can act on (shown as-is by the script). */
export class AdminAccessError extends Error {}

type Account = { id: string; email: string; name: string; is_admin: boolean };

async function account(q: Queryable, email: string, lock = false): Promise<Account> {
  const row = maybeOne(
    await q.query<Account>(
      `SELECT u.id, u.email, u.name, (a.user_id IS NOT NULL) AS is_admin FROM users u LEFT JOIN platform_admins a ON a.user_id = u.id
        WHERE u.email = $1${lock ? ' FOR UPDATE OF u' : ''}`,
      [email.trim().toLowerCase()],
    ),
  );
  if (!row) throw new AdminAccessError('No account uses that email. Create the account first (sign up or accept an invitation), then grant admin access.');
  return row;
}

export async function findAdminCandidate(q: Queryable, email: string): Promise<Account> {
  return account(q, email);
}

export async function grantAdmin(db: Database, input: { email: string; operator: string; now: Date }): Promise<Account> {
  const operator = input.operator.trim();
  if (!operator || operator.length > 100) throw new AdminAccessError('Name the operator granting access (--operator, up to 100 characters).');
  return db.transaction(async (tx) => {
    const user = await account(tx, input.email, true);
    if (user.is_admin) throw new AdminAccessError(`${user.email} is already an admin.`);
    await tx.query(`INSERT INTO platform_admins (user_id, granted_by, granted_at) VALUES ($1, $2, $3)`, [user.id, operator, input.now]);
    await recordAccountEvent(tx, { userId: user.id, event: 'admin_granted', actor: 'operator', now: input.now, details: { operator } });
    return { ...user, is_admin: true };
  });
}

export async function revokeAdmin(db: Database, input: { email: string; operator: string; now: Date }): Promise<Account> {
  const operator = input.operator.trim();
  if (!operator || operator.length > 100) throw new AdminAccessError('Name the operator removing access (--operator, up to 100 characters).');
  return db.transaction(async (tx) => {
    const user = await account(tx, input.email, true);
    if (!user.is_admin) throw new AdminAccessError(`${user.email} is not an admin.`);
    await tx.query(`DELETE FROM platform_admins WHERE user_id = $1`, [user.id]);
    await recordAccountEvent(tx, { userId: user.id, event: 'admin_revoked', actor: 'operator', now: input.now, details: { operator } });
    return { ...user, is_admin: false };
  });
}

export async function listAdmins(q: Queryable): Promise<{ email: string; name: string; granted_by: string; granted_at: Date }[]> {
  const result = await q.query<{ email: string; name: string; granted_by: string; granted_at: Date }>(
    `SELECT u.email, u.name, a.granted_by, a.granted_at FROM platform_admins a JOIN users u ON u.id = a.user_id ORDER BY a.granted_at`,
  );
  return result.rows;
}
