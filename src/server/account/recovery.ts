import { z } from 'zod';
import { site } from '../../config/site.ts';
import { emailSchema, newPasswordSchema, SESSION_COOKIE } from '../auth.ts';
import type { RequestContext } from '../context.ts';
import { maybeOne, one } from '../db/client.ts';
import { HttpError, json, readJson, serializeCookie } from '../http.ts';
import { accountEmails } from '../notify/messages.ts';
import { maskPhone } from '../phone.ts';
import { enforceLimit } from '../ratelimit.ts';
import { hashPassword, keyedHash } from '../security.ts';
import { recordAccountEvent } from './events.ts';
import { createChallenge, discardChallenge, recordSmsRef, smsBudgetLeft, tryCode } from './otp.ts';
import { consumeResetToken, issueResetToken, RESET_LINK_MINUTES, resetLink } from './reset-tokens.ts';
import { codeSchema, mobileSchema, sendAccountEmail, TOO_MANY_REQUESTS } from './shared.ts';

/**
 * Public account recovery: forgot password (emailed link) and forgot email (SMS code to a verified
 * owner number). None of these answers may reveal whether an account exists:
 * - forgot password and forgot email do exactly the same work before answering for any address or
 *   number (validation, the provider check, rate limits keyed by address/number and IP). Looking up
 *   the account, creating the token or code and sending the email or SMS happen after the response
 *   (RequestContext.defer), so neither the account nor a slow, failing or timing-out provider can
 *   change the answer or its timing;
 * - checking a code costs the same whether there is no code, a wrong one or an expired one (tryCode).
 * Nothing here says a message was sent or delivered.
 */

function emailChannel(ctx: RequestContext) {
  const sender = ctx.deps.notify.email;
  const config = ctx.deps.config.notify.email;
  return sender && config ? { sender, appUrl: config.appUrl } : null;
}

const passwordResetUnavailable = () =>
  new HttpError(503, 'recovery_unavailable', `Password reset by email isn't available yet. Please contact us at ${site.email}.`);
const emailLookupUnavailable = () =>
  new HttpError(503, 'recovery_unavailable', `Looking up your email by mobile number isn't available yet. Please contact us at ${site.email}.`);

/** Which recovery options are switched on, so the pages offer only what really works. */
export async function recoveryOptions(ctx: RequestContext): Promise<Response> {
  return json({ passwordReset: Boolean(emailChannel(ctx)), emailLookup: Boolean(ctx.deps.notify.sms) });
}

// ---------- Forgot password ----------

const forgotPasswordSchema = z.object({ email: emailSchema });

export async function forgotPassword(ctx: RequestContext): Promise<Response> {
  const { db, config } = ctx.deps;
  const body = await readJson(ctx.req, forgotPasswordSchema);
  const email = emailChannel(ctx);
  if (!email) throw passwordResetUnavailable();
  const now = ctx.deps.now();
  const ipHash = keyedHash(config.hashSecret, 'ip', ctx.clientIp);
  await enforceLimit(db, { bucket: `pw-forgot-ip:${ipHash}`, windowSeconds: 3600, max: 10, message: TOO_MANY_REQUESTS }, now);
  await enforceLimit(db, { bucket: `pw-forgot-email:${keyedHash(config.hashSecret, 'email', body.email)}`, windowSeconds: 3600, max: 3, message: TOO_MANY_REQUESTS }, now);

  ctx.defer(async () => {
    const user = maybeOne(await db.query<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [body.email]));
    if (!user) return;
    const { token } = await db.transaction((tx) => issueResetToken(tx, user.id, now));
    const accepted = await email.sender.send({ to: body.email, ...accountEmails.passwordReset(resetLink(email.appUrl, token), RESET_LINK_MINUTES) });
    if (!accepted.ok) console.error(`[account] ${ctx.requestId} the reset email was not accepted by the provider (${accepted.reason})`);
    await recordAccountEvent(db, {
      userId: user.id,
      event: 'password_reset_requested',
      actor: 'public',
      ipHash,
      now,
      details: accepted.ok ? { email: 'accepted_by_provider', providerId: accepted.id } : { email: 'not_accepted', reason: accepted.reason },
    });
  });
  // The same answer for every address: it says neither that an account exists nor that anything was sent.
  return json({ ok: true }, { status: 202 });
}

const resetPasswordSchema = z.object({
  token: z.string().trim().min(20, 'This reset link is incomplete.').max(100, 'This reset link is not valid.'),
  password: newPasswordSchema,
});

export async function resetPassword(ctx: RequestContext): Promise<Response> {
  const { db, config } = ctx.deps;
  const now = ctx.deps.now();
  const ipHash = keyedHash(config.hashSecret, 'ip', ctx.clientIp);
  await enforceLimit(db, { bucket: `pw-reset-ip:${ipHash}`, windowSeconds: 3600, max: 20, message: TOO_MANY_REQUESTS }, now);
  const body = await readJson(ctx.req, resetPasswordSchema);
  const passwordHash = await hashPassword(body.password);

  const reset = await db.transaction(async (tx) => {
    const userId = await consumeResetToken(tx, body.token, now);
    if (!userId) return null;
    // The same user row, so the business and all its data stay attached.
    const { email } = one(await tx.query<{ email: string }>(`UPDATE users SET password_hash = $2 WHERE id = $1 RETURNING email`, [userId, passwordHash]));
    // Every session ends and no other reset link stays usable.
    await tx.query(`DELETE FROM sessions WHERE user_id = $1`, [userId]);
    await tx.query(`DELETE FROM password_reset_tokens WHERE user_id = $1 AND used_at IS NULL`, [userId]);
    // Failed sign-ins before the reset (perhaps someone else's guesses) no longer lock the owner out.
    await tx.query(`DELETE FROM auth_attempts WHERE email_hash = $1 AND NOT succeeded`, [keyedHash(config.hashSecret, 'email', email)]);
    await recordAccountEvent(tx, { userId, event: 'password_reset', actor: 'public', ipHash, now });
    return { email };
  });
  if (!reset) throw new HttpError(400, 'invalid_token', 'This reset link is invalid, has expired or has already been used. Please ask for a new one.');

  sendAccountEmail(ctx, reset.email, accountEmails.passwordChanged(false));
  return json({ ok: true }, { headers: { 'Set-Cookie': serializeCookie(SESSION_COOKIE, '', 0) } });
}

// ---------- Forgot email ----------

const forgotEmailSchema = z.object({ phone: mobileSchema });

/** Texts a code to the number, but only if it is verified on an owner account. Same answer either way. */
export async function forgotEmail(ctx: RequestContext): Promise<Response> {
  const { db, config } = ctx.deps;
  const body = await readJson(ctx.req, forgotEmailSchema);
  const sms = ctx.deps.notify.sms;
  if (!sms) throw emailLookupUnavailable();
  const now = ctx.deps.now();
  const ipHash = keyedHash(config.hashSecret, 'ip', ctx.clientIp);
  const phoneHash = keyedHash(config.hashSecret, 'phone', body.phone);
  await enforceLimit(db, { bucket: `email-forgot-ip:${ipHash}`, windowSeconds: 3600, max: 5, message: TOO_MANY_REQUESTS }, now);
  await enforceLimit(db, { bucket: `email-forgot-phone:${phoneHash}`, windowSeconds: 3600, max: 3, message: TOO_MANY_REQUESTS }, now);
  await enforceLimit(db, { bucket: `email-forgot-phone-day:${phoneHash}`, windowSeconds: 86_400, max: 6, message: TOO_MANY_REQUESTS }, now);

  ctx.defer(async () => {
    // Only verified numbers are stored on users, and unknown numbers never get an SMS (no cost, no spam).
    const owner = await db.query(`SELECT 1 FROM users WHERE phone = $1 LIMIT 1`, [body.phone]);
    if (!owner.rowCount) return;
    if (!(await smsBudgetLeft(db, config.notify.smsDailyLimit, now))) {
      console.warn(`[account] ${ctx.requestId} the daily SMS ceiling is reached; no code was sent`);
      return;
    }
    const challenge = await db.transaction((tx) => createChallenge(tx, { purpose: 'recover_email', phone: body.phone }, config.hashSecret, now));
    const accepted = await sms.sendCode(body.phone, challenge.code);
    if (accepted.ok) await recordSmsRef(db, challenge.id, accepted.id);
    else if (accepted.uncertain) {
      // The provider's answer never came, couldn't be read or doesn't show whether it took the SMS (a 429,
      // 503 or redirect, say): the code may still arrive, so it stays usable.
      console.warn(`[account] ${ctx.requestId} the SMS provider's answer about a code never came, couldn't be read or doesn't show whether it took the SMS (${accepted.reason}); the code may still arrive`);
    } else {
      await discardChallenge(db, challenge.id);
      console.error(`[account] ${ctx.requestId} the SMS code was not accepted by the provider (${accepted.reason})`);
    }
  });
  return json({ ok: true }, { status: 202 });
}

const verifyEmailLookupSchema = z.object({ phone: mobileSchema, code: codeSchema });
const WRONG_CODE = 'That code is wrong or has expired. Check the latest SMS, or ask for a new code.';

/** Shows the login email(s) for a verified number after a correct code. Never changes anything. */
export async function verifyEmailLookup(ctx: RequestContext): Promise<Response> {
  const { db, config } = ctx.deps;
  const body = await readJson(ctx.req, verifyEmailLookupSchema);
  if (!ctx.deps.notify.sms) throw emailLookupUnavailable();
  const now = ctx.deps.now();
  const ipHash = keyedHash(config.hashSecret, 'ip', ctx.clientIp);
  await enforceLimit(db, { bucket: `email-verify-ip:${ipHash}`, windowSeconds: 3600, max: 20, message: TOO_MANY_REQUESTS }, now);

  const result = await tryCode(db, { purpose: 'recover_email', phone: body.phone }, body.code, config.hashSecret, now);
  // Every failure gets the same answer: a different one would show whether the number has an account.
  if (result.status !== 'ok') throw new HttpError(400, 'invalid_code', WRONG_CODE, { fields: { code: WRONG_CODE } });

  const owners = (await db.query<{ id: string; email: string }>(`SELECT id, email FROM users WHERE phone = $1 ORDER BY created_at`, [body.phone])).rows;
  for (const owner of owners) {
    await recordAccountEvent(db, { userId: owner.id, event: 'email_looked_up', actor: 'public', ipHash, now, details: { phone: maskPhone(body.phone) } });
    sendAccountEmail(ctx, owner.email, accountEmails.emailLookedUp(maskPhone(body.phone)));
  }
  return json({ emails: owners.map((o) => o.email) });
}
