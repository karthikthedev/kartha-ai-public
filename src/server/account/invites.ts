import { z } from 'zod';
import { recordAudit } from '../audit.ts';
import { createSession, newPasswordSchema, sessionCookieHeader } from '../auth.ts';
import type { RequestContext } from '../context.ts';
import { isPgError, maybeOne, one, pgErrorCodes, type Queryable } from '../db/client.ts';
import { HttpError, json, readJson } from '../http.ts';
import { enforceLimit } from '../ratelimit.ts';
import { hashPassword, keyedHash, randomToken, sha256 } from '../security.ts';
import { TOO_MANY_REQUESTS } from './shared.ts';

/**
 * Invitations for a clinic's owner, created by a Kartha admin. The link carries a random token (only
 * its SHA-256 is stored) that works once, for INVITE_DAYS; whoever opens it chooses their own name and
 * password, and gets an owner account for that clinic. Nobody else ever sees or stores the password.
 */
export const INVITE_DAYS = 7;

export type InviteRow = {
  id: string;
  business_id: string;
  email: string;
  created_at: Date;
  expires_at: Date;
  accepted_at: Date | null;
  revoked_at: Date | null;
};

const INVITE_COLUMNS = 'id, business_id, email, created_at, expires_at, accepted_at, revoked_at';

export function toInviteDto(row: InviteRow, now: Date) {
  const status = row.accepted_at ? 'accepted' : row.revoked_at ? 'revoked' : row.expires_at <= now ? 'expired' : 'pending';
  return { id: row.id, email: row.email, status, createdAt: row.created_at, expiresAt: row.expires_at, acceptedAt: row.accepted_at, revokedAt: row.revoked_at };
}

/**
 * A new invitation for `email` to own the clinic. An earlier unused one for the same email is withdrawn
 * first, so only the newest link works. Returns the token once: it is never stored.
 */
export async function createInvite(tx: Queryable, input: { businessId: string; email: string; createdBy: string; now: Date }): Promise<{ invite: InviteRow; token: string }> {
  const { businessId, email, createdBy, now } = input;
  await tx.query(`UPDATE clinic_invites SET revoked_at = $3 WHERE business_id = $1 AND email = $2 AND accepted_at IS NULL AND revoked_at IS NULL`, [businessId, email, now]);
  const token = randomToken(32);
  const invite = one(
    await tx.query<InviteRow>(
      `INSERT INTO clinic_invites (business_id, email, token_hash, created_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${INVITE_COLUMNS}`,
      [businessId, email, sha256(token), createdBy, now, new Date(now.getTime() + INVITE_DAYS * 86_400_000)],
    ),
  );
  return { invite, token };
}

/** Withdraws an unused invitation, so its link stops working. */
export async function revokeInvite(tx: Queryable, businessId: string, inviteId: string, now: Date): Promise<InviteRow> {
  const row = maybeOne(
    await tx.query<InviteRow>(
      `UPDATE clinic_invites SET revoked_at = $3 WHERE business_id = $1 AND id = $2 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING ${INVITE_COLUMNS}`,
      [businessId, inviteId, now],
    ),
  );
  if (row) return row;
  const exists = maybeOne(await tx.query(`SELECT 1 FROM clinic_invites WHERE business_id = $1 AND id = $2`, [businessId, inviteId]));
  if (!exists) throw new HttpError(404, 'not_found', 'Invitation not found.');
  throw new HttpError(409, 'invite_closed', 'This invitation has already been used or withdrawn.');
}

// ---------- Public: opening the link ----------

const invalidInvite = () => new HttpError(400, 'invalid_invite', 'This invitation link isn’t valid any more. It may have been used, withdrawn or expired: ask Kartha for a new one.');
const tokenSchema = z.string().min(20).max(100);

async function limitByIp(ctx: RequestContext) {
  const ipHash = keyedHash(ctx.deps.config.hashSecret, 'ip', ctx.clientIp);
  await enforceLimit(ctx.deps.db, { bucket: `invite-ip:${ipHash}`, windowSeconds: 3600, max: 20, message: TOO_MANY_REQUESTS }, ctx.deps.now());
}

/** POST /api/auth/invite/check: which clinic and email a link is for, so the page can say so. */
export async function checkInvite(ctx: RequestContext): Promise<Response> {
  await limitByIp(ctx);
  const body = await readJson(ctx.req, z.object({ token: tokenSchema }));
  const row = maybeOne(
    await ctx.deps.db.query<{ email: string; clinic: string; expires_at: Date }>(
      `SELECT i.email, b.name AS clinic, i.expires_at FROM clinic_invites i JOIN businesses b ON b.id = i.business_id
        WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > $2`,
      [sha256(body.token), ctx.deps.now()],
    ),
  );
  if (!row) throw invalidInvite();
  return json({ invite: { email: row.email, clinicName: row.clinic, expiresAt: row.expires_at } });
}

const acceptSchema = z.object({
  token: tokenSchema,
  name: z.string().trim().min(1, 'Enter your name.').max(100),
  password: newPasswordSchema,
});

/**
 * POST /api/auth/invite/accept: creates the owner account for the invitation's email and clinic, with
 * the password chosen here, uses up the link and signs in. All or nothing: if the email already has an
 * account, nothing changes and the link still works.
 */
export async function acceptInvite(ctx: RequestContext): Promise<Response> {
  await limitByIp(ctx);
  const body = await readJson(ctx.req, acceptSchema);
  const now = ctx.deps.now();
  const passwordHash = await hashPassword(body.password);
  const result = await ctx.deps.db.transaction(async (tx) => {
    const invite = maybeOne(
      await tx.query<InviteRow>(
        `SELECT ${INVITE_COLUMNS} FROM clinic_invites WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > $2 FOR UPDATE`,
        [sha256(body.token), now],
      ),
    );
    if (!invite) throw invalidInvite();
    let userId: string;
    try {
      userId = one(
        await tx.query<{ id: string }>(`INSERT INTO users (email, password_hash, name, created_at) VALUES ($1, $2, $3, $4) RETURNING id`, [invite.email, passwordHash, body.name, now]),
      ).id;
    } catch (error) {
      if (isPgError(error, pgErrorCodes.uniqueViolation)) {
        throw new HttpError(409, 'email_taken', `An account already uses ${invite.email}. Sign in with it, or ask Kartha to invite another email.`);
      }
      throw error;
    }
    await tx.query(`INSERT INTO memberships (business_id, user_id) VALUES ($1, $2)`, [invite.business_id, userId]);
    await tx.query(`UPDATE clinic_invites SET accepted_at = $2, accepted_by = $3 WHERE id = $1`, [invite.id, now, userId]);
    await recordAudit(tx, { businessId: invite.business_id, actor: 'clinic', userId }, 'invite_accepted', now, { inviteId: invite.id });
    const session = await createSession(tx, userId, now);
    return { userId, email: invite.email, session };
  });
  return json(
    { user: { id: result.userId, name: body.name, email: result.email } },
    { status: 201, headers: sessionCookieHeader(result.session.token, result.session.maxAge) },
  );
}
