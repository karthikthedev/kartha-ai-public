import type { AccountEvent, AccountEventActor } from '../../shared/domain.ts';
import type { Queryable } from '../db/client.ts';

export type AccountEventInput = {
  userId: string;
  event: AccountEvent;
  actor: AccountEventActor;
  now: Date;
  /** Keyed hash of the requester's IP address, when there was a request. */
  ipHash?: string | null;
  /** Context for support. Never passwords, tokens, codes or full phone numbers. */
  details?: Record<string, unknown>;
};

/** Adds an entry to the account's security history (account_events). */
export async function recordAccountEvent(q: Queryable, e: AccountEventInput): Promise<void> {
  await q.query(`INSERT INTO account_events (user_id, event, actor, ip_hash, details, created_at) VALUES ($1, $2, $3, $4, $5, $6)`, [
    e.userId,
    e.event,
    e.actor,
    e.ipHash ?? null,
    e.details ? JSON.stringify(e.details) : null,
    e.now,
  ]);
}
