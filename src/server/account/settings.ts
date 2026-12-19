import { z } from 'zod';
import { newPasswordSchema, requireOwner, SESSION_COOKIE, type Owner } from '../auth.ts';
import type { RequestContext } from '../context.ts';
import { one } from '../db/client.ts';
import { HttpError, json, readJson, serializeCookie } from '../http.ts';
import { accountEmails } from '../notify/messages.ts';
import { maskPhone } from '../phone.ts';
import { enforceLimit } from '../ratelimit.ts';
import { hashPassword, keyedHash, verifyPassword } from '../security.ts';
import { recordAccountEvent } from './events.ts';
import { createChallenge, discardChallenge, recordSmsRef, smsBudgetLeft, tryCode } from './otp.ts';
import { codeSchema, mobileSchema, sendAccountEmail } from './shared.ts';

/**
 * The signed-in owner's own account: password, sessions and verified mobile number. Every change
 * applies to the owner's existing user row only; no business id is ever taken from the request.
 */

const currentPassword = z.string().min(1, 'Enter your current password.').max(200);
const WRONG_PASSWORD = 'Your current password is not correct.';
const TOO_MANY_CODES = 'Too many codes requested. Please wait an hour and try again.';

/** Re-checks the owner's password before a sensitive change. Attempts are limited per account. */
async function confirmPassword(ctx: RequestContext, owner: Owner, password: string): Promise<void> {
  const { db } = ctx.deps;
  await enforceLimit(db, { bucket: `pw-confirm:${owner.userId}`, windowSeconds: 900, max: 8, message: 'Too many attempts. Please try again in 15 minutes.' }, ctx.deps.now());
  const { password_hash } = one(await db.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [owner.userId]));
  if (!(await verifyPassword(password, password_hash))) {
    throw new HttpError(403, 'wrong_password', WRONG_PASSWORD, { fields: { currentPassword: WRONG_PASSWORD } });
  }
}

const ipHashOf = (ctx: RequestContext) => keyedHash(ctx.deps.config.hashSecret, 'ip', ctx.clientIp);

// ---------- Password and sessions ----------

const changePasswordSchema = z.object({ currentPassword, newPassword: newPasswordSchema });

export async function changePassword(ctx: RequestContext): Promise<Response> {
  const owner = await requireOwner(ctx);
  const body = await readJson(ctx.req, changePasswordSchema);
  await confirmPassword(ctx, owner, body.currentPassword);
  if (body.newPassword === body.currentPassword) {
    throw new HttpError(400, 'invalid_request', 'Please check the highlighted fields.', {
      fields: { newPassword: 'Choose a password that is different from your current one.' },
    });
  }
  const now = ctx.deps.now();
  const passwordHash = await hashPassword(body.newPassword);
  await ctx.deps.db.transaction(async (tx) => {
    await tx.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [owner.userId, passwordHash]);
    // Every other device is signed out; this one stays signed in.
    await tx.query(`DELETE FROM sessions WHERE user_id = $1 AND id <> $2`, [owner.userId, owner.sessionId]);
    await tx.query(`DELETE FROM password_reset_tokens WHERE user_id = $1 AND used_at IS NULL`, [owner.userId]);
    await recordAccountEvent(tx, { userId: owner.userId, event: 'password_changed', actor: 'owner', ipHash: ipHashOf(ctx), now });
  });
  sendAccountEmail(ctx, owner.email, accountEmails.passwordChanged(true));
  return json({ ok: true });
}

/** Ends every session of this account, including the current one. (Open to a deactivated clinic's users too.) */
export async function signOutEverywhere(ctx: RequestContext): Promise<Response> {
  const owner = await requireOwner(ctx, { allowDeactivated: true });
  const now = ctx.deps.now();
  await ctx.deps.db.transaction(async (tx) => {
    await tx.query(`DELETE FROM sessions WHERE user_id = $1`, [owner.userId]);
    await recordAccountEvent(tx, { userId: owner.userId, event: 'sessions_revoked', actor: 'owner', ipHash: ipHashOf(ctx), now });
  });
  return json({ ok: true }, { headers: { 'Set-Cookie': serializeCookie(SESSION_COOKIE, '', 0) } });
}

// ---------- Mobile number ----------

const startPhoneSchema = z.object({ phone: mobileSchema, currentPassword });

/** Texts a code to a new number. The number is saved only once the code is confirmed. */
export async function startPhoneVerification(ctx: RequestContext): Promise<Response> {
  const owner = await requireOwner(ctx);
  const body = await readJson(ctx.req, startPhoneSchema);
  const { db, config } = ctx.deps;
  const sms = ctx.deps.notify.sms;
  if (!sms) throw new HttpError(503, 'sms_not_configured', `Mobile number verification isn't available yet.`);
  await confirmPassword(ctx, owner, body.currentPassword);
  const now = ctx.deps.now();
  await enforceLimit(db, { bucket: `phone-code-user:${owner.userId}`, windowSeconds: 3600, max: 5, message: TOO_MANY_CODES }, now);
  await enforceLimit(db, { bucket: `phone-code:${keyedHash(config.hashSecret, 'phone', body.phone)}`, windowSeconds: 3600, max: 3, message: TOO_MANY_CODES }, now);
  if (!(await smsBudgetLeft(db, config.notify.smsDailyLimit, now))) {
    throw new HttpError(429, 'rate_limited', 'Kartha has sent its maximum number of codes for today. Please try again tomorrow.');
  }

  const challenge = await db.transaction((tx) => createChallenge(tx, { purpose: 'verify_phone', phone: body.phone, userId: owner.userId }, config.hashSecret, now));
  const accepted = await sms.sendCode(body.phone, challenge.code);
  if (!accepted.ok && accepted.uncertain) {
    // The provider's answer never came, couldn't be read or doesn't show whether it took the SMS (a 429, 503
    // or redirect, say), so the code may still arrive: it stays usable
    // for its 10 minutes like any other, and the page says plainly that Kartha doesn't know whether it went.
    console.warn(`[account] ${ctx.requestId} the SMS provider's answer about a code never came, couldn't be read or doesn't show whether it took the SMS (${accepted.reason}); the code may still arrive`);
    return json({ phone: maskPhone(body.phone), expiresAt: challenge.expiresAt, unconfirmed: true }, { status: 202 });
  }
  if (!accepted.ok) {
    await discardChallenge(db, challenge.id);
    console.error(`[account] ${ctx.requestId} the SMS code was not accepted by the provider (${accepted.reason})`);
    throw new HttpError(502, 'sms_failed', 'The SMS provider did not accept the message, so no code was sent. Please check the number or try again in a few minutes.');
  }
  await recordSmsRef(db, challenge.id, accepted.id);
  // Accepted by the provider, not necessarily delivered: the page says so.
  return json({ phone: maskPhone(body.phone), expiresAt: challenge.expiresAt }, { status: 202 });
}

const confirmPhoneSchema = z.object({ code: codeSchema });
const CODE_EXPIRED = 'This code has expired or has been used up. Ask for a new code.';

export async function confirmPhoneVerification(ctx: RequestContext): Promise<Response> {
  const owner = await requireOwner(ctx);
  const body = await readJson(ctx.req, confirmPhoneSchema);
  const { db, config } = ctx.deps;
  const now = ctx.deps.now();
  // A wrong guess must still count, so the transaction commits whatever the result.
  const result = await db.transaction(async (tx) => {
    const check = await tryCode(tx, { purpose: 'verify_phone', userId: owner.userId }, body.code, config.hashSecret, now);
    if (check.status === 'ok') {
      await tx.query(`UPDATE users SET phone = $2, phone_verified_at = $3 WHERE id = $1`, [owner.userId, check.phone, now]);
      await recordAccountEvent(tx, { userId: owner.userId, event: 'phone_verified', actor: 'owner', ipHash: ipHashOf(ctx), now, details: { phone: maskPhone(check.phone) } });
    }
    return check;
  });
  if (result.status === 'wrong') {
    const message =
      result.attemptsLeft > 0
        ? `That code is not right. ${result.attemptsLeft} ${result.attemptsLeft === 1 ? 'try' : 'tries'} left.`
        : 'That code is not right, and it cannot be tried again. Ask for a new code.';
    throw new HttpError(400, 'invalid_code', message, { fields: { code: message } });
  }
  if (result.status === 'expired') throw new HttpError(400, 'invalid_code', CODE_EXPIRED, { fields: { code: CODE_EXPIRED } });

  sendAccountEmail(ctx, owner.email, accountEmails.phoneVerified(maskPhone(result.phone)));
  return json({ user: { phone: result.phone, phoneVerifiedAt: now } });
}

const removePhoneSchema = z.object({ currentPassword });

export async function removePhone(ctx: RequestContext): Promise<Response> {
  const owner = await requireOwner(ctx);
  const body = await readJson(ctx.req, removePhoneSchema);
  await confirmPassword(ctx, owner, body.currentPassword);
  const phone = owner.phone;
  if (phone) {
    const now = ctx.deps.now();
    await ctx.deps.db.transaction(async (tx) => {
      await tx.query(`UPDATE users SET phone = NULL, phone_verified_at = NULL WHERE id = $1`, [owner.userId]);
      await tx.query(`DELETE FROM otp_challenges WHERE user_id = $1`, [owner.userId]);
      await recordAccountEvent(tx, { userId: owner.userId, event: 'phone_removed', actor: 'owner', ipHash: ipHashOf(ctx), now, details: { phone: maskPhone(phone) } });
    });
  }
  return json({ ok: true });
}
