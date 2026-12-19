import type { AuditAction } from '../shared/domain.ts';
import type { Queryable } from './db/client.ts';
import type { Scope } from './scope.ts';

/**
 * Records a change to a clinic or its setup (audit_events): who did it (one of the clinic's own users
 * or a Kartha admin), what, and when. Bookings keep their own history (appointment_events).
 * `details` names what changed (fields, ids, dates); never passwords, tokens or patient details.
 */
export async function recordAudit(q: Queryable, scope: Scope, action: AuditAction, now: Date, details?: Record<string, unknown>): Promise<void> {
  await q.query(`INSERT INTO audit_events (business_id, actor, actor_user_id, action, details, created_at) VALUES ($1, $2, $3, $4, $5, $6)`, [
    scope.businessId,
    scope.actor,
    scope.userId,
    action,
    details ? JSON.stringify(details) : null,
    now,
  ]);
}
